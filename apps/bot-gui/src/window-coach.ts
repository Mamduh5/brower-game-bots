import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { see, WindowStudy, type VisualScene } from "@game-bots/agent-player";
import type { DesktopWindow, DesktopSession, DesktopObservation } from "@game-bots/environment-sdk";
import { Limits } from "./coach-limits.js";
import { WindowMemory, type WindowTrial } from "./window-memory.js";

const Command = Limits.extend({
  action: z.enum(["start", "instruct", "pause", "resume", "stop", "forget", "reset"]),
  permitted: z.boolean().optional(), id: z.string().max(64).optional(),
  text: z.string().trim().min(1).max(500).optional()
}).strict();
type Phase = "idle" | "starting" | "playing" | "paused" | "stopped" | "complete" | "assistance";
type Sample = { image: DesktopObservation; scene: VisualScene };
export function sameWindow(a: DesktopWindow, b: DesktopWindow) {
  return a.handle === b.handle && a.pid === b.pid && a.processStartedAt === b.processStartedAt &&
    a.processName === b.processName && a.title === b.title;
}

export class WindowCoach {
  private phase: Phase = "idle";
  private limits = Limits.parse({});
  private activity = "Ready. The first measurements compare movement with the idle scene.";
  private message = "";
  private decisions: string[] = [];
  private trial: WindowTrial | undefined;
  private study: WindowStudy | undefined;
  private task: Promise<void> | undefined;
  private abort: AbortController | undefined;
  private attempt = 0;
  private frames = 0;
  private revision = 0;
  private stopping = false;
  frame: Buffer | undefined;

  constructor(readonly memory: WindowMemory, private create: () => DesktopSession) {}
  get active() { return !!this.task || this.phase === "paused"; }
  state() {
    const { book, rules } = this.memory;
    return {
      game: this.memory.game, phase: this.phase, objective: book.objective, target: null, score: null,
      activity: this.activity, message: this.message, progress: this.study?.progress ?? "Ready to explore",
      strategy: (rules.layout === "auto" ? "Test movement controls" : rules.layout === "wasd" ? "Use WASD" : "Use arrow keys") +
        " · " + rules.duration + " ms · compare each response with idle frames",
      attempt: this.attempt, limit: this.limits.attempts, decisions: this.decisions, knowledge: this.memory.knowledge,
      results: book.results.map(({ evidence, ...item }) => item),
      metrics: { frames: this.frames, actions: this.trial?.actions ?? 0, savedProbes: Math.min(book.effects.length, 240) }
    };
  }

  private note(text: string) {
    if (this.decisions[0] !== text) this.decisions.unshift(text);
    this.decisions.splice(12);
  }

  async control(raw: unknown): Promise<void> {
    const parsed = Command.safeParse(raw);
    if (!parsed.success) throw Error("Invalid window command or limits.");
    const { action, permitted, text, id, ...limits } = parsed.data;
    if (action === "stop") return this.close();
    if (action === "pause") return this.pause();
    if (action === "reset" || action === "forget") {
      if (this.active) throw Error("Stop before editing saved observations.");
      if (action === "forget") { this.memory.forget(id ?? ""); this.message = "Removed that lesson."; return; }
      this.memory.reset();
      this.clear();
      this.phase = "idle"; this.activity = "Cleared this game's saved learning.";
      return;
    }
    if (action === "instruct") {
      if (!text) throw Error("Enter a correction or question.");
      if (/^(?:please )?(?:stop|stop playing|halt)[.! ]*$/i.test(text)) return this.close();
      if (/^(?:please )?pause(?: playing)?[.! ]*$/i.test(text)) return this.pause();
      if (/\b(why|explain|what did you learn|what have you learned|how did|what happened)\b/i.test(text)) {
        this.message = [this.memory.book.results[0]?.reason, ...this.memory.knowledge.slice(0, 4).map(k => k.detail)]
          .filter(Boolean).join(" · ") || "No observations yet. Start a short control test.";
        return;
      }
      this.message = "Saved for the next decision. " + this.memory.teach(text);
      this.revision++;
      this.note(this.message);
      return;
    }
    if (!permitted) throw Error("Confirm automation is allowed in this game before starting or resuming.");
    if (this.task || this.stopping) throw Error("Wait for the previous window session to release input.");
    if (action === "resume") {
      if (this.phase !== "paused" || !this.trial || !this.study) throw Error("There is no paused window session.");
    } else {
      if (this.active) throw Error("Resume or stop the current attempt.");
      if (!text) throw Error("Enter an objective.");
      const study = new WindowStudy(text, this.memory.book.effects);
      this.clear();
      this.memory.book.objective = text;
      this.memory.save();
      this.limits = limits;
      this.study = study;
      if (study.discoveryOnly) this.message = "I can't verify that objective yet. I will only test movement controls, then ask for guidance.";
      this.newTrial();
    }
    this.phase = "starting";
    this.activity = "Bring the selected game to the foreground. Release physical keys. F8 stops input.";
    this.abort = new AbortController();
    this.task = this.play(this.abort.signal).catch(() => {
      this.phase = "assistance";
      this.activity = "Unable to complete the session. Check local storage and the Windows helper.";
    }).finally(() => { this.abort = undefined; this.task = undefined; });
  }

