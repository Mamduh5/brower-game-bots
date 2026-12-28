import { setTimeout as delay } from "node:timers/promises";
import type { DesktopAction, DesktopObservation, DesktopSession, DesktopWindow } from "@game-bots/environment-sdk";
import { changedFraction, decodeFrame, encodeFrame, fullArea, viewOf, type Area, type Frame } from "./frames.js";
import { addMessage, addNote, findStep, learnStep, stillThere, type Knowledge, type Step } from "./knowledge.js";
import { playInstructions } from "./prompt.js";
import { compileAction, describeAction, Turn, turnSchema, type ModelAction } from "./protocol.js";
import { buildReflex, Reflex } from "./reflex.js";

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
  private lastBatch: { frame: Frame; actions: ModelAction[]; reusable: string; replayed?: Step } | undefined;
  private reflex: Reflex | undefined;
  private reflexUntil = 0;
  private reflexProblem = "";
  /** What the model asked to keep from earlier screens of this run. */
  private memo = "";
  private warnings: string[] = [];
  private newMessages = 0;
  private spoke = false;
  private readonly replayed = new Set<string>();
  private still = 0;
  private doneOnce = false;
  private faults = 0;
  private activeMs = 0;

  constructor(private readonly options: AgentOptions) {
    this.transcript = options.transcript ?? [];
    this.titles = [options.window.title];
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
    this.spoke = true;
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
      this.journal("end", { outcome: this.phase, reason: this.reason, calls: this.calls, usd: this.usd, actions: this.actions });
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
    this.lastBatch = undefined;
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
        for (const action of this.reflex!.step(now.view, this.area)) await this.perform(action, now.geometry);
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
    if (changed !== null) this.still = changed < 0.004 ? this.still + 1 : 0;
    if (this.still >= 9) {
      this.still = 0;
      const question = "The screen has not reacted to my last several attempts. Can you tell me how this is operated, or what I should do?";
      this.say("bot", question);
      this.journal("stuck", {}, this.frame);
      await this.pause(question);
      return;
    }
    if (await this.replay(look)) return;
    await this.think(look, changed);
  }

  /** Repeat a navigation step learned earlier, without asking the model. */
  private async replay(look: Look) {
    // Once the user has spoken in this run, every screen is judged afresh.
    if (this.spoke || this.reflexRunning()) return false;
    const step = findStep(this.options.knowledge, this.options.objective, look.view, this.replayed);
    if (!step) return false;
    this.replayed.add(step.id);
    this.activity = `Using a remembered step: ${step.name}.`;
    this.journal("replay", { step: step.name }, this.frame);
    this.lastBatch = { frame: look.view, actions: step.actions, reusable: "", replayed: step };
    this.previous = look.view;
    await this.act(step.actions, look, null);
    step.uses++;
    this.history.push({ n: ++this.steps, did: `remembered step "${step.name}"`, changed: null, verdict: "" });
    this.options.save();
    await delay(900, undefined, { signal: this.input.signal });
    return true;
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

  private async think(look: Look, changed: number | null) {
    const images: BrainRequest["images"] = [];
    if (this.previous) {
      const small = viewOf(this.previous, fullArea, 512);
      images.push({ label: "Previous screenshot:", png: encodeFrame(small), width: small.width, height: small.height });
    }
    images.push({ label: "Current screenshot:", png: this.frame!, width: look.view.width, height: look.view.height });
    const request: BrainRequest = { name: "turn", instructions: playInstructions, prompt: this.prompt(changed), images, schema: turnSchema };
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
    for (const note of turn.remember) addNote(this.options.knowledge, note, heard ? "user" : "agent");
    if (turn.say) this.say("bot", turn.say);
    this.newMessages -= heard;
    this.options.save();
    // A pause or a new message arrived while the model was thinking: do not act on the old view.
    if (epoch !== this.epoch || this.phase !== "playing") return;
    this.previous = look.view;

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
    this.activity = turn.plan || "Playing.";
    if (turn.actions.length) {
      this.lastBatch = { frame: look.view, actions: turn.actions, reusable: turn.reusable_step };
      const did = await this.act(turn.actions, look, look.view);
      this.history.push({ n: ++this.steps, did, changed: null, verdict: "" });
    } else this.lastBatch = undefined;
    const wait = Math.max(turn.wait_ms, turn.actions.length ? 500 : this.reflexRunning() ? 1500 : 1000);
    const until = Date.now() + wait;
    await this.whileWaiting(() => Date.now() >= until);
  }

  /** Apply the model's judgement of the previous batch to what is remembered. */
  private judge(turn: Turn) {
    const last = this.history.at(-1);
    if (last && turn.assessment !== "none") last.verdict = `${turn.assessment}${turn.assessment_note ? ": " + turn.assessment_note : ""}`;
    const good = turn.assessment === "worked" || turn.assessment === "partly";
    const bad = turn.assessment === "failed" || turn.assessment === "no_effect";
    const batch = this.lastBatch;
    this.lastBatch = undefined;
    if (batch?.reusable && turn.assessment === "worked")
      learnStep(this.options.knowledge, batch.reusable, this.options.objective, batch.frame, batch.actions);
    if (batch?.replayed && bad && ++batch.replayed.misses >= 2)
      this.options.knowledge.steps = this.options.knowledge.steps.filter(s => s !== batch.replayed);
    if (this.reflex && good && this.reflex.steps >= 15) this.options.knowledge.reflex = this.reflex.plan;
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
        this.lastBatch = undefined;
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
