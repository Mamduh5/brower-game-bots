import { setTimeout as delay } from "node:timers/promises";
import { describe, interpret } from "@game-bots/agent-player";
import { z } from "zod";
import { CoachAdvisor } from "./coach-advisor.js";
import { Limits, runAttempt, type Metrics } from "./coach-attempt.js";
import { CoachMemory } from "./coach-memory.js";

const Request = Limits.extend({
  action: z.enum(["start", "instruct", "pause", "resume", "stop", "reset", "forget", "advise", "pauseAI", "resumeAI"]),
  text: z.string().trim().min(1).max(500).optional(),
  provider: z.enum(["openai", "google"]).optional(), id: z.string().max(64).optional()
}).strict();
type Phase = "idle" | "starting" | "playing" | "paused" | "stopped" | "complete" | "assistance";

export class CoachManager {
  private readonly memory: CoachMemory;
  private phase: Phase = "idle";
  private attempt = 0;
  private limits = Limits.parse({});
  private score: number | null = null;
  private activity = "Ready to investigate the game.";
  private message = "";
  private metrics: Metrics = {};
  private decisions: string[] = [];
  private task: Promise<void> | undefined;
  private run: AbortController | undefined;
  private step: AbortController | undefined;
  private paused = false;
  frame: Buffer | undefined;

  constructor(private readonly root: string, private readonly advisor = new CoachAdvisor(root)) {
    this.memory = new CoachMemory(root);
    if (this.memory.problem) this.phase = "assistance";
  }

  get active() { return !!this.task || this.advisor.status().busy; }

  state() {
    const { book } = this.memory;
    return {
      phase: this.phase, objective: book.objective, target: book.target, attempt: this.attempt,
      score: this.score, limit: this.limits.attempts, activity: this.activity, strategy: describe(this.memory.strategy),
      message: this.memory.problem || this.message, knowledge: this.memory.knowledge, decisions: this.decisions,
      results: book.results.slice(0, 20), metrics: this.metrics, ai: this.advisor.status()
    };
  }

  private note(s: string) { this.decisions.unshift(s); this.decisions.splice(12); }

  async control(raw: unknown): Promise<ReturnType<CoachManager["state"]>> {
    const data = Request.safeParse(raw);
    if (!data.success) throw Error("Invalid coach command or limit.");
    const { action, text, id, provider, ...limits } = data.data;
    const { book } = this.memory;
    if (action === "stop") await this.close();
    else if (action === "pauseAI") this.advisor.pause();
    else if (action === "resumeAI") this.advisor.resume();
    else if (action === "advise") {
      if (!provider || !book.results.length) throw Error("Finish an attempt and select a provider first.");
      const change = await this.advisor.advise(provider, this.memory.review());
      if (change !== "abstain") this.memory.teach("Review of recent measurements", [change], provider);
      this.message = change === "abstain" ? "Advisor proposed no change." : "Testing advisor suggestion — " + change;
    } else if (action === "reset" || action === "forget") {
      if (this.task || this.advisor.status().busy) throw Error("Stop gameplay and any review before editing memory.");
      if (action === "reset") {
        this.memory.reset();
        this.phase = "idle"; this.attempt = 0; this.activity = "Ready to investigate the game.";
        this.metrics = {}; this.score = null; this.decisions = []; this.frame = undefined;
        this.message = "Learning reset. Separate evidence and cost records retained.";
      } else if (id) { this.memory.forget(id); this.message = "Learning item removed."; }
      else throw Error("Select the knowledge to remove.");
    } else if (action === "pause" || action === "resume") this.setPaused(action === "pause");
    else {
      if (!text) throw Error("Enter a goal or instruction.");
      const { command, changes, target } = interpret(text);
      if (command === "stop") return this.control({ action: "stop" });
      if (command === "pause") return this.control({ action: "pause" });
      if (command === "explain") {
        const failure = book.results.find(r => ["collision", "limit", "uncertain"].includes(r.outcome));
        this.message = failure ? failure.reason + " " + failure.actions + " actions. " +
          (failure.metrics.stale ?? 0) + " stale frames." : "No failed attempts recorded.";
        return this.state();
      }
      if (this.memory.problem) throw Error(this.memory.problem);
      if (action === "start" && this.task) throw Error("The bot already has an active session.");
      if (target !== null) { book.target = target; book.objective = text; }
      if (changes.length) {
        this.memory.teach(text, changes);
        this.message = "Testing " + changes.join(", ") + " on the next eligible crossing.";
        if (changes.includes("latency")) {
          const metrics = this.metrics.frames ? this.metrics : book.results[0]?.metrics;
          if (metrics?.frames) {
            const stages = ["observation", "perception", "decision", "dispatch"]
              .map(stage => ({ stage, value: Number(metrics[stage + "P95Ms"]) || 0 }))
              .sort((a, b) => b.value - a.value);
            this.message += " Slowest measured stage at p95 was " + stages[0]!.stage + " (" + stages[0]!.value +
              " ms). Rejecting older frames and reserving more time for input.";
          }
        }
        this.note(this.message);
      } else {
        this.memory.save();
        this.message = command === "remember" ? "Saved game knowledge and results." : "";
      }
      if (command === "play" || (action === "start" && changes.length)) {
        if (this.paused) this.setPaused(false);
        else if (!this.task) this.start(limits);
      }
    }
    return this.state();
  }

