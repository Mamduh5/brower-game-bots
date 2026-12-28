import { setTimeout as delay } from "node:timers/promises";
import type { DesktopAction, DesktopObservation, DesktopSession, DesktopWindow } from "@game-bots/environment-sdk";
import { changedFraction, decodeFrame, encodeFrame, fullArea, resemblance, signature, viewOf, type Area, type Frame } from "./frames.js";
import { addMessage, addNote, goalFor, setGoal, stillThere, type Knowledge } from "./knowledge.js";
import { playInstructions } from "./prompt.js";
import { compileAction, describeAction, Turn, turnSchema, type AgentMode, type ModelAction } from "./protocol.js";
import { matchWidth, View, type Gray } from "./recognize.js";
import { buildReflex, Reflex, type ReflexPlan } from "./reflex.js";
import { addPolicy, bestPolicy, choose, closest, learnScreen, placeOf, recognize, scoreSkill, searchSizes, type Hit, type Policy, type Seen, type Skill } from "./skills.js";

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
}

interface Look { full: Frame; view: Frame; geometry: string }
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

  constructor(private readonly options: AgentOptions) {
    this.transcript = options.transcript ?? [];
    this.titles = [options.window.title];
    this.mode = options.mode ?? "adaptive";
  }

  get target() { return this.options.wins ?? goalFor(this.options.knowledge, this.options.objective) ?? 0; }
  get metrics() {
    return { mode: this.mode, aiCalls: this.calls, usd: this.usd, localActions: this.localActions,
      wins: this.wins, losses: this.losses, skillsUsed: { ...this.used }, aiReasons: { ...this.asked } };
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
    // The screen may have changed while paused.
    this.previous = undefined;
    this.pressed = undefined;
    this.unknownSince = this.unchangedSince = undefined;
    // The window may have been resized while paused.
    this.searched = 0;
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
    return { full, view: viewOf(full, this.area, small ? 320 : 1280), geometry: image.geometry };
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
    if (changed !== null) this.still = changed < 0.004 ? this.still + 1 : 0;
    if (this.still >= 9) {
      this.still = 0;
      const question = "The screen has not reacted to my last several attempts. Can you tell me how this is operated, or what I should do?";
      this.say("bot", question);
      this.journal("stuck", {}, this.frame);
      await this.pause(question);
      return;
    }
    await this.think(look, changed, view, why);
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
  private async find(view: View): Promise<Hit | null> {
    const first = !this.searched;
    let hit = recognize(this.options.knowledge, view, this.sizes);
    // A weak first match may be a poor size; an unknown screen may be a new one.
    if (hit ? first && hit.score < 0.9 : first || Date.now() - this.searched > 4000) {
      this.searched = Date.now();
      const other = await searchSizes(this.options.knowledge, view);
      if (other && (!hit || other.score > hit.score + 0.02)) hit = other;
    }
    if (!hit) return null;
    this.searched ||= Date.now();
    if (Math.abs(hit.scale - this.sizes[0]!) > 0.005) this.journal("size", { scale: Number(hit.scale.toFixed(3)), skill: hit.skill.name });
    this.sizes = [hit.scale, ...this.sizes.filter(s => Math.abs(s - hit!.scale) > 0.005)].slice(0, 3);
    return hit;
  }

  /** Act from learned skills. False when the model is needed, with the reason in `need`. */
  private async local(look: Look, view: View): Promise<boolean> {
    const hit = await this.find(view);
    if (!hit) {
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
      if (skill.kind === "loss" && this.mode === "independent" && this.lossStreak >= 5) {
        this.finish("assistance", "I lost five times in a row with what I know. Use Adaptive or Learn mode so I can find a better way.");
        return true;
      }
      // Ask for help with repeated defeats, less and less often, then stop and say so.
      if (skill.kind === "loss" && this.mode === "adaptive" && this.lossStreak >= this.nextStudy) {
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
    const button = placeOf(hit, skill.advance, 0.75);
    if (!button) return this.cannot(`I cannot find the button I learned on "${skill.name}"`);
    await this.press(look, skill, button.x, button.y, `continue from ${skill.name}`);
    return true;
  }

  private async press(look: Look, skill: Skill, x: number, y: number, label: string) {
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
    this.activity = `Playing on my own: ${this.reflex?.plan.description ?? "leaving the controls alone"}.`;
    this.previous = look.view;
    await this.rest(1200);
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

  private async think(look: Look, changed: number | null, view: View, why: string) {
    if (this.mode === "independent") throw new Error("Independent mode never calls the model");
    const images: BrainRequest["images"] = [];
    if (this.previous) {
      const small = viewOf(this.previous, fullArea, 512);
      images.push({ label: "Previous screenshot:", png: encodeFrame(small), width: small.width, height: small.height });
    }
    images.push({ label: "Current screenshot:", png: this.frame!, width: look.view.width, height: look.view.height });
    let prompt = `${this.prompt(changed)}\n\nWhy you were called: ${why}.`;
    if (this.study || why === "working out repeated defeats") prompt += ` You have lost ${this.lossStreak} times in a row at this point with what was learned, ` +
      "so repeating it is pointless. Work out why. Besides steering, look for anything the game offers to make the next attempt stronger " +
      "(upgrades, equipment, a shop paid with in-game currency, other choices) and use it, then start again. " +
      "During live play set a reflex that survives by itself, because the local program will reuse it.";
    const request: BrainRequest = { name: "turn", instructions: playInstructions, prompt, images, schema: turnSchema };
    const epoch = this.epoch, heard = this.newMessages;
    this.activity = this.reflexRunning() ? "Playing with the local reflex while planning." : "Looking and planning.";
    this.journal("look", { prompt: request.prompt }, this.frame);
    let settled = false;
    const answer = this.options.brain.ask(request, this.stopping.signal)
      .then(value => ({ value, error: undefined }), (error: unknown) => ({ value: undefined, error }))
      .finally(() => { settled = true; });
    try { await this.whileWaiting(() => settled); }
    catch (error) { await this.fault(error); }
    const result = await answer;
    if (this.stopped) return;
    if (result.error !== undefined) throw result.error;
    this.calls++;
    this.asked[why] = (this.asked[why] ?? 0) + 1;
    this.usd += result.value!.usd;
    const parsed = Turn.safeParse(result.value!.value);
    if (!parsed.success) throw new BrainError("The AI reply did not have the expected form.", true);
    const turn = parsed.data;
    this.journal("turn", { turn, ms: result.value!.ms, usd: result.value!.usd });
    this.scene = turn.scene;
    this.plan = turn.plan;
    // An empty memo does not wipe what was kept; a new one replaces it.
    if (turn.memo) this.memo = turn.memo;
    this.warnings = [];
    this.judge(turn);
    // New pictures are kept at the same scale as the ones already known.
    const skill = this.learn(turn, view.at(this.sizes[0]!));
    setGoal(this.options.knowledge, this.options.objective, turn.goal_wins);
    for (const rated of turn.choices)
      for (const card of this.options.knowledge.cards) if (card.label.toLowerCase() === rated.label.toLowerCase()) card.value = rated.value;
    if (turn.mode !== "keep" && turn.mode !== this.mode) {
      this.mode = turn.mode;
      this.journal("mode", { mode: turn.mode });
    }
    for (const note of turn.remember) addNote(this.options.knowledge, note, heard ? "user" : "agent");
    if (turn.say) this.say("bot", turn.say);
    this.newMessages -= heard;
    this.options.save();
    // A pause or a new message arrived while the model was thinking: do not act on the old view.
    if (epoch !== this.epoch || this.phase !== "playing") return;
    this.previous = look.view;
    this.pressed = undefined;
    if (turn.screen.kind === "win" || turn.screen.kind === "loss") {
      this.outcome(turn.screen.kind);
      if (this.phase !== "playing") return;
    } else if (turn.screen.kind !== "other") this.outcomeSeen = undefined;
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
    this.setReflex(turn, look);
    if (skill?.kind === "play") {
      this.playing = { skill, policy: addPolicy(skill, this.reflex?.plan ?? null) };
      if (turn.actions.some(a => a.kind === "move" || a.kind === "drag" || a.kind === "key")) this.steered++;
    }
    this.activity = turn.plan || "Playing.";
    if (turn.actions.length) {
      const did = await this.act(turn.actions, look, look.view);
      this.history.push({ n: ++this.steps, did, changed: null, verdict: "" });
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
