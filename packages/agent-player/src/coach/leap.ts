import { z } from "zod";
import type { Strategy } from "./instructions.js";

export interface Box { x: number; y: number; width: number; height: number }
export interface Scene { player: Box | undefined; objects: Box[] }
export const Arc = z.object({
  flight: z.number().min(150).max(1500),
  apex: z.number().min(50).max(1000),
  lift: z.number().min(10).max(500),
  speed: z.number().min(0).max(5)
});
export type Arc = z.infer<typeof Arc>;
export interface Launch {
  width: number; height: number; gap: number; pxPerSecond: number;
  leadMs: number; desiredMs: number; riseMs: number; latestMs: number;
  flightMs: number; biasMs: number; observations: number; nextGap: number | null;
}

const round = Math.round;
function median(values: number[]) {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)]!;
}

// A rolling, appearance-independent model for one-dimensional approaches.
// Samples reset on a discontinuity rather than measuring between distinct objects.
class Approach {
  points: { x: number; t: number }[] = [];
  observe(object: Box | undefined, now: number, short: boolean) {
    const last = this.points.at(-1);
    if (!object || (last && (object.x > last.x + 2 || now - last.t > 300))) this.points = [];
    if (!object) return 0;
    this.points.push({ x: object.x, t: now });
    this.points = this.points.filter(p => now - p.t <= (short ? 185 : 350));
    const first = this.points[0]!;
    if (now - first.t < 65 || first.x - object.x < 4) return 0;
    // Least squares over timestamped positions suppresses duplicate render ticks.
    let t = 0, x = 0, tt = 0, tx = 0;
    for (const p of this.points) {
      const dt = p.t - first.t;
      t += dt; x += p.x; tt += dt * dt; tx += dt * p.x;
    }
    const n = this.points.length;
    const speed = (t * x - n * tx) / (n * tt - t * t);
    return speed > 0 && speed < 5 ? speed : 0;
  }
}

/** A leap is an experiment. Only visually confirmed takeoff AND landing yield
 * a usable model. Never supply a default jump time if calibration fails. */
class Trial {
  peak = 0;
  at = 0;
  airborne = false;
  samples = 0;
  constructor(readonly start: number, readonly launch: Launch | null) {}
  observe(time: number, lift: number) {
    const dt = time - this.start;
    if (dt < 0) return;
    if (lift > 3) {
      this.airborne = true;
      this.samples++;
      if (lift > this.peak) { this.peak = lift; this.at = dt; }
    } else if (this.airborne) {
      const arc = Arc.safeParse({ apex: round(this.at), lift: this.peak, flight: round(dt), speed: (this.launch?.pxPerSecond ?? 0) / 1000 });
      if (arc.success && this.samples >= 4 && this.at < dt * 0.8) return arc.data;
    }
  }
}

export function predict(arcs: Arc[], speed: number): Arc | null {
  if (!arcs.length) return null;
  const near = [...arcs].reverse().sort((a, b) => Math.abs(a.speed - speed) - Math.abs(b.speed - speed)).slice(0, 7);
  const flight = median(near.map(a => a.flight));
  return { flight, apex: median(near.map(a => a.apex)), lift: median(near.map(a => a.lift)), speed };
}

export function planLeap(model: Arc, player: Box, obstacle: Box, next: Box | undefined, strategy: Strategy): Launch {
  const { speed, apex, flight } = model;
  // Approximate the measured response by two parabolic segments. Center the
  // entire overlap, including the trailing edge, in the clear portion of flight.
  const fraction = 1 - Math.sqrt(Math.max(0, 1 - obstacle.height / model.lift));
  const rise = apex * fraction;
  const fall = flight - (flight - apex) * fraction;
  const span = (player.width + obstacle.width) / speed;
  const latest = fall - span;
  const gap = obstacle.x - player.x - player.width;
  const nextGap = next ? next.x - obstacle.x : null;
  const bias = strategy.biasMs + (obstacle.width > player.width ? strategy.wideMs : 0);
  let desired = (rise + latest) / 2 + bias;
  if (strategy.landing) {
    // Maximize room to land before the following crossing. Shorten the
    // descent exposure on a single wide object when no close follow-up exists.
    const reserve = Math.max(0, latest - rise) * 0.18;
    desired += nextGap && nextGap / speed < flight + rise ? reserve : -reserve;
  }
  if (strategy.small && obstacle.height < player.height) desired += Math.min(20, (latest - rise) * 0.1);
  return {
    width: obstacle.width, height: obstacle.height, gap, nextGap, pxPerSecond: round(speed * 1000),
    leadMs: round(gap / speed), desiredMs: round(Math.max(rise, Math.min(Math.max(rise, latest), desired))),
    riseMs: round(rise), latestMs: round(latest), flightMs: flight, biasMs: bias, observations: 0
  };
}

