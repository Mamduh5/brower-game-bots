import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { LeapLearner, predict, type Arc, type Strategy, type Launch } from "@game-bots/agent-player";
import { DinoVision, dinoTarget, ScoreTracker } from "@game-bots/chrome-dino";
import { VisualSession } from "@game-bots/environment-playwright";

export const Limits = z.object({
  attempts: z.number().int().min(1).max(20).default(5),
  seconds: z.number().int().min(10).max(300).default(90),
  actions: z.number().int().min(1).max(500).default(120)
});
export type Limits = z.infer<typeof Limits>;
export type Metrics = Record<string, string | number>;
interface Controls {
  limits: Limits;
  target: () => number;
  strategy: () => Strategy;
  arcs: Arc[];
  signal: AbortSignal;
  event: (s: string) => void;
  sample?: (pids: number[]) => void;
  preview: (png: Buffer, score: number | null, activity: string, metrics: Metrics) => void;
}
export type Outcome = "goal" | "collision" | "limit" | "uncertain" | "paused" | "stopped";
const ms = (n: number) => Math.round(n * 100) / 100;
const p95 = (values: number[]) => ms([...values].sort((a, b) => a - b)[Math.ceil(values.length * 0.95) - 1] ?? 0);

class PerformanceLog {
  observation: number[] = [];
  perception: number[] = [];
  decision: number[] = [];
  dispatch: number[] = [];
  reaction: number[] = [];
  intervals: number[] = [];
  stale = 0;
  lowContrast = 0;
  missed = 0;
  startupInput = 0;
  peakRss = 0;
  private start = performance.now();
  private cpu = process.cpuUsage();

  summary(session: VisualSession, lost: number) {
    const usage = process.cpuUsage(this.cpu);
    const elapsed = performance.now() - this.start;
    this.peakRss = Math.max(this.peakRss, process.memoryUsage.rss());
    const span = this.intervals.reduce((a, b) => a + b, 0);
    return {
      frames: this.observation.length, hz: span ? ms(1000 * this.intervals.length / span) : 0,
      observationP95Ms: p95(this.observation), perceptionP95Ms: p95(this.perception),
      decisionP95Ms: p95(this.decision), dispatchP95Ms: p95(this.dispatch),
      observationToActionP95Ms: p95(this.reaction), intervalP95Ms: p95(this.intervals),
      stale: this.stale, replaced: session.dropped, missedWindows: this.missed, playerLost: lost, lowContrastFrames: this.lowContrast,
      startupInputMs: this.startupInput,
      nodeCpuPercent: ms((usage.user + usage.system) / (10 * elapsed)), nodePeakMiB: ms(this.peakRss / 1048576)
    };
  }
}

