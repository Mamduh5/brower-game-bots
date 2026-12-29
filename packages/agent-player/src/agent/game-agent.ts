import { setTimeout as delay } from "node:timers/promises";
import type { DesktopAction, DesktopObservation, DesktopSession, DesktopWindow } from "@game-bots/environment-sdk";
import { changedFraction, decodeFrame, encodeFrame, fullArea, resemblance, signature, viewOf, type Area, type Frame } from "./frames.js";
import { addMessage, addNote, goalFor, setGoal, stillThere, type Knowledge } from "./knowledge.js";
import { playInstructions } from "./prompt.js";
import { annotate } from "./pilot/draw.js";
import { Pilot, type PilotReport, type PilotView } from "./pilot/pilot.js";
import { adopt, chooseStance, conclusions, learnExamples, newProfile, PilotProfile, scoreStance, stanceFor, worth, type Stance } from "./pilot/profile.js";
import { compileAction, describeAction, gameKey, Turn, turnSchema, type AgentMode, type ModelAction, type PilotSpec } from "./protocol.js";
import { matchWidth, View, type Gray } from "./recognize.js";
import { buildReflex, Reflex, type ReflexPlan } from "./reflex.js";
import { addPolicy, bestPolicy, choose, closest, learnScreen, placeButton, recognize, recognizePanel, scoreSkill, searchSizes, type Hit, type Policy, type Seen, type Skill } from "./skills.js";

export interface BrainRequest {
  name: "turn" | "reply";
  instructions: string;
  prompt: string;
  images: { label: string; png: Buffer; width: number; height: number }[];
  schema: object;
}
export interface BrainAnswer { value: unknown; usd: number; ms: number }
export interface Brain { ask(request: BrainRequest, signal: AbortSignal): Promise<BrainAnswer> }
/** `retry` marks a passing fault. `spent` means the user's limit is used up. */
export class BrainError extends Error {
  constructor(message: string, readonly retry = false, readonly spent = false) { super(message); }
}
export interface AgentJournal { record(event: Record<string, unknown>, image?: Buffer): void }

export type AgentPhase = "starting" | "playing" | "paused" | "complete" | "stopped" | "assistance";
export interface Line { at: string; from: "you" | "bot"; text: string }
export interface AgentOptions {
  session: DesktopSession;
  window: DesktopWindow;
  objective: string;
  knowledge: Knowledge;
  brain: Brain;
  save(): void;
  journal?: AgentJournal;
  minutes?: number;
  /** How much the model is used. Defaults to adaptive. */
  mode?: AgentMode;
  /** Stop after this many stage clears. Otherwise what the objective was understood to ask. */
  wins?: number;
  /** How long an unknown screen is waited out before giving up on it. */
  patienceMs?: number;
  /** Shared with the owner so a conversation survives from run to run. */
  transcript?: Line[];
  /** Lessons that hold across games, shared by every game the bot plays. */
  lessons?: { list(): readonly string[]; add(text: string): void };
}

interface Look { view: Frame; geometry: string }
/** A model call in flight, with what it was asked about. */
interface Consult {
  settled: boolean;
  result: Promise<{ value: BrainAnswer | undefined; error: unknown }>;
  look: Look; why: string; heard: number; epoch: number;
}
/** What the pilot believed at one moment, kept briefly in case something goes wrong. */
interface Moment { at: number; view: PilotView; frame: Frame }
/** For showing what the bot sees and why it does what it does. */
export interface Inside {
  doing: string; waitingForAi: boolean; live: boolean;
  view: PilotView | null; reflex: string; picture: Buffer | null;
}
/** One life in a live game, steered by the pilot. */
interface Attempt { pilot: Pilot; seconds: number; stance: Stance }
interface Done { n: number; did: string; changed: number | null; verdict: string }
const identity = (a: DesktopWindow, b: DesktopWindow) =>
  a.handle === b.handle && a.pid === b.pid && a.processStartedAt === b.processStartedAt && a.processName === b.processName;

export function pageName(title: string) {
  return title.toLowerCase().replace(/\s+[-–—]\s+(google chrome|microsoft\u200b? edge|mozilla firefox|brave|opera)$/u, "")
    .replace(/[\p{N}]+/gu, " ").replace(/[^\p{L}\p{M}]+/gu, " ").trim();
}
/** Games may add scores or counters to a title. A different page is a different name. */
export function samePage(a: string, b: string) {
  const x = pageName(a), y = pageName(b);
  return x === y || (Math.min(x.length, y.length) >= 6 && (x.includes(y) || y.includes(x)));
}

/**
 * When a browser does not report its page rectangle, leave out the top strip so
 * tabs and the address bar are neither sent to the model nor clickable.
 */
export function pageArea(window: DesktopWindow): Area {
  if (!/^(chrome|msedge|firefox|brave|opera|vivaldi)$/i.test(window.processName)) return fullArea;
  const top = Math.min(0.25, 145 * window.dpi / 96 / window.bounds.height);
  return { x: 0, y: top, width: 1, height: 1 - top };
}

/** A reflex set up on a window of another size: the game stays centred and its parts keep their pixel size. */
function fitted(plan: ReflexPlan, factor: number): ReflexPlan {
  if (Math.abs(factor - 1) < 0.01) return plan;
  const x = (value: number) => Math.max(0, Math.min(1000, 500 + (value - 500) * factor));
  return { ...plan, region: { ...plan.region, x1: x(plan.region.x1), x2: x(plan.region.x2) }, player: { ...plan.player, x: x(plan.player.x) } };
}

const clip = (text: string, max = 500) =>text.length > max ? text.slice(0, max - 1) + "…" : text;

/**
 * Plays one window for one objective: look, think, act, check, remember. All
 * game input happens on this single loop. Pause, stop and messages only set
 * state that the loop observes.
 */
export class GameAgent {
  phase: AgentPhase = "starting";
  activity = "Bringing the game to the front.";
  plan = "";
  scene = "";
  reason = "";
  actions = 0;
  calls = 0;
  usd = 0;
  frame: Buffer | undefined;
  readonly transcript: Line[];
  private readonly stopping = new AbortController();
  private input = new AbortController();
  private wake: (() => void) | undefined;
  private resumeAsked = false;
  private epoch = 0;
  private area: Area = fullArea;
  private readonly titles: string[];
  private readonly history: Done[] = [];
  private steps = 0;
  private previous: Frame | undefined;
  mode: AgentMode;
  wins = 0;
  losses = 0;
  /** Inputs the bot chose and sent without the model. */
  localActions = 0;
  /** Why the model was called, and how often. */
  readonly asked: Record<string, number> = {};
  /** Learned skills that acted in this run, and how often. */
  readonly used: Record<string, number> = {};
  private lossStreak = 0;
  /** Model turns left for working out why the bot keeps losing. */
  private study = 0;
  private studies = 0;
  private nextStudy = 2;
  private readonly justLost = new Map<Policy, number>();
  private outcomeSeen: "win" | "loss" | undefined;
  private need: string | undefined;
  private unknownSince: number | undefined;
  private pressed: { skill: Skill; at: number; tries: number; screen: number[] } | undefined;
  private playing: { skill: Skill; policy: Policy } | undefined;
  /** Model turns that steered during this attempt. Such a result says little about local play. */
  private steered = 0;
  private lastPlay: Frame | undefined;
  private unchangedSince: number | undefined;
  /** Sizes of the game, relative to when it was learned, that matched lately. */
  private sizes: number[] = [1];
  private searched = 0;
  /** Recent screens with their kinds, to check that new anchors tell them apart. */
  private readonly seen: Seen[] = [];
  private reflex: Reflex | undefined;
  private reflexUntil = 0;
  private reflexProblem = "";
  /** What the model asked to keep from earlier screens of this run. */
  private memo = "";
  private warnings: string[] = [];
  private newMessages = 0;
  private still = 0;
  private doneOnce = false;
  private faults = 0;
  private activeMs = 0;
  private attempt: Attempt | undefined;
  private consult: Consult | undefined;
  private justEnded: Attempt | undefined;
  /** The pilot gave the screen up as no longer live. Cleared when something is pressed. */
  private handedBack = false;
  /** What the screen looked like shortly before the last attempt ended. */
  private review: Frame | undefined;
  private lastConsult = 0;
  /** When the model last said how to play. Until that is stale, it is followed. */
  private advised = 0;
  /** A learned screen has matched since the window was armed, so its size is known. */
  private sized = false;
  /** What experience had already shown when this run began. */
  private known = new Set<string>();
  /** The last attempt's measurements. */
  pilotReport: PilotReport | undefined;
  /** Time the game waited on the model, and time the model was thinking while the pilot played. */
  aiBlockedMs = 0;
  aiBackgroundMs = 0;
  /** Model movement orders thrown away because the pilot was steering. */
  stale = 0;
  /** The spending limit was reached and the run went on without the model. */
  ranOut = false;
  private driving = false;
  private movementAsked = false;
  private blindAsked = false;
  private probes = 0;
  private deafness = 0;
  private incidents = 0;
  private trace: Moment[] = [];
  private shown: Moment | undefined;
  private watchedUntil = 0;