export type Decision = { kind: "jump"; launch: Launch | null } | { kind: "wait" | "release" | "lost"; reason: string };

export class LeapLearner {
  readonly learned: Arc[] = [];
  readonly jumps: Launch[] = [];
  readonly cleared: Launch[] = [];
  private motion = new Approach();
  private trial: Trial | null = null;
  private holding = false;
  private misses = 0;
  private lostSince: number | null = null;
  private probes = 0;
  private peakSpeed = 0;
  private lastLift = 0;
  private rising = false;
  lastSpeed = 0;
  lastPlan: Launch | null = null;
  lostFrames = 0;

  constructor(private readonly ground: number, private readonly prior: Arc[]) {}
  get model() { return predict([...this.prior, ...this.learned], this.lastSpeed); }

  dispatched(time: number, launch: Launch | null) {
    if (launch) this.jumps.push(launch);
    else this.probes++;
    this.trial = new Trial(time, launch);
    this.holding = true;
  }

  decide(scene: Scene, time: number, age: number, dispatch: number, interval: number, strategy: Strategy): Decision {
    const { player, objects } = scene;
    const speed = this.motion.observe(objects[0], time, strategy.velocity);
    if (speed) {
      this.lastSpeed = speed;
      this.peakSpeed = Math.max(this.peakSpeed, speed);
    }
    if (this.holding && this.trial && time - this.trial.start > 650) return this.release();
    if (!player) {
      this.lostFrames++;
      this.lostSince ??= time;
      return time - this.lostSince > 750 ? { kind: "lost", reason: "Player silhouette missing for 750 ms" } : { kind: "wait", reason: "Reacquiring player" };
    }
    this.lostSince = null;
    const lift = this.ground - player.y;
    if (lift !== this.lastLift) this.rising = lift > this.lastLift;
    this.lastLift = lift;
    if (this.trial) {
      const arc = this.trial.observe(time, lift);
      if (arc) {
        this.learned.push(arc);
        if (this.trial.launch) this.cleared.push(this.trial.launch);
        this.misses = 0;
        this.trial = null;
      } else if (time - this.trial.start > (this.trial.airborne ? 1500 : 450)) {
        this.trial = null;
        this.misses++;
      }
      if (this.holding && (!this.trial || (this.trial.airborne && !this.rising))) return this.release();
      if (this.misses >= 2) return { kind: "lost", reason: "Two inputs without a verified takeoff and landing" };
      if (this.trial) return { kind: "wait", reason: this.trial.airborne ? "Measuring flight" : "Checking takeoff" };
    }
    if (lift > 2) return { kind: "wait", reason: "Waiting for visible landing" };
    const obs = objects[0];
    const model = this.model;
    if (!model && !obs && this.probes < 3) return { kind: "jump", launch: null };
    if (!model || !obs || !speed || (strategy.visual && this.motion.points.length < 6)) {
      return { kind: "wait", reason: obs ? "Estimating approach" : "Scanning ahead" };
    }
    const launch = planLeap(model, player, obs, objects[1], strategy);
    launch.observations = this.motion.points.length;
    this.lastPlan = launch;
    // Compensate only measured costs. A decision which will miss the window
    // before the next sample should not be deferred another frame.
    const lead = launch.leadMs - age - dispatch - interval * (strategy.latency ? 1 : 0.5);
    return lead <= launch.desiredMs && launch.gap > 0 ? { kind: "jump", launch } : { kind: "wait", reason: "Tracking obstacle" };
  }

  private release(): Decision {
    this.holding = false;
    return { kind: "release", reason: "Release after ascent" };
  }

  diagnose(strategy: Strategy) {
    const current = this.trial?.launch;
    const wide = current && current.width > 40;
    const early = current && this.trial?.airborne && !this.rising;
    const delta = early ? -20 : 20;
    const candidate = { ...strategy };
    if (wide) candidate.wideMs = Math.max(-60, Math.min(60, candidate.wideMs + delta));
    else candidate.biasMs = Math.max(-60, Math.min(60, candidate.biasMs + delta));
    if (!current) candidate.latency = true;
    if (this.jumps.length > 1 && this.peakSpeed > this.jumps[0]!.pxPerSecond / 1000 * 1.12) candidate.velocity = true;
    const fact = !current ? "no active measured crossing" : "lead " + current.leadMs + " ms, " + current.width + "×" + current.height + " px, lift " + this.lastLift + " px";
    const guess = early ? "descent may have clipped the trailing edge" : current ? "takeoff may have been late" : "approach or landing window may have been missed";
    return { candidate, reason: "Game over observed (" + fact + "). Hypothesis — " + guess + "." };
  }
}