  private clear() {
    this.frames = this.attempt = 0;
    this.message = ""; this.decisions = []; this.frame = undefined;
    this.trial = undefined; this.study = undefined;
  }
  private newTrial() {
    this.attempt++;
    this.trial = {
      id: randomUUID(), startedAt: new Date().toISOString(), objective: this.memory.book.objective,
      outcome: "starting", score: null, actions: 0, reason: "", seconds: 0, evidence: []
    };
    this.note("Attempt " + this.attempt + " · " + this.memory.book.effects.length + " earlier observations");
  }
  private finish(outcome: string, reason: string) {
    this.activity = reason;
    this.note(reason);
    const trial = this.trial!;
    trial.reason = reason.slice(0, 500);
    trial.outcome = outcome;
    this.memory.record(trial);
  }

  private async pause() {
    if (this.phase === "paused") return;
    if (!this.task) throw Error("No active gameplay.");
    this.abort?.abort("pause");
    await this.task;
  }
  async close() {
    this.stopping = true;
    try {
      this.abort?.abort("stop");
      await this.task;
      if (this.phase === "paused") {
        this.phase = "stopped"; this.finish("stopped", "Stopped while paused. No input remains armed.");
      }
    } finally { this.stopping = false; }
  }

  private async play(signal: AbortSignal): Promise<void> {
    const study = this.study!;
    let trial = this.trial!;
    const remaining = Math.round(1000 * (this.limits.seconds - trial.seconds));
    let begin = performance.now();
    let timeout = AbortSignal.timeout(Math.max(1, remaining));
    let stop = AbortSignal.any([signal, timeout]);
    const timeUsed = () => Math.round((trial.seconds + (performance.now() - begin) / 1000) * 100) / 100;
    let session: DesktopSession | undefined;
    let result = "uncertain", reason = "No verified outcome.";
    let unsafeRetry = false;
    try {
      if (remaining < 1000) throw Error("Attempt budget exhausted");
      session = this.create();
      if (!(await session.listWindows()).some(w => sameWindow(w, this.memory.game.window)))
        throw Error("Target identity changed");
      stop.throwIfAborted();
      const additional = (this.limits.attempts - this.attempt) * this.limits.seconds * 1000;
      await session.bind(this.memory.game.window, remaining + additional);
      stop.throwIfAborted();
      await session.focus();
      // Windows can decline a foreground request. Wait briefly for the user to
      // switch, with no input and no further attempts to take foreground.
      for (let i = 0; ; i++) {
        await delay(200, undefined, { signal: stop });
        try { await session.resume(); break; }
        catch (e) {
          if (i >= 24 || !(e instanceof Error && /focus lost|Release physical/i.test(e.message))) throw e;
        }
      }
      stop.throwIfAborted();
      this.phase = "playing";
      let lastCapture = 0;
      const sample = async (): Promise<Sample> => {
        stop.throwIfAborted();
        const image = await (session!.observeMacro?.() ?? session!.observe());
        stop.throwIfAborted();
        if (!sameWindow(image.window, this.memory.game.window)) throw Error("Target identity changed");
        const health = await session!.health();
        stop.throwIfAborted();
        if (!health.armed) throw Error(health.reason ?? "Native input disarmed");
        const capture = Date.parse(image.capturedAt);
        const age = Date.now() - capture;
        if (!Number.isFinite(age) || age < -50 || age > 450 || capture <= lastCapture) throw Error("Stale observation");
        lastCapture = capture;
        const scene = see(image.png);
        this.frames++;
        this.frame = image.png;
        return { image, scene };
      };
      while (true) {
        if (lastCapture) await delay(20, undefined, { signal: stop });
        this.activity = "Checking the scene before choosing an action.";
        const idle = await sample();
        await delay(130, undefined, { signal: stop });
        const before = await sample();
        if (idle.image.geometry !== before.image.geometry) throw Error("Window geometry changed");
        const revision = this.revision;
        const plan = study.decide(idle.scene, before.scene, this.memory.rules);
        this.activity = plan.reason;
        this.note(plan.reason);
        if (plan.kind === "done" || plan.kind === "help") {
          result = plan.kind === "done" ? "observed" : "uncertain";
          reason = plan.reason; break;
        }
        if (plan.kind !== "act") continue;
        if (trial.actions >= this.limits.actions) {
          if (this.attempt === this.limits.attempts) { result = "limit"; reason = "Action limit reached."; break; }
          // Continue learning in the same armed foreground session. Never
          // refocus a game or start a new helper because a budget expired.
          stop.throwIfAborted();
          trial.seconds = timeUsed();
          this.finish("limit", "Action limit reached.");
          this.newTrial();
          trial = this.trial!;
          begin = performance.now();
          timeout = AbortSignal.timeout(this.limits.seconds * 1000);
          stop = AbortSignal.any([signal, timeout]);
          continue;
        }
        const age = Date.now() - Date.parse(before.image.capturedAt);
        if (!Number.isFinite(age) || age < -50 || age > 450) throw Error("Stale observation");
        stop.throwIfAborted();
        unsafeRetry = !["discover", "reach"].includes(study.steps[study.stage - 1]!.kind);
        trial.actions++;
        await session.execute(plan.action, before.image.geometry, stop);
        await delay(150, undefined, { signal: stop });
        const after = await sample();
        if (before.image.geometry !== after.image.geometry) throw Error("Window geometry changed");
        const t = Date.parse(before.image.capturedAt);
        const idleMs = t - Date.parse(idle.image.capturedAt);
        const activeMs = Date.parse(after.image.capturedAt) - t;
        if (Math.min(idleMs, activeMs) <= 0) throw Error("Stale observation");
        const measurement = study.record(plan, idle.scene, before.scene, after.scene, activeMs / idleMs);
        unsafeRetry = false;
        trial.evidence.push({ action: plan.reason, before: before.image.sha256, after: after.image.sha256, ...measurement });
        if (trial.evidence.length > 32) trial.evidence.shift();
        this.note(measurement.note);
        this.activity = measurement.note;
        if (revision !== this.revision) this.note("Applying updated coaching after the last observation.");
        this.memory.save();
      }
    } catch (error) {
      const native = error instanceof Error ? error.message : "";
      const health = await session?.health().catch(() => undefined);
      if (signal.reason === "stop" || /F8/.test(native + health?.reason)) {
        result = "stopped"; reason = signal.reason === "stop" ? "Stopped." : "F8 emergency stop.";
      } else if (timeout.aborted || remaining < 1000 || /deadline/i.test(native)) {
        result = "limit"; reason = "Time limit reached.";
      } else if (signal.reason === "pause" || /focus lost|Window geometry|physical keys|physical modifier|window moved/i.test(native)) {
        result = "paused"; reason = "Paused. Check the game and resume to return focus.";
      } else {
        reason = /target identity|target window/i.test(native) ? "The selected game changed or closed. Select it again." :
          /another desktop|occluded|off screen|stale observation|capture exceeds|interactive desktop/i.test(native)
            ? native : "Observation or input failed. Check the selected window, native helper and permissions.";
      }
      if (unsafeRetry && (result === "limit" || result === "paused")) {
        result = "uncertain"; reason = "Interrupted during a discrete input. Check its effect before retrying.";
      }
    } finally {
      if (session) {
        try { await session.releaseAll(); }
        catch { result = "uncertain"; reason = "Could not verify input release. Check the game before retrying."; }
        try { await session.close(); }
        catch { result = "uncertain"; reason = "The Windows helper did not confirm shutdown. Check input before retrying."; }
      }
      trial.seconds = timeUsed();
    }
    if (signal.reason === "stop" && result !== "uncertain") { result = "stopped"; reason = "Stopped."; }
    if (result === "paused") {
      this.phase = "paused"; this.activity = reason; this.note(reason); return;
    }
    this.finish(result, reason);
    this.memory.book.effects = this.memory.book.effects.slice(-240);
    this.phase = result === "observed" ? "complete" : result === "stopped" ? "stopped" : "assistance";
  }
}