  constructor(private readonly options: AgentOptions) {
    this.transcript = options.transcript ?? [];
    this.titles = [options.window.title];
    this.mode = options.mode ?? "adaptive";
    // Knowledge saved by an earlier version lacks what has been added since.
    if (options.knowledge.pilot) options.knowledge.pilot = PilotProfile.parse(options.knowledge.pilot);
  }

  get target() { return this.options.wins ?? goalFor(this.options.knowledge, this.options.objective) ?? 0; }
  get metrics() {
    return { mode: this.mode, aiCalls: this.calls, usd: this.usd, localActions: this.localActions,
      wins: this.wins, losses: this.losses, skillsUsed: { ...this.used }, aiReasons: { ...this.asked },
      aiBlockedMs: Math.round(this.aiBlockedMs), aiBackgroundMs: Math.round(this.aiBackgroundMs), stale: this.stale, pilot: this.pilotReport ?? null };
  }

  /** What is believed right now. Asking keeps the pictures coming for a few seconds. */
  inside(): Inside {
    this.watchedUntil = Date.now() + 3000;
    const shown = this.driving ? this.shown : undefined;
    return {
      doing: this.activity, live: this.driving,
      waitingForAi: !!this.consult && !this.consult.settled,
      view: shown?.view ?? null,
      reflex: this.reflex ? this.reflex.telemetry() : "",
      picture: shown ? encodeFrame(viewOf(annotate(shown.frame, shown.view), fullArea, 640)) : this.frame ?? null
    };
  }

  /** Keep what led up to something that went wrong: decisions, input and pictures, a few seconds of them. */
  private incident(what: string) {
    const moments = this.trace;
    this.trace = [];
    if (!moments.length || this.incidents >= 12) return;
    this.incidents++;
    const end = moments.at(-1)!.at;
    this.journal("incident", { what, moments: moments.map(m => ({ secondsBefore: Math.round((end - m.at) / 100) / 10, ...m.view,
      things: m.view.things.filter(t => t.role !== "ignore").slice(0, 8) })) });
    for (const moment of moments.filter((_, i) => (moments.length - 1 - i) % 3 === 0).slice(-4))
      this.journal("incident-picture", { what, secondsBefore: Math.round((end - moment.at) / 100) / 10, intent: moment.view.intent },
        encodeFrame(viewOf(annotate(moment.frame, moment.view), fullArea, 640)));
  }

  get objective() { return this.options.objective; }
  get reflexStatus() { return this.reflexRunning() ? this.reflex!.plan.description : ""; }
  get recent() {
    return this.history.slice(-12).reverse().map(h => `${h.n}. ${h.did}${h.verdict ? " → " + h.verdict : ""}`);
  }
  private get stopped() { return this.stopping.signal.aborted; }
  private reflexRunning() { return !!this.reflex && Date.now() < this.reflexUntil; }

  private journal(type: string, detail: Record<string, unknown> = {}, image?: Buffer) {
    try { this.options.journal?.record({ at: new Date().toISOString(), type, ...detail }, image); }
    catch { /* Evidence must never break input safety. */ }
  }
  private say(from: Line["from"], text: string) {
    const last = this.transcript.at(-1);
    if (from === "bot" && last?.from === "bot" && last.text === text) return;
    this.transcript.push({ at: new Date().toISOString(), from, text });
    if (this.transcript.length > 60) this.transcript.splice(0, this.transcript.length - 60);
  }

  /** Any wording. It takes effect on the next step. */
  hear(text: string) {
    this.say("you", text);
    addMessage(this.options.knowledge, text);
    this.options.save();
    this.newMessages++;
    // Advice starts the count of failed attempts afresh.
    this.studies = 0;
    this.nextStudy = this.lossStreak + 2;
    this.doneOnce = false;
    this.still = 0;
    this.epoch++;
    this.journal("user", { text });
  }

  async pause(reason = "Paused.") {
    if (this.phase !== "playing" && this.phase !== "starting") return;
    this.phase = "paused";
    this.activity = this.reason = reason;
    this.epoch++;
    this.reflex = undefined;
    this.input.abort(new Error("Paused"));
    this.journal("paused", { reason });
    await this.options.session.pause().catch(() => undefined);
  }

  resume() {
    if (this.phase !== "paused") return;
    this.resumeAsked = true;
    this.wake?.();
  }

  async stop() {
    this.stopping.abort(new Error("Stopped"));
    this.input.abort(new Error("Stopped"));
    this.wake?.();
    await this.options.session.pause().catch(() => undefined);
  }

  async run(): Promise<{ outcome: AgentPhase; reason: string }> {
    const { session } = this.options;
    this.journal("start", { objective: this.options.objective, window: this.options.window.processName, title: this.options.window.title });
    try {
      await session.bind(this.options.window, 3_600_000);
      await this.arm();
      this.known = new Set(this.options.knowledge.pilot ? conclusions(this.options.knowledge.pilot) : []);
      while (!this.stopped) {
        if (this.phase === "paused") { await this.waitForResume(); continue; }
        if (this.activeMs >= (this.options.minutes ?? 10) * 60_000) {
          this.finish("assistance", "The time limit for this run was reached. Press Start to continue with what was learned.");
          break;
        }
        const began = performance.now();
        try {
          await this.step();
          this.faults = 0;
        } catch (error) { await this.fault(error); }
        finally { this.activeMs += performance.now() - began; }
        if (this.phase === "complete" || this.phase === "assistance" || this.phase === "stopped") break;
      }
      if (this.stopped && this.phase !== "stopped") this.finish("stopped", "Stopped.");
    } catch (error) {
      if (this.stopped) this.finish("stopped", "Stopped.");
      else this.finish("assistance", "Could not control the window: " + clip(String((error as Error).message), 300));
    } finally {
      try { await session.releaseAll(); }
      catch { this.finish("assistance", "Could not confirm that input was released. Check the game."); }
      try { await session.close(); }
      catch { this.finish("assistance", "The Windows helper did not confirm shutdown. Check input before retrying."); }
      this.reflect();
      this.options.save();
      this.journal("end", { outcome: this.phase, reason: this.reason, actions: this.actions, ...this.metrics });
    }
    return { outcome: this.phase, reason: this.reason };
  }

  private finish(phase: AgentPhase, reason: string) {
    this.phase = phase;
    this.activity = this.reason = reason;
  }

  private async waitForResume() {
    while (!this.resumeAsked && !this.stopped) {
      await new Promise<void>(resolve => {
        const timer = setTimeout(resolve, 250);
        this.wake = () => { clearTimeout(timer); resolve(); };
      });
      // F8 stays latched in the helper; honour it while paused too.
      const health = await this.options.session.health().catch(() => undefined);
      if (health?.reason && /F8/.test(health.reason)) { this.stopping.abort(new Error("F8")); this.reason = "F8 emergency stop."; }
    }
    this.resumeAsked = false;
    if (this.stopped) return;
    this.phase = "starting";
    try { await this.arm(); } catch (error) { await this.fault(error); }
  }