export async function runAttempt(root: string, controls: Controls) {
  const { limits, arcs, event } = controls;
  const id = randomUUID();
  const startedAt = new Date().toISOString();
  const initial = controls.strategy();
  const initialTarget = controls.target();
  const session = new VisualSession(dinoTarget);
  const watch = new PerformanceLog();
  const vision = new DinoVision();
  const tracker = new ScoreTracker();
  const trace: { at: number; score: number | null; type: string; launch?: Launch; strategy?: Strategy; ageMs?: number; dispatchMs?: number; flightWithoutMemoryMs?: number | null }[] = [];
  const counter: { at: number; raw: number }[] = [];
  const images = new Map<string, Buffer>();
  // Keep a bounded history around a miss, including observations where no
  // input was sent. A jump-only log cannot explain a late or absent action.
  const recent: { at: number; age: number; y: number | null; x: number | null; width: number | null;
    next: number | null; speed: number; decision: string; png: Buffer }[] = [];
  const begin = performance.now();
  const timer = AbortSignal.timeout(limits.seconds * 1000);
  const signal = AbortSignal.any([timer, controls.signal]);
  let score: number | null = null, actions = 0;
  let outcome: Outcome = "uncertain", reason = "No verified outcome";
  let learner: LeapLearner | undefined;
  let candidate: Strategy | null = null;
  let metrics: Metrics = {};
  let resources: Awaited<ReturnType<VisualSession["resources"]>> | undefined;
  let previous = 0, shown = 0, changed = 0, launchTime = 0;
  let interval = 0, dispatch = 0;
  try {
    await session.start(signal);
    if (controls.sample) controls.sample(await session.processIds().catch(() => []));
    // The idle page may only render once before play begins.
    const idle = await session.still(signal);
    const start = vision.observe(idle.png);
    if (!start.player || start.over || start.score !== null || start.objects.length) throw Error("Start screen not recognized");
    images.set("start", idle.png);
    learner = new LeapLearner(start.player.y, arcs);
    controls.preview(idle.png, null, "Testing Space and measuring movement", {});
    event("Observed player at (" + start.player.x + ", " + start.player.y + "). Testing Space.");
    const origin = Date.now();
    await session.setKey("Space", true, signal);
    watch.startupInput = Date.now() - origin;
    launchTime = changed = Date.now();
    actions++;
    learner.dispatched(launchTime, null);
    let arcCount = 0, overAt = 0, lateInput = 0;
    while (true) {
      signal.throwIfAborted();
      const f = overAt ? await session.still(signal) : await session.next(signal);
      const strategy = controls.strategy();
      const maxAge = strategy.latency ? 65 : 100;
      if (f.captured < origin || f.captured <= previous || f.received < f.captured - 3 || (!overAt && Date.now() - f.captured > maxAge)) {
        watch.stale++;
        if (Date.now() - Math.max(previous, launchTime) > 2500) { reason = "No sufficiently fresh observation for 2.5 seconds."; break; }
        continue;
      }
      const read = performance.now();
      const scene = vision.observe(f.png, strategy.small);
      if (scene.contrast < 128) {
        watch.lowContrast++;
        if (!images.has("transition") && scene.contrast < 85) images.set("transition", f.png);
      }
      const elapsed = f.captured - origin;
      const trusted = tracker.update(scene.score, elapsed);
      if (scene.score !== null && scene.score >= controls.target()) {
        if (counter.length < 12) counter.push({ at: ms(elapsed), raw: scene.score });
      }
      watch.observation.push(Math.max(0, f.received - f.captured));
      watch.perception.push(performance.now() - read);
      if (previous) {
        const difference = f.captured - previous;
        watch.intervals.push(difference);
        interval = interval ? interval * 0.9 + difference * 0.1 : difference;
      }
      previous = f.captured;
      if (trusted !== score) changed = Date.now();
      score = trusted;
      images.set("end", f.png);
      if (scene.score !== null && scene.score >= controls.target() && !images.has("threshold")) images.set("threshold", f.png);
      if (tracker.confirmed(controls.target())) {
        outcome = "goal"; reason = "Two visible counter readings confirmed at least " + score + " points."; break;
      }
      if (scene.over) {
        if (!overAt) {
          overAt = f.captured;
          await delay(50, undefined, { signal });
          continue;
        }
        outcome = "collision";
        const analysis = learner.diagnose(strategy);
        candidate = analysis.candidate; reason = analysis.reason;
        break;
      }
      // A changing palette can hide the banner on the confirmation frame.
      // Stay in read-only capture mode until it returns or the deadline passes.
      if (overAt && Date.now() - overAt < 1000) {
        await delay(100, undefined, { signal });
        continue;
      }
      if (overAt || Date.now() - changed > 5500) {
        reason = overAt ? "Game over could not be confirmed" : "Score missing or unchanged for 5.5 s. Check the browser version and rendering.";
        break;
      }
      const before = performance.now();
      const allowance = strategy.latency ? Math.max(dispatch, lateInput) : dispatch;
      const choice = learner.decide(scene, f.captured, Date.now() - f.captured, Math.min(allowance, 50), interval, strategy);
      watch.decision.push(performance.now() - before);
      recent.push({ at: ms(elapsed), age: ms(Date.now() - f.captured), y: scene.player?.y ?? null,
        x: scene.objects[0]?.x ?? null, width: scene.objects[0]?.width ?? null, next: scene.objects[1]?.x ?? null,
        speed: Math.round(1000 * learner.lastSpeed), decision: choice.kind === "jump" ? "jump" : choice.reason, png: f.png });
      if (recent.length > 90) recent.shift();
      if (arcCount < learner.learned.length) {
        const arc = learner.learned[arcCount++]!;
        if (arcCount === 1) event("Space lifted the player " + arc.lift + " px. Landing after " + arc.flight + " ms.");
      }
      if (choice.kind === "lost") { reason = choice.reason; break; }
      if (choice.kind === "jump" || choice.kind === "release") {
        const down = choice.kind === "jump";
        const age = Date.now() - f.captured;
        if (down && age > maxAge) { watch.stale++; continue; }
        if (down && actions >= limits.actions) { outcome = "limit"; reason = "Action limit reached."; break; }
        const sent = performance.now();
        await session.setKey("Space", down, signal);
        const inputMs = performance.now() - sent;
        if (down) {
          actions++;
          launchTime = Date.now();
          learner.dispatched(launchTime, choice.launch);
          dispatch = dispatch ? dispatch * 0.75 + inputMs * 0.25 : inputMs;
          watch.dispatch.push(inputMs);
          lateInput = p95(watch.dispatch.slice(-12));
          watch.reaction.push(age + inputMs);
          const jump = choice.launch;
          if (jump && jump.leadMs - age - inputMs < jump.riseMs) watch.missed++;
          trace.push({ at: ms(elapsed), score, type: jump ? "cross" : "probe", strategy,
            ...(jump ? { launch: jump, flightWithoutMemoryMs: predict(learner.learned, learner.lastSpeed)?.flight ?? null } : {}),
            ageMs: ms(age), dispatchMs: ms(inputMs) });
          if (actions <= 4 || actions % 10 === 0) images.set("jump-" + actions, f.png);
          event(jump ? "Jump at " + jump.gap + " px · " + jump.width + "×" + jump.height + " px · " +
            jump.pxPerSecond + " px/s · " + jump.leadMs + " ms to contact" : "No reliable flight model. Probing Space on clear ground.");
        } else {
          trace.push({ at: ms(elapsed), score, type: "release" });
          if (actions <= 2) images.set("apex-" + actions, f.png);
        }
      }
      if (Date.now() - shown >= 85) {
        if (watch.observation.length < 10 || !metrics.frames || watch.observation.length - Number(metrics.frames) >= 45) {
          metrics = watch.summary(session, learner.lostFrames);
        }
        controls.preview(f.png, score, choice.kind === "jump" ? "Jumping" : choice.reason, metrics);
        shown = Date.now();
      }
    }
  } catch (error) {
    if (controls.signal.aborted) {
      outcome = controls.signal.reason === "pause" ? "paused" : "stopped";
      reason = "Attempt interrupted by " + outcome + " control.";
    } else if (timer.aborted) {
      outcome = "limit"; reason = "Attempt time limit reached.";
    } else {
      const message = error instanceof Error ? error.message.split("\n")[0]! : "";
      reason = /^(Start screen|No fresh|Unexpected game|Lost owned|Invalid input)/.test(message)
        ? message : "Visual browser session failed. Check the Playwright Chromium installation and local resources.";
    }
  } finally {
    if (!signal.aborted) resources = await session.resources().catch(() => undefined);
    await session.close();
  }
  metrics = watch.summary(session, learner?.lostFrames ?? 0);
  const end = images.get("end");
  const failure = outcome === "collision" || outcome === "uncertain";
  if (failure) for (const frame of recent.filter((_, i) => i % 6 === 0)) images.set("before-" + frame.at, frame.png);
  if (end) controls.preview(end, score, reason, metrics);
  const summary = { id, score, outcome, reason, actions, seconds: ms((performance.now() - begin) / 1000), metrics };
  const report = {
    ...summary, startedAt, browser: session.version, resources, initialTarget, target: controls.target(), limits,
    initial, strategy: controls.strategy(), priorArcs: arcs.length, learned: learner?.learned ?? [],
    cleared: learner?.cleared.length ?? 0, candidate, counter, trace,
    ...(failure ? { beforeFailure: recent.map(({ png, ...sample }) => sample) } : {})
  };
  const directory = path.join(root, "data", "coach", "evidence", id);
  await mkdir(directory, { recursive: true });
  await Promise.all([...images].map(([name, png]) => writeFile(path.join(directory, name + ".png"), png)));
  await writeFile(path.join(directory, "attempt.json"), JSON.stringify(report, null, 2));
  return report;
}
export type Attempt = Awaited<ReturnType<typeof runAttempt>>;