  private setPaused(value: boolean) {
    if (!this.task || this.run?.signal.aborted) throw Error("No active session.");
    this.paused = value;
    if (value) {
      this.phase = "paused";
      this.activity = "Paused. Resume begins a fresh attempt within the remaining budget.";
      this.step?.abort("pause");
    } else if (this.phase === "paused") {
      this.phase = "starting";
      this.activity = "Resuming with a new game.";
    }
  }

  private start(limits: Limits) {
    this.limits = limits;
    this.advisor.beginSession();
    this.run = new AbortController();
    this.attempt = 0;
    this.paused = false;
    this.decisions = [];
    this.task = this.play(this.run.signal).catch(() => {
      this.phase = "assistance";
      this.activity = "Session ended. Check local evidence storage and browser availability.";
    }).finally(() => { this.task = undefined; this.step = undefined; });
  }

  private async play(signal: AbortSignal) {
    const { book } = this.memory;
    let uncertain = 0;
    const deadline = performance.now() + this.limits.attempts * this.limits.seconds * 1000 + 300000;
    while (!signal.aborted && this.attempt < this.limits.attempts) {
      while (this.paused && !signal.aborted && performance.now() < deadline) await delay(100);
      if (signal.aborted || performance.now() >= deadline) break;
      this.attempt++;
      this.step = new AbortController();
      this.phase = "starting";
      this.activity = "Opening a fresh, isolated Chrome Dino session.";
      this.metrics = {}; this.score = null; this.frame = undefined;
      this.note("Attempt " + this.attempt + " · " + book.arcs.length + " prior flights · " + describe(this.memory.strategy));
      const report = await runAttempt(this.root, {
        limits: this.limits, target: () => book.target, strategy: () => this.memory.strategy, arcs: book.arcs,
        signal: AbortSignal.any([signal, this.step.signal]),
        event: text => this.note(text),
        preview: (png, score, activity, metrics) => {
          if (signal.aborted || this.paused) return;
          this.phase = "playing"; this.frame = png; this.score = score; this.activity = activity; this.metrics = metrics;
        }
      });
      this.memory.record(report);
      this.note(report.reason);
      this.metrics = report.metrics;
      if (signal.aborted) break;
      if (report.outcome === "goal") {
        this.phase = "complete"; this.activity = report.reason;
        this.message = "Recorded " + report.cleared + " completed crossings and " + report.learned.length + " flights.";
        return;
      }
      if (report.outcome === "uncertain" && ++uncertain >= 2) break;
      if (report.outcome === "collision" || report.outcome === "uncertain") this.message = report.reason;
    }
    this.phase = signal.aborted ? "stopped" : "assistance";
    this.activity = signal.aborted ? "Stopped. Game closed." : uncertain >= 2
      ? "Unable to verify the game twice. " + book.results[0]?.reason
      : "Session limit reached without confirming the objective. " + (book.results[0]?.reason ?? "");
    this.paused = false;
  }

  async close() {
    if (this.advisor.status().busy) this.advisor.pause();
    this.run?.abort("stop");
    await this.task;
  }
}