  /** Focus the game and arm input. Windows may require the user to switch there. */
  private async arm() {
    const { session } = this.options;
    this.input = new AbortController();
    this.activity = "Switch to the game window if it does not come forward. F8 stops.";
    await session.focus();
    for (let i = 0; ; i++) {
      await delay(250, undefined, { signal: this.stopping.signal });
      try { await session.resume(); break; }
      catch (error) {
        if (!/focus lost|Release physical/i.test((error as Error).message)) throw error;
        if (i >= 60) { this.phase = "starting"; await this.pause("The game window did not come to the front. Press Resume and switch to it."); return; }
      }
    }
    if (this.stopped) return;
    this.phase = "playing";
    this.reason = "";
    const bounds = await session.contentArea?.().catch(() => null);
    this.area = bounds ?? pageArea(this.options.window);
    this.journal("view", { area: this.area, found: !!bounds });
    this.attempt?.pilot.reset();
    // The screen may have changed while paused.
    this.previous = undefined;
    this.pressed = undefined;
    this.unknownSince = this.unchangedSince = undefined;
    // The window may have been resized while paused.
    this.searched = 0;
    this.sized = false;
  }

  private async fault(error: unknown) {
    if (this.stopped) return;
    const message = String((error as Error)?.message ?? error);
    const health = await this.options.session.health().catch(() => undefined);
    const native = `${health?.reason ?? ""} ${message}`;
    if (this.phase !== "playing" && this.phase !== "starting") return;
    this.journal("fault", { message, helper: health?.reason ?? null });
    if (/F8/.test(native)) { this.stopping.abort(new Error("F8")); this.finish("stopped", "F8 emergency stop."); return; }
    if (/target identity|lost, hidden|deadline|Native session is closed|helper exited/i.test(native)) {
      this.finish("assistance", /identity|lost/i.test(native)
        ? "The game window closed, was minimised or was replaced. Restore it and select it again." : "Desktop control ended: " + clip(message, 300));
      return;
    }
    if (error instanceof BrainError) {
      if (error.spent && this.mode !== "independent" && this.options.knowledge.skills.length) {
        // Playing on with what is already learned costs nothing.
        this.ranOut = true;
        this.mode = "independent";
        this.consult = undefined;
        this.need = undefined;
        this.study = 0;
        this.say("bot", `${clip(message, 200)} I am carrying on with what I have learned, with no more AI calls.`);
        this.journal("mode", { mode: "independent", why: message });
        return;
      }
      if (error.spent) { this.finish("assistance", message); return; }
      if (error.retry && ++this.faults <= 3) {
        this.activity = `${clip(message, 200)} Trying again.`;
        await delay(2000 * this.faults, undefined, { signal: this.stopping.signal }).catch(() => undefined);
        return;
      }
      await this.pause(clip(message, 400));
      return;
    }
    if (/focus lost/i.test(native)) return this.pause("Paused because the game is no longer in front. Send a message or press Resume to continue.");
    if (/geometry|window moved/i.test(native)) return this.pause("Paused because the game window moved or changed size. Press Resume.");
    if (/physical|modifier/i.test(native)) return this.pause("Paused because a physical key or button was held. Press Resume.");
    if (++this.faults >= 3) { this.finish("assistance", "Repeated input failure: " + clip(message, 300)); return; }
    await this.pause("Input or observation failed: " + clip(message, 300));
  }

  /** A fresh, verified screenshot of the selected game. */
  private async look(small = false): Promise<Look> {
    const { session } = this.options;
    this.input.signal.throwIfAborted();
    const image: DesktopObservation = await (small && session.observeMacro ? session.observeMacro() : session.observe());
    this.input.signal.throwIfAborted();
    if (!identity(image.window, this.options.window)) throw new Error("Target identity changed");
    if (!this.titles.some(t => samePage(t, image.window.title))) {
      // Another tab or page may now be in this window. Ask before touching it.
      this.titles.push(image.window.title);
      const title = clip(image.window.title, 100);
      await this.pause(`The window title changed to "${title}". If this is still your game, press Resume.`);
      this.input.signal.throwIfAborted();
      throw new Error("Paused");
    }
    const full = decodeFrame(image.png);
    return { view: viewOf(full, this.area, small ? 320 : 1280), geometry: image.geometry };
  }

  private async perform(action: DesktopAction, geometry: string) {
    await this.options.session.execute(action, geometry, this.input.signal);
  }

  /** Run the local reflex (if any) until `done`. No API calls happen here. */
  private async whileWaiting(done: () => boolean) {
    while (!done() && !this.stopped && this.phase === "playing") {
      if (this.reflexRunning()) {
        const now = await this.look(true);
        for (const action of this.reflex!.step(now.view, this.area)) { await this.perform(action, now.geometry); this.localActions++; }
        await delay(25, undefined, { signal: this.input.signal });
      } else {
        await delay(100, undefined, { signal: this.input.signal });
        const health = await this.options.session.health();
        if (!health.armed) throw new Error(health.reason ?? "Input disarmed");
      }
    }
  }

  private async step() {
    // An answer still on its way from live play is taken before anything else is asked.
    if (this.consult && (this.consult.settled || this.newMessages || this.need || this.mode === "learn")) {
      const consult = this.consult;
      await this.whileWaiting(() => consult.settled);
      if (this.stopped || this.phase !== "playing") return;
      await this.take(consult);
      if (this.phase !== "playing") return;
    }
    const look = await this.look();
    this.frame = encodeFrame(look.view);
    const changed = this.previous ? changedFraction(this.previous, look.view) : null;
    const last = this.history.at(-1);
    if (last && last.changed === null) last.changed = changed;
    const view = new View(look.view);
    if (this.mode === "independent" && this.newMessages) this.answerWithoutModel();
    // New wording is read once, so goals and wishes in it are understood.
    if (this.mode === "adaptive" && goalFor(this.options.knowledge, this.options.objective) === undefined)
      this.need ??= "reading a new objective";
    if (this.doneOnce) this.need ??= "confirming the objective is done";
    if (this.study) this.need ??= "working out repeated defeats";
    if (this.mode !== "learn" && !this.newMessages && !this.need && await this.local(look, view)) return;
    // Learning does not mean standing still: a live screen already known is played while the model looks on.
    if (this.mode === "learn" && !this.newMessages && !this.need && this.pilotable()) {
      const hit = await this.find(view);
      if (hit?.skill.kind === "play") { await this.drive(); return; }
    }
    if (this.stopped || this.phase !== "playing") return;
    const why = this.newMessages ? "a message from the user" : this.need ?? "learning this game";
    if (this.study) this.study--;
    this.need = undefined;
    if (this.mode === "independent") {
      // No silent fallback: say what is missing and stop.
      this.journal("limit", { why, picture: `${look.view.width}x${look.view.height}`, closest: closest(this.options.knowledge, view.at(this.sizes[0]!)) }, this.frame);
      this.finish("assistance", `I cannot continue on my own: ${why}. Use Adaptive or Learn mode so I can learn this.`);
      return;
    }
    if (changed !== null) this.still = changed < 0.004 && !this.pilotable() ? this.still + 1 : 0;
    if (this.still >= 9) {
      this.still = 0;
      const question = "The screen has not reacted to my last several attempts. Can you tell me how this is operated, or what I should do?";
      this.say("bot", question);
      this.journal("stuck", {}, this.frame);
      await this.pause(question);
      return;
    }
    await this.think(look, changed, why);
  }

  private answerWithoutModel() {
    const last = [...this.transcript].reverse().find(l => l.from === "you")?.text ?? "";
    this.say("bot", /\p{Script=Thai}/u.test(last)
      ? `โหมด Independent อ่านข้อความไม่ได้ เพราะต้องใช้ AI ถ้าอยากคุยให้เปลี่ยนเป็นโหมด Adaptive ตอนนี้ผ่าน ${this.wins} ด่าน แพ้ ${this.losses} ครั้ง`
      : `I can't read messages in Independent mode, because that needs AI. Switch to Adaptive to talk with me. So far: ${this.wins} stage(s) cleared, ${this.losses} lost.`);
    this.newMessages = 0;
  }

  private cannot(why: string) { this.need = why; return false; }
  private async rest(ms: number) {
    const until = Date.now() + ms;
    await this.whileWaiting(() => Date.now() >= until);
  }

  /**
   * Which learned screen this is. The size that matched last is tried first;
   * others are searched at the start and again while a screen stays unknown.
   */
  private async find(view: View, search = true): Promise<Hit | null> {
    const first = !this.searched;
    let hit = recognize(this.options.knowledge, view, this.sizes);
    // A weak first match may be a poor size; an unknown screen may be a new one.
    if (search && (hit ? first && hit.score < 0.9 : first || Date.now() - this.searched > 4000)) {
      this.searched = Date.now();
      const other = await searchSizes(this.options.knowledge, view);
      if (other && (!hit || other.score > hit.score + 0.02)) hit = other;
    }
    if (!hit) return null;
    this.sized = true;
    this.searched ||= Date.now();
    if (Math.abs(hit.scale - this.sizes[0]!) > 0.005) this.journal("size", { scale: Number(hit.scale.toFixed(3)), skill: hit.skill.name });
    this.sizes = [hit.scale, ...this.sizes.filter(s => Math.abs(s - hit!.scale) > 0.005)].slice(0, 3);
    return hit;
  }

  /** Act from learned skills. False when the model is needed, with the reason in `need`. */
  private async local(look: Look, view: View): Promise<boolean> {
    // In a live game an unfamiliar, moving picture is usually play itself: steer it rather than stand still.
    const moving = !!this.pressed || !!this.previous && changedFraction(this.previous, look.view) > 0.01;
    // Searching every window size takes seconds, in which a new life is lost. Once the size is known it is not needed here.
    const hit = await this.find(view, !(this.sized && moving && this.pilotable() && !this.handedBack));
    if (!hit) {
      if (this.pilotable() && !this.handedBack && moving) {
        if (this.pressed) { scoreSkill(this.pressed.skill, true); this.pressed = undefined; this.options.save(); }
        this.unknownSince = undefined;
        await this.drive();
        return true;
      }
      // The screen gave way to something else, so the last press did its job.
      if (this.pressed) { scoreSkill(this.pressed.skill, true); this.pressed = undefined; this.options.save(); }
      // Effects and transitions hide a screen for a moment.
      this.unknownSince ??= Date.now();
      if (Date.now() - this.unknownSince < (this.options.patienceMs ?? (this.mode === "independent" ? 20_000 : 3_000))) {
        this.activity = "Waiting for a screen I know.";
        await this.rest(500);
        return true;
      }
      this.unknownSince = undefined;
      return this.cannot("this is a screen I have not learned");
    }
    this.unknownSince = undefined;
    const { skill } = hit;
    if (skill.kind === "win" || skill.kind === "loss") {
      this.outcome(skill.kind);
      if (this.phase !== "playing") return true;
      // A live game piloted locally ends in defeat as a matter of course.
      if (this.pilotable()) {
        if (skill.kind === "loss" && this.reviewDue()) return this.cannot("reviewing how the attempt ended");
      } else if (skill.kind === "loss" && this.mode === "independent" && this.lossStreak >= 5) {
        this.finish("assistance", "I lost five times in a row with what I know. Use Adaptive or Learn mode so I can find a better way.");
        return true;
      }
      // Ask for help with repeated defeats, less and less often, then stop and say so.
      if (!this.pilotable() && skill.kind === "loss" && this.mode === "adaptive" && this.lossStreak >= this.nextStudy) {
        if (this.studies >= 3) {
          const text = `I lost ${this.lossStreak} times in a row and three rounds of AI help did not change that. Tell me what to try, or play this part yourself and start me again.`;
          this.say("bot", text);
          this.finish("assistance", text);
          return true;
        }
        this.studies++;
        this.nextStudy = this.lossStreak + 2 * (this.studies + 1);
        this.study = 8;
        return this.cannot("working out repeated defeats");
      }
    } else this.outcomeSeen = undefined;

    const before = this.pressed;
    // Another screen, or other choices on the same kind of screen, mean the press did its job.
    if (before && (before.skill !== skill || (skill.kind === "choice" && resemblance(before.screen, signature(look.view)) < 0.93))) {
      scoreSkill(before.skill, true);
      this.pressed = undefined;
      this.options.save();
    }
    else if (before) {
      if (Date.now() - before.at < 2500) { await this.rest(400); return true; }
      if (before.tries >= 3) {
        scoreSkill(skill, false);
        this.pressed = undefined;
        this.options.save();
        return this.cannot(`what I learned for the "${skill.name}" screen had no effect`);
      }
    }

    if (skill.kind === "play" && this.cannotMove(skill)) {
      // Doing nothing was never shown to work here, so it is not treated as a strategy.
      if (this.mode !== "independent") {
        if (!this.movementAsked) { this.movementAsked = true; return this.cannot("I have not learned how to move in this game yet: set up the pilot if it needs steering"); }
      } else if (this.probes < 3) { this.pressed = undefined; return this.probe(); }
    }
    if (skill.kind === "play" && this.pilotable()) {
      this.pressed = undefined;
      if (!this.attempt) { skill.uses++; this.used[skill.name] = (this.used[skill.name] ?? 0) + 1; }
      await this.drive();
      return true;
    }
    if (skill.kind === "play") return this.play(look, hit);
    // A choice in the middle of a stage does not end the way of playing it.
    if (skill.kind !== "choice") this.playing = undefined;
    this.reflex = undefined;
    if (skill.kind === "choice") {
      const picks = choose(this.options.knowledge, hit);
      if (!picks.length) return this.cannot(`I do not know where the choices are on "${skill.name}"`);
      const liked = Math.max(0, ...picks.filter(p => p.known).map(p => p.value));
      if (this.mode === "adaptive" && picks.some(p => !p.known) && liked < 6) return this.cannot("these are choices I have not seen before");
      const pick = [...picks].sort((a, b) => b.value - a.value || Number(b.known) - Number(a.known))[0]!;
      await this.press(look, skill, pick.x, pick.y, pick.label ? `choose ${pick.label}` : "choose an option");
      return true;
    }
    if (!skill.advance) return this.cannot(`I know the "${skill.name}" screen but not what to press`);
    const button = placeButton(hit, look.view, skill.advance, 0.75);
    if (!button) return this.cannot(`I cannot find the button I learned on "${skill.name}"`);
    await this.press(look, skill, button.x, button.y, `continue from ${skill.name}`);
    return true;
  }

  private cannotMove(skill: Skill) {
    return !!this.options.session.grab && !this.options.knowledge.pilot && !skill.plays.some(p => p.reflex || p.wins);
  }

  /**
   * No way of moving was ever learned and the model may not be asked: try the
   * usual controls and keep them only if the character visibly answers.
   */
  private async probe() {
    const { knowledge } = this.options;
    if (!this.probes++) this.say("bot", "I never learned how to move in this game. I am trying the usual controls and watching whether my character answers, with no AI.");
    const profile = knowledge.pilot = newProfile();
    let answered = false;
    try {
      await this.drive();
      answered = this.pilotReport?.response === "confirmed";
    } finally {
      if (!answered) knowledge.pilot = null;
      this.options.save();
    }
    if (answered) {
      this.probes = 3;
      addNote(knowledge, `Found by trying: the character moves with ${profile.control === "pointer" ? "the pointer" : Object.values(profile.keys).join(", ")}.`, "agent");
      this.options.save();
    } else if (this.probes >= 3) this.say("bot", "I could not confirm any way of moving here, so I will not pretend to steer. Run once in Adaptive or Learn mode so the AI can work out the controls.");
    return true;
  }

  private async press(look: Look, skill: Skill, x: number, y: number, label: string) {
    this.handedBack = false;
    const action: ModelAction = { kind: "click", x, y, x2: 0, y2: 0, key: "", ms: 80, amount: 0, label };
    for (const input of compileAction(action, this.area)!) await this.perform(input, look.geometry);
    await this.options.session.releaseAll();
    this.pressed = { skill, at: Date.now(), tries: this.pressed?.skill === skill ? this.pressed.tries + 1 : 1, screen: signature(look.view) };
    this.actions++;
    this.localActions++;
    skill.uses++;
    this.used[skill.name] = (this.used[skill.name] ?? 0) + 1;
    this.activity = `Using what I learned: ${label}.`;
    this.history.push({ n: ++this.steps, did: `on my own: ${label}`, changed: null, verdict: "" });
    this.previous = look.view;
    this.journal("local", { skill: skill.name, kind: skill.kind, label, x: Math.round(x), y: Math.round(y) }, this.frame);
    await this.rest(600);
  }

  /** Live play: run the best known way of playing and look again shortly. */
  private async play(look: Look, hit: Hit) {
    const { skill } = hit;
    // Live play moves. A still picture that looks like it is something else.
    if (this.lastPlay && changedFraction(this.lastPlay, look.view) < 0.003) {
      this.unchangedSince ??= Date.now();
      if (Date.now() - this.unchangedSince > 8000) {
        this.unchangedSince = undefined;
        return this.cannot("the game stopped moving");
      }
    } else this.unchangedSince = undefined;
    this.lastPlay = look.view;
    const fresh = this.playing?.skill !== skill;
    if (fresh) {
      const policy = bestPolicy(skill, this.justLost) ?? addPolicy(skill, null);
      this.playing = { skill, policy };
      this.reflex = undefined;
      skill.uses++;
      this.used[skill.name] = (this.used[skill.name] ?? 0) + 1;
      this.journal("play", { skill: skill.name, how: policy.reflex?.description ?? "leave the controls alone" }, this.frame);
    }
    const plan = this.playing!.policy.reflex;
    if (plan) { this.reflex ??= new Reflex(fitted(plan, (skill.size?.width ?? matchWidth) / hit.image.width)); this.reflexUntil = Date.now() + 2500; }
    this.activity = this.reflex ? `Playing on my own: ${this.reflex.plan.description}.`
      : this.options.knowledge.pilot?.enabled === false ? "Not moving: this game was learned as needing no steering."
      : "Not moving: I have not learned any way of moving on this screen.";
    this.previous = look.view;
    await this.rest(1200);
    if (this.reflex?.useless) {
      this.activity = `Not moving: the colours my rule watches (${this.reflex.blind.join(", ")}) now match the background, so they say nothing about where anything is.`;
      if (this.mode === "adaptive" && !this.blindAsked) {
        this.blindAsked = true;
        this.journal("reflex-blind", { rule: this.reflex.plan.description, colours: this.reflex.blind }, this.frame);
        return this.cannot("the rule I learned for moving now matches the background");
      }
    }
    return true;
  }

  /** Count each result screen once and credit the way of playing that led to it. */
  private outcome(kind: "win" | "loss") {
    if (this.outcomeSeen === kind) return;
    this.outcomeSeen = kind;
    if (kind === "win") {
      this.wins++;
      this.lossStreak = this.studies = this.study = 0;
      this.nextStudy = 2;
      this.justLost.clear();
    } else {
      this.losses++;
      this.lossStreak++;
      if (this.playing) this.justLost.set(this.playing.policy, (this.justLost.get(this.playing.policy) ?? 0) + 1);
    }
    if (this.playing && this.steered <= 1) {
      if (kind === "win") { this.playing.policy.wins++; scoreSkill(this.playing.skill, true); }
      else this.playing.policy.losses++;
    }
    const how = this.playing?.policy.reflex?.description ?? (this.playing ? "controls left alone" : "unknown");
    this.steered = 0;
    this.playing = undefined;
    this.reflex = undefined;
    this.closeAttempt(kind === "loss");
    this.options.save();
    this.journal("outcome", { result: kind, wins: this.wins, losses: this.losses, how }, this.frame);
    if (kind === "win" && this.target && this.wins >= this.target)
      this.finish("complete", `Cleared ${this.wins === 1 ? "the stage" : `${this.wins} stages`}, as asked.`);
  }

  private prompt(changed: number | null) {
    const { knowledge, objective, window } = this.options;
    const lines = [`Objective: ${objective}`, `Window title: ${window.title}`];
    if (knowledge.notes.length) lines.push("", "Saved notes about this game:",
      ...knowledge.notes.slice(-30).map(n => `- (${n.source === "user" ? "from the user" : "your earlier finding"}) ${n.text}`));
    const earlier = knowledge.messages.slice(0, knowledge.messages.length - this.newMessages).slice(-6);
    if (earlier.length) lines.push("", "Earlier things the user said about this game (oldest first):", ...earlier.map(m => `- ${m.text}`));
    const talk = this.transcript.slice(-8);
    if (talk.length) lines.push("", "Conversation in this session:", ...talk.map(l => `${l.from === "you" ? "User" : "You"}: ${l.text}`));
    if (this.newMessages) lines.push("", `The last ${this.newMessages} user message(s) are NEW. Apply them now; they override older guidance.`);
    const learned = [...new Set(knowledge.skills.filter(k => k.status !== "failed").map(k => `"${k.name}" (${k.kind}, ${k.status})`))];
    if (learned.length) lines.push("", "Screens learned so far: " + learned.join(", "));
    if (knowledge.cards.length) lines.push("Learned choices: " + knowledge.cards.slice(-20).map(card => `"${card.label}" (${card.value}/10)`).join(", "));
    const lessons = this.options.lessons?.list() ?? [];
    if (lessons.length) lines.push("", "Lessons from other games (they may not hold here):", ...lessons.slice(-12).map(l => `- ${l}`));
    const pilot = knowledge.pilot;
    if (pilot) {
      lines.push("", `Pilot: ${pilot.enabled ? "on" : "off"}, control ${pilot.control}. ` + (pilot.kinds.length
        ? "Knows: " + pilot.kinds.map(k => `${k.name}=${k.role}${k.eaten ? ` (taken ${k.eaten})` : ""}${k.deaths ? ` (near at ${k.deaths} defeat(s))` : ""}`).join(", ") + "."
        : "Knows no things yet."));
      const shown = conclusions(pilot);
      if (shown.length) lines.push("Playing has shown: " + shown.join("; ") + ".");
      if (pilot.attempts.length) lines.push("Latest attempts (oldest first): " + pilot.attempts.slice(-8)
        .map(a => `${a.seconds}s, ${a.eaten} taken${a.nearest ? `, ended by ${a.nearest}` : ""}`).join("; "));
      if (this.attempt) {
        const r = this.attempt.pilot.report();
        lines.push(`This attempt so far: ${Math.round(this.attempt.seconds)}s, ${r.eaten} taken, food seen ${r.foodSeen}, threats seen ${r.threatsSeen}, moving ${Math.round(r.moving * 100)}% of the time.`);
        if (r.eaten >= 2) lines.push("Check the size or score shown: if it has not risen since this attempt started, what was \"taken\" is scenery. " +
          "Teach those as \"ignore\" and teach the creatures or items that really count.");
      }
    }
    if (this.memo) lines.push("", "Your memo from earlier in this run:", this.memo);
    if (this.history.length) lines.push("", "Your recent steps:", ...this.history.slice(-8).map(h =>
      `${h.n}. ${h.did}${h.changed === null ? "" : ` | screen changed ${Math.round(h.changed * 100)}%`}${h.verdict ? ` | ${h.verdict}` : ""}`));
    if (changed !== null) lines.push("", `Since the previous screenshot ${Math.round(changed * 100)}% of the view changed.`);
    if (this.reflex) lines.push("", this.reflex.telemetry() + (this.reflexRunning() ? " It is still running." : " It has stopped."));
    if (this.reflexProblem) lines.push("", "Reflex problem: " + this.reflexProblem);
    if (knowledge.reflex) lines.push("", `A reflex that worked before is saved for this game: "${knowledge.reflex.description}" (mode "saved").`);
    const warnings = [...this.warnings];
    if (this.still >= 3) warnings.push("The screen has not reacted for several steps. Try something clearly different, or ask the user.");
    if (this.doneOnce) warnings.push("You reported the objective as done. Verify it in this screenshot and answer \"done\" again only if it holds.");
    if (warnings.length) lines.push("", ...warnings);
    return lines.join("\n");
  }

  /** Start a model call about this screenshot. It does not wait. */
  private ask(look: Look, changed: number | null, why: string, before: Frame | undefined, beforeLabel = "Previous screenshot:"): Consult {
    if (this.mode === "independent") throw new Error("Independent mode never calls the model");
    const images: BrainRequest["images"] = [];
    if (before) {
      const small = viewOf(before, fullArea, 512);
      images.push({ label: beforeLabel, png: encodeFrame(small), width: small.width, height: small.height });
    }
    const png = encodeFrame(look.view);
    images.push({ label: "Current screenshot:", png, width: look.view.width, height: look.view.height });
    let prompt = `${this.prompt(changed)}\n\nWhy you were called: ${why}.`;
    if (this.study || why === "working out repeated defeats") prompt += ` You have lost ${this.lossStreak} times in a row at this point with what was learned, ` +
      "so repeating it is pointless. Work out why. Besides steering, look for anything the game offers to make the next attempt stronger " +
      "(upgrades, equipment, a shop paid with in-game currency, other choices) and use it, then start again. " +
      "During live play set a reflex that survives by itself, because the local program will reuse it.";
    const request: BrainRequest = { name: "turn", instructions: playInstructions, prompt, images, schema: turnSchema };
    this.journal("look", { prompt: request.prompt }, png);
    const began = performance.now();
    const consult: Consult = { settled: false, look, why, heard: this.newMessages, epoch: this.epoch, result: undefined as never };
    consult.result = this.options.brain.ask(request, this.stopping.signal)
      .then(value => ({ value, error: undefined }), (error: unknown) => ({ value: undefined, error }))
      .finally(() => { consult.settled = true; if (this.attempt) this.aiBackgroundMs += performance.now() - began; });
    this.consult = consult;
    this.lastConsult = Date.now();
    return consult;
  }

  /** Keep what the reply teaches. Acting on it is the caller's business, since it may be late. */
  private async take(consult: Consult): Promise<{ turn: Turn; skill: Skill | null } | null> {
    const result = await consult.result;
    if (this.consult === consult) this.consult = undefined;
    if (this.stopped) return null;
    if (result.error !== undefined) throw result.error;
    this.calls++;
    this.asked[consult.why] = (this.asked[consult.why] ?? 0) + 1;
    this.usd += result.value!.usd;
    const parsed = Turn.safeParse(result.value!.value);
    if (!parsed.success) throw new BrainError("The AI reply did not have the expected form.", true);
    const turn = parsed.data, { look, heard } = consult;
    this.journal("turn", { turn, ms: result.value!.ms, usd: result.value!.usd });
    this.scene = turn.scene;
    this.plan = turn.plan;
    // An empty memo does not wipe what was kept; a new one replaces it.
    if (turn.memo) this.memo = turn.memo;
    this.warnings = [];
    this.judge(turn);
    // New pictures are kept at the same scale as the ones already known.
    const skill = this.learn(turn, new View(look.view).at(this.sizes[0]!));
    setGoal(this.options.knowledge, this.options.objective, turn.goal_wins);
    for (const rated of turn.choices)
      for (const card of this.options.knowledge.cards) if (card.label.toLowerCase() === rated.label.toLowerCase()) card.value = rated.value;
    if (turn.mode !== "keep" && turn.mode !== this.mode) {
      this.mode = turn.mode;
      this.journal("mode", { mode: turn.mode });
    }
    this.teach(turn.pilot, look, heard > 0);
    for (const note of turn.remember) addNote(this.options.knowledge, note, heard ? "user" : "agent");
    for (const lesson of turn.general) this.options.lessons?.add(lesson);
    if (turn.say) this.say("bot", turn.say);
    this.newMessages = Math.max(0, this.newMessages - heard);
    this.options.save();
    return { turn, skill };
  }

  /** Set up the pilot from the model's description. Appearance is taken from the picture it saw, so lateness does no harm. */
  private teach(spec: PilotSpec, look: Look, told: boolean) {
    const { knowledge } = this.options;
    if (spec.use === "keep" && !(knowledge.pilot && spec.things.length)) return;
    const profile = knowledge.pilot ??= newProfile();
    if (spec.use === "off") { profile.enabled = false; this.attempt = undefined; return; }
    if (spec.use === "on") {
      profile.enabled = true;
      // Controls the character has been seen to answer are not replaced by a new guess, unless the user spoke.
      const proven = !told && (this.attempt?.pilot.response.ever || this.pilotReport?.response === "confirmed");
      if (!proven) {
        profile.control = spec.control;
        for (const way of ["up", "down", "left", "right"] as const) profile.keys[way] = (spec[way] && gameKey(spec[way])) || profile.keys[way];
      }
      // That a weapon follows the pointer is a fact about the game, not a mood.
      profile.aim ||= spec.aim_at_threats;
      const clamp = (v: number) => Math.max(0.05, Math.min(0.95, v / 1000));
      profile.player = { x: clamp(spec.player.x), y: clamp(spec.player.y) };
      // How to play right now is a suggestion: it is used, and judged by how the attempts using it go.
      adopt(profile, stanceFor(profile, { small: spec.unknown_small, large: spec.unknown_large, explore: spec.explore, caution: spec.caution, greed: spec.greed }, "model"));
      this.advised = Date.now();
      // An ability once found is kept when a later reply does not mention it.
      for (const a of spec.abilities) {
        const key = /click/i.test(a.key) ? "click" : gameKey(a.key) ?? "";
        if (!key) continue;
        const had = profile.abilities.find(x => x.key === key);
        if (had) had.when = a.when; else if (profile.abilities.length < 6) profile.abilities.push({ key, when: a.when });
      }
      const unit = (v: number) => Math.max(0, Math.min(1, v / 1000));
      for (const r of spec.ignore) {
        const panel = { x1: unit(r.x1), y1: unit(r.y1), x2: unit(r.x2), y2: unit(r.y2) };
        const middle = { x: (panel.x1 + panel.x2) / 2, y: (panel.y1 + panel.y2) / 2 };
        if (profile.ignore.some(p => middle.x >= p.x1 && middle.x <= p.x2 && middle.y >= p.y1 && middle.y <= p.y2)) continue;
        profile.ignore.push(panel);
        if (profile.ignore.length > 12) profile.ignore.shift();
      }
    }
    if (spec.living_by_size || !profile.aim && spec.things.some(t => t.role === "by_size")) profile.sizeRule = true;
    if (spec.things.length) {
      const problem = learnExamples(profile, viewOf(look.view, fullArea, 640), spec.things);
      if (problem) this.warnings.push(problem);
    }
    this.journal("pilot", { enabled: profile.enabled, control: profile.control, kinds: profile.kinds.map(k => `${k.name}:${k.role}`) });
  }

  private pilotable() { return !!this.options.session.grab && !!this.options.knowledge.pilot?.enabled; }

  /** Looking back at a defeat costs a call, so only while it is still teaching something. */
  private reviewDue() {
    const ended = this.justEnded;
    this.justEnded = undefined;
    if (!ended || this.mode === "independent") return false;
    if (this.mode === "learn") return true;
    const attempts = this.options.knowledge.pilot?.attempts ?? [];
    return attempts.length <= 4 || attempts.length % 3 === 0 && attempts.slice(-3).every(a => a.eaten === 0 && a.seconds < 20);
  }

  private closeAttempt(lost: boolean) {
    const attempt = this.attempt;
    if (!attempt) return;
    this.attempt = undefined;
    // A moment on a menu or a result screen is not an attempt.
    if (attempt.seconds < 1.5) return;
    if (lost) this.judgeStance(attempt);
    const nearest = lost ? attempt.pilot.blame() : "";
    attempt.pilot.record(attempt.seconds, nearest);
    this.pilotReport = attempt.pilot.report();
    this.review = attempt.pilot.earlier;
    this.justEnded = attempt;
    this.journal("attempt", { ...this.pilotReport, alive: Math.round(attempt.seconds * 10) / 10, lost, endedBy: nearest });
  }

  /** How long this way of playing lasted. An attempt during which it changed says nothing clear. */
  private judgeStance(attempt: Attempt) {
    const profile = this.options.knowledge.pilot;
    if (profile && stanceFor(profile, profile, "model") === attempt.stance)
      scoreStance(attempt.stance, attempt.seconds + 4 * attempt.pilot.report().eaten);
  }

  /** At the end of a run, record and tell what experience alone has newly shown. */
  private reflect() {
    const profile = this.options.knowledge.pilot;
    if (!profile) return;
    // A life still going at the end counts when it has already outlasted the average.
    if (this.attempt && this.attempt.seconds > Math.max(5, worth(this.attempt.stance))) this.judgeStance(this.attempt);
    const all = conclusions(profile), fresh = all.filter(line => !this.known.has(line));
    this.journal("learned", { fresh, all });
    if (fresh.length) this.say("bot", `Learned from playing, without asking the AI: ${fresh.slice(0, 6).join("; ")}.`);
  }

  private consultDue() {
    if (this.mode === "independent" || this.consult) return false;
    if (this.newMessages) return true;
    const profile = this.options.knowledge.pilot!;
    // Ask less as play goes well; keep asking while lives are still ending quickly.
    const lately = profile.attempts.slice(-3).map(a => a.seconds).sort((a, b) => a - b);
    const struggling = profile.attempts.length < 5 || lately.length === 3 && lately[1]! < 30;
    const every = profile.kinds.length < 2 ? 6_000 : this.mode === "learn" ? 20_000 : struggling ? 30_000 : 120_000;
    return Date.now() - this.lastConsult > every;
  }

  /**
   * Live play. The pilot steers many times a second; the model is asked in the
   * background and teaches it; learned screens are still recognised. Returns
   * when the game appears to be over or something else needs attention.
   */
  private async drive() {
    const { session, knowledge } = this.options;
    const perform = async (action: DesktopAction, geometry: string) => {
      await this.perform(action, geometry);
      if (action.kind !== "key-up") this.localActions++;
    };
    if (!this.attempt) {
      const profile = knowledge.pilot!;
      // A new life. Unless the model has just said how to play, the record of earlier lives decides.
      if (Date.now() - this.advised > 45_000) chooseStance(profile);
      const stance = stanceFor(profile, profile, "model");
      this.journal("stance", { small: stance.small, large: stance.large, explore: stance.explore, caution: stance.caution, greed: stance.greed, tried: stance.results.length, lasted: Math.round(worth(stance)) });
      this.attempt = { pilot: new Pilot({ session, area: this.area, profile, perform }), seconds: 0, stance };
    }
    const attempt = this.attempt;
    const { pilot } = attempt;
    pilot.reset();
    this.reflex = undefined;
    this.journal("drive", { kinds: knowledge.pilot!.kinds.length });
    const started = performance.now();
    let previous = started, checked = started, health = started, compared = started, moved = started;
    let reference: Frame | undefined, why = "stopped", choiceAt = 0;
    let noted = started, traced = started, stillSince = 0, lostSince = 0;
    const flagged = new Set<string>();
    const flag = (what: string) => { if (!flagged.has(what)) { flagged.add(what); this.incident(what); } };
    this.driving = true;
    this.trace = [];
    try {
      while (!this.stopped && this.phase === "playing") {
        this.input.signal.throwIfAborted();
        const now = performance.now();
        attempt.seconds += Math.min(1, (now - previous) / 1000);
        previous = now;
        if (this.activeMs + now - started >= (this.options.minutes ?? 10) * 60_000) { why = "time"; break; }
        if (!knowledge.pilot?.enabled) { why = "switched off"; break; }
        if (!await pilot.step(this.input.signal)) { why = "the screen dimmed"; break; }
        const latest = pilot.latest!;
        if (now - traced > 500 || now - started < 100) {
          traced = now;
          const view = pilot.view();
          if (view) {
            const moment = { at: now, view, frame: latest.frame };
            this.trace.push(moment);
            if (this.trace.length > 12) this.trace.shift();
            if (now < started + 100 || Date.now() < this.watchedUntil) this.shown = moment;
            this.activity = `Playing in real time: ${view.intent}. ${view.fps} looks a second, ${Math.round(attempt.seconds)}s alive.`;
            stillSince = view.move.x || view.move.y ? 0 : stillSince || now;
            lostSince = view.player.seen || view.response === "confirmed" ? 0 : lostSince || now;
            // A line now and then, so a whole attempt can be followed afterwards.
            if (now - noted > 2000) {
              noted = now;
              const aimed = view.things.find(t => t.aim), sought = view.things.find(t => t.target);
              this.journal("pilot-state", { intent: view.intent, move: view.move, keys: view.keys, pointer: view.pointer, response: view.response,
                aim: aimed ? { name: aimed.name, role: aimed.role, x: aimed.x, y: aimed.y } : null, seeking: sought ? { name: sought.name, x: sought.x, y: sought.y } : null,
                self: view.player.seen, food: view.things.filter(t => t.role === "food").length, threats: view.things.filter(t => t.role === "threat").length });
            }
            if (stillSince && now - stillSince > 6000) flag("standing still for 6 seconds");
            if (lostSince && now - lostSince > 4000) flag("cannot find my own character");
            if (view.response === "none") flag("the character did not answer the input");
          }
        }
        if (pilot.deaf) { why = "no response"; break; }
        if (now - health > 500) {
          health = now;
          const state = await session.health();
          if (!state.armed) throw new Error(state.reason ?? "Input disarmed");
        }
        if (now - compared > 2000) {
          if (!reference || changedFraction(reference, latest.frame) > 0.003) moved = now;
          reference = latest.frame; compared = now;
          if (now - moved > 6000) { why = "the picture stopped moving"; break; }
          const report = pilot.report();
          this.activity = `Playing in real time: ${report.fps} looks a second, ${report.eaten} taken, ${Math.round(attempt.seconds)}s alive.`;
          this.frame = encodeFrame(viewOf(latest.frame, fullArea, 480));
        }
        if (this.consult?.settled) {
          const reply = await this.take(this.consult);
          if (!reply || this.phase !== "playing") break;
          if (await this.during(reply.turn, pilot)) { why = `the model saw a ${reply.turn.screen.kind} screen`; break; }
        } else if (this.consultDue()) {
          this.ask({ view: latest.frame, geometry: latest.geometry }, null, this.newMessages ? "a message from the user" : "live play is running; teach the pilot", pilot.earlier);
        }
        // Looking for learned screens costs as much as several steering cycles, so it is done sparingly.
        if (now - checked > 1500) {
          checked = now;
          const hit = recognizePanel({ ...knowledge, skills: knowledge.skills.filter(k => k.kind !== "play") }, latest.frame, this.sizes.slice(0, 1));
          if (hit && hit.skill.kind === "choice") {
            // Upgrades offered in the middle of play.
            if (Date.now() - choiceAt > 2500) {
              const picks = choose(knowledge, hit);
              const pick = [...picks].sort((a, b) => b.value - a.value || Number(b.known) - Number(a.known))[0];
              if (pick) {
                choiceAt = Date.now();
                const action: ModelAction = { kind: "click", x: pick.x, y: pick.y, x2: 0, y2: 0, key: "", ms: 80, amount: 0, label: pick.label || "an upgrade" };
                await pilot.release();
                for (const input of compileAction(action, this.area)!) await perform(input, latest.geometry);
                // The pointer is now on the card, not where steering left it.
                pilot.released();
                hit.skill.uses++;
                this.used[hit.skill.name] = (this.used[hit.skill.name] ?? 0) + 1;
                this.journal("local", { skill: hit.skill.name, kind: "choice", label: action.label, live: true });
              }
            }
          } else if (hit && hit.skill.kind !== "play") { why = `recognised ${hit.skill.name}`; break; }
        }
        // No faster than the screen changes, and let replies and messages in.
        const spare = 30 - (performance.now() - now);
        // A short timer can sleep for 15 ms on Windows, so only real spare time is slept.
        if (spare > 8) await delay(spare, undefined, { signal: this.input.signal });
        else await new Promise(resolve => setImmediate(resolve));
      }
    } catch (error) {
      this.incident("the run was interrupted: " + clip(String((error as Error).message), 200));
      throw error;
    } finally {
      this.driving = false;
      await pilot.release();
      this.pilotReport = pilot.report();
      this.journal("drive-end", { ...this.pilotReport, why, tried: pilot.tried, alive: Math.round(attempt.seconds * 10) / 10 });
    }
    if (why === "the screen dimmed" && attempt.seconds > 1.5) this.incident("the attempt ended or a panel opened");
    else if (why === "the picture stopped moving" || why === "no response") this.incident(why);
    if (why === "no response") {
      pilot.restore();
      this.attempt = undefined;
      const tried = pilot.tried.length ? ` I ${pilot.tried.join(", then ")}.` : "";
      if (this.mode === "adaptive" && !this.deafness++) { this.need = "my character does not answer the keys or pointer I send: find out how it is controlled"; return; }
      const text = `My character does not move although I am sending input.${tried} Click the game once, check it is not paused, then press Resume.`;
      this.say("bot", text);
      await this.pause(text);
      return;
    }
    this.handedBack = why === "the screen dimmed" || why === "the picture stopped moving" || why.startsWith("the model saw");
    if (why.startsWith("the model saw")) this.need = "a screen came up during play that needs a decision";
    // Whatever is on screen now is looked at afresh.
    this.previous = undefined;
    this.unknownSince = undefined;
    // Only after real play can the next result screen be a new result.
    if (attempt.seconds > 3) this.outcomeSeen = undefined;
  }

  /** A reply that arrives during live play. Movement in it is already out of date. True to hand the screen back. */
  private async during(turn: Turn, pilot: Pilot) {
    if (turn.status === "ask" || turn.status === "pause") {
      await pilot.release();
      const text = turn.say || (turn.status === "ask" ? "I need your help to continue." : "Paused as you asked.");
      if (!turn.say) this.say("bot", text);
      await this.pause(text);
      return true;
    }
    const movement = new Set([...Object.values(this.options.knowledge.pilot!.keys), "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight"]);
    const dropped = turn.actions.filter(a => a.kind === "move" || a.kind === "drag" || a.kind === "look" || a.kind === "scroll"
      || a.kind === "key" && a.key.split("+").some(k => movement.has(gameKey(k.trim()) ?? "")));
    if (dropped.length) { this.stale += dropped.length; this.journal("stale", { actions: dropped.map(describeAction) }); }
    return turn.screen.kind === "win" || turn.screen.kind === "loss" || turn.screen.kind === "menu" || turn.status === "done";
  }

  private async think(look: Look, changed: number | null, why: string) {
    // One question at a time: an answer still coming from live play is taken first, not thrown away.
    const earlier = this.consult;
    if (earlier) {
      await this.whileWaiting(() => earlier.settled);
      if (this.stopped || this.phase !== "playing") return;
      await this.take(earlier);
    }
    this.activity = this.reflexRunning() ? "Playing with the local reflex while planning." : "Looking and planning.";
    const review = why === "reviewing how the attempt ended" ? this.review : undefined;
    const consult = this.ask(look, changed, why, review ?? this.previous,
      review ? "About a second before the defeat:" : "Previous screenshot:");
    const began = performance.now();
    try { await this.whileWaiting(() => consult.settled); }
    catch (error) { await this.fault(error); }
    this.aiBlockedMs += performance.now() - began;
    const reply = await this.take(consult);
    if (!reply) return;
    const { turn, skill } = reply;
    // A pause or a new message arrived while the model was thinking: do not act on the old view.
    if (consult.epoch !== this.epoch || this.phase !== "playing") return;
    this.previous = look.view;
    this.pressed = undefined;
    if (turn.screen.kind === "win" || turn.screen.kind === "loss") {
      this.outcome(turn.screen.kind);
      this.justEnded = undefined;
      if (this.phase !== "playing") return;
    } else if (turn.screen.kind !== "other") this.outcomeSeen = undefined;
    if (turn.screen.kind === "menu") this.closeAttempt(false);
    // Back in live play with something set up: the study has done what it can.
    if (turn.screen.kind === "play") this.study = 0;

    if (turn.status === "ask" || turn.status === "pause") {
      this.reflex = undefined;
      const text = turn.say || (turn.status === "ask" ? "I need your help to continue." : "Paused as you asked.");
      if (!turn.say) this.say("bot", text);
      await this.pause(text);
      return;
    }
    if (turn.status === "done") {
      this.reflex = undefined;
      if (this.doneOnce) {
        this.journal("done", {}, this.frame);
        this.finish("complete", turn.say || "The objective is visibly achieved.");
        return;
      }
      this.doneOnce = true;
      await delay(1500, undefined, { signal: this.input.signal });
      return;
    }
    this.doneOnce = false;
    // The model's view of live play is seconds old; the pilot has its own.
    if (this.pilotable() && turn.screen.kind === "play") {
      this.stale += turn.actions.length;
      await this.drive();
      return;
    }
    this.setReflex(turn, look);
    if (skill?.kind === "play") {
      this.playing = { skill, policy: addPolicy(skill, this.reflex?.plan ?? null) };
      if (turn.actions.some(a => a.kind === "move" || a.kind === "drag" || a.kind === "key")) this.steered++;
    }
    this.activity = turn.plan || "Playing.";
    if (turn.actions.length) {
      this.handedBack = false;
      const did = await this.act(turn.actions, look, look.view);
      this.history.push({ n: ++this.steps, did, changed: null, verdict: "" });
      // The press that starts a live game is followed by the game itself: take over at once.
      if (this.pilotable() && turn.pilot.use === "on") {
        await delay(600, undefined, { signal: this.input.signal });
        await this.drive();
        return;
      }
    }
    // With a skill for this screen, the next look can be the bot's own.
    const wait = Math.max(turn.wait_ms, turn.actions.length ? 500 : this.reflexRunning() ? 1500 : 1000);
    const until = Date.now() + wait;
    await this.whileWaiting(() => Date.now() >= until);
  }

  /** Apply the model's judgement of the previous step to what is remembered. */
  private judge(turn: Turn) {
    const last = this.history.at(-1);
    if (last && turn.assessment !== "none") last.verdict = `${turn.assessment}${turn.assessment_note ? ": " + turn.assessment_note : ""}`;
    if (this.reflex && (turn.assessment === "worked" || turn.assessment === "partly") && this.reflex.steps >= 15)
      this.options.knowledge.reflex = this.reflex.plan;
  }

  /** Keep what the model said about this screen, for use without it. */
  private learn(turn: Turn, image: Gray) {
    const click = turn.actions.find(a => a.kind === "click");
    const { skill, problem } = learnScreen(this.options.knowledge, turn.screen, image, this.seen, click);
    this.seen.push({ kind: turn.screen.kind, image });
    if (this.seen.length > 8) this.seen.shift();
    if (problem) this.journal("skill-problem", { problem });
    if (skill) this.journal("skill", { name: skill.name, kind: skill.kind, anchors: skill.anchors.length, status: skill.status });
    return skill;
  }

  private setReflex(turn: Turn, look: Look) {
    const { mode, seconds } = turn.reflex;
    const length = (seconds || 20) * 1000;
    this.reflexProblem = "";
    if (mode === "off") this.reflex = undefined;
    else if (mode === "keep") { if (this.reflex) this.reflexUntil = Date.now() + length; }
    else if (mode === "saved") {
      const saved = this.options.knowledge.reflex;
      if (saved) { this.reflex = new Reflex(saved); this.reflexUntil = Date.now() + length; }
      else this.reflexProblem = "No reflex is saved for this game.";
    } else {
      const { plan, problem } = buildReflex(turn.reflex, viewOf(look.view, fullArea, 320));
      this.reflexProblem = problem;
      this.reflex = plan ? new Reflex(plan) : undefined;
      this.reflexUntil = Date.now() + length;
      this.journal("reflex", { plan, problem });
    }
  }

  /** Run a batch of model actions. `seen` is the view they were chosen from. */
  private async act(actions: ModelAction[], look: Look, seen: Frame | null) {
    const done: string[] = [];
    let { geometry } = look;
    // Do not press a button that moved or vanished while the model was thinking.
    if (seen && !this.reflexRunning() && actions[0] && (actions[0].kind === "click" || actions[0].kind === "double_click")) {
      const now = await this.look();
      geometry = now.geometry;
      if (!stillThere(seen, now.view, actions[0])) {
        this.warnings.push("Your click was skipped because that spot changed before it could be pressed. Look again.");
        this.journal("skipped", { action: actions[0] }, encodeFrame(now.view));
        return "skipped: the screen changed before the click";
      }
    }
    for (const action of actions) {
      this.input.signal.throwIfAborted();
      const compiled = compileAction(action, this.area);
      if (!compiled) {
        this.warnings.push(`This action is not allowed or incomplete: ${describeAction(action)}.`);
        continue;
      }
      this.activity = action.label || describeAction(action);
      for (const input of compiled) await this.perform(input, geometry);
      this.actions++;
      done.push(describeAction(action));
      this.journal("action", { action, input: compiled });
      await delay(150, undefined, { signal: this.input.signal });
    }
    await this.options.session.releaseAll();
    // releaseAll disarms nothing; input stays armed for the next step.
    return done.join(", ") || "no permitted action";
  }
}
