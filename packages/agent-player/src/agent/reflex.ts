import { z } from "zod";
import type { DesktopAction } from "@game-bots/environment-sdk";
import type { Area, Frame } from "./frames.js";
import { gameKey, toWindow, type ReflexSpec } from "./protocol.js";

/**
 * A small local controller that the model sets up and that then runs many times
 * a second without any API call. The model points at examples in its screenshot;
 * the controller tracks those colours in later frames.
 */
const colour = z.tuple([z.number(), z.number(), z.number()]);
export const ReflexPlan = z.object({
  description: z.string().max(200),
  type: z.enum(["steer", "tap"]),
  region: z.object({ x1: z.number(), y1: z.number(), x2: z.number(), y2: z.number() }),
  player: z.object({ x: z.number(), y: z.number() }),
  playerColour: colour.nullable(),
  targets: z.array(z.object({ colour, role: z.enum(["seek", "avoid"]), name: z.string().max(40) })).max(6),
  control: z.enum(["pointer", "keys", "key", "click"]),
  keys: z.object({ left: z.string(), right: z.string(), tap: z.string() })
});
export type ReflexPlan = z.infer<typeof ReflexPlan>;
type Colour = z.infer<typeof colour>;

const tolerance = 46;
function matches(data: Buffer, i: number, c: Colour) {
  return Math.abs(data[i]! - c[0]) + Math.abs(data[i + 1]! - c[1]) + Math.abs(data[i + 2]! - c[2]) <= tolerance;
}

/** How much of the watched region (0-1000 coordinates) a colour would match. */
function coverage(frame: Frame, c: Colour, region: ReflexPlan["region"]) {
  const x1 = Math.max(0, Math.floor(region.x1 / 1000 * frame.width)), x2 = Math.min(frame.width, Math.ceil(region.x2 / 1000 * frame.width));
  const y1 = Math.max(0, Math.floor(region.y1 / 1000 * frame.height)), y2 = Math.min(frame.height, Math.ceil(region.y2 / 1000 * frame.height));
  let hit = 0, all = 0;
  for (let y = y1; y < y2; y += 2) for (let x = x1; x < x2; x += 2) { all++; if (matches(frame.data, (y * frame.width + x) * 4, c)) hit++; }
  return all ? hit / all : 0;
}

/**
 * The most distinctive common colour near a point, or null if the spot is plain
 * background. With a region, a colour that fills much of it is background too:
 * tracking it would report the floor as an object, which happens when the thing
 * pointed at has already moved away.
 */
export function sampleColour(frame: Frame, x: number, y: number, region?: ReflexPlan["region"]): Colour | null {
  const background = new Map<number, number>();
  const bucket = (i: number) => (frame.data[i]! >> 4) << 8 | (frame.data[i + 1]! >> 4) << 4 | frame.data[i + 2]! >> 4;
  for (let i = 0; i < frame.data.length; i += 4 * 7) background.set(bucket(i), (background.get(bucket(i)) ?? 0) + 1);
  const total = Math.ceil(frame.data.length / 28);
  const radius = Math.max(3, Math.round(frame.width * 0.012));
  const cx = Math.round(x / 1000 * (frame.width - 1)), cy = Math.round(y / 1000 * (frame.height - 1));
  const groups = new Map<number, { n: number; sum: Colour; score: number }>();
  for (let py = Math.max(0, cy - radius); py <= Math.min(frame.height - 1, cy + radius); py++)
    for (let px = Math.max(0, cx - radius); px <= Math.min(frame.width - 1, cx + radius); px++) {
      const i = (py * frame.width + px) * 4, key = bucket(i);
      // Colours covering much of the screen are scenery, not an object.
      if ((background.get(key) ?? 0) / total > 0.12) continue;
      const r = frame.data[i]!, g = frame.data[i + 1]!, b = frame.data[i + 2]!;
      const group = groups.get(key) ?? { n: 0, sum: [0, 0, 0] as Colour, score: 0 };
      group.n++; group.sum[0] += r; group.sum[1] += g; group.sum[2] += b;
      group.score += 30 + Math.max(r, g, b) - Math.min(r, g, b);
      groups.set(key, group);
    }
  for (const group of [...groups.values()].sort((a, b) => b.score - a.score)) {
    if (group.n < 3) continue;
    const found = group.sum.map(v => Math.round(v / group.n)) as Colour;
    if (!region || coverage(frame, found, region) <= 0.1) return found;
  }
  return null;
}

/** Build a plan from the model's description, using the frame the model saw. */
export function buildReflex(spec: ReflexSpec, frame: Frame): { plan: ReflexPlan | null; problem: string } {
  if (spec.mode !== "steer" && spec.mode !== "tap") return { plan: null, problem: "" };
  const targets: ReflexPlan["targets"] = [];
  const unusable: string[] = [];
  const r = spec.region;
  const region = { x1: Math.min(r.x1, r.x2), y1: Math.min(r.y1, r.y2), x2: Math.max(r.x1, r.x2), y2: Math.max(r.y1, r.y2) };
  for (const t of spec.targets) {
    const sampled = sampleColour(frame, t.x, t.y, region);
    if (sampled) targets.push({ colour: sampled, role: t.role, name: t.name });
    else unusable.push(t.name || `${Math.round(t.x)},${Math.round(t.y)}`);
  }
  const problem = unusable.length ? `No distinctive colour at the sample for ${unusable.join(", ")}.` : "";
  if (!targets.length) return { plan: null, problem: problem || "A reflex needs at least one target sample." };
  const playerColour = sampleColour(frame, spec.player.x, spec.player.y, region);
  const keys = { left: gameKey(spec.left_key) ?? "ArrowLeft", right: gameKey(spec.right_key) ?? "ArrowRight", tap: gameKey(spec.key) ?? "Space" };
  const control = spec.mode === "steer" ? (spec.control === "keys" ? "keys" : "pointer") : (spec.control === "click" ? "click" : "key");
  if (control === "keys" && !playerColour) return { plan: null, problem: "Key steering needs a distinctive colour on the player." };
  return {
    plan: {
      description: spec.description, type: spec.mode, targets, playerColour, control, keys, region,
      player: { x: spec.player.x, y: spec.player.y }
    },
    problem
  };
}

export class Reflex {
  private x: number;
  private lastTap = 0;
  private wasPresent = false;
  steps = 0;
  moves = 0;
  taps = 0;
  private seen: number[];
  /** Names of watched colours that currently fill the scene, and so say nothing about where anything is. */
  blind: string[] = [];
  /** True when every watched colour is like that: the rule then has nothing to act on. */
  get useless() { return this.blind.length === this.plan.targets.length; }
  constructor(readonly plan: ReflexPlan) {
    this.x = plan.player.x;
    this.seen = plan.targets.map(() => 0);
  }

  telemetry(): string {
    const found = this.plan.targets.map((t, i) => `${t.name || t.role}: seen in ${this.seen[i]}/${this.steps} frames`).join("; ");
    return `Reflex "${this.plan.description}" ran ${this.steps} frames, ${this.moves} movements, ${this.taps} taps. ${found}` +
      (this.blind.length ? `. These colours now match the background, so they were ignored: ${this.blind.join(", ")}` : "");
  }

  /** `view` is the game area of the latest frame. Returns bounded input in window coordinates. */
  step(view: Frame, area: Area, now = Date.now()): DesktopAction[] {
    this.steps++;
    const { region, player } = this.plan;
    const left = Math.floor(region.x1 / 1000 * view.width), right = Math.ceil(region.x2 / 1000 * view.width);
    const top = Math.floor(region.y1 / 1000 * view.height), bottom = Math.ceil(region.y2 / 1000 * view.height);
    const found: { x: number; y: number; target: number }[] = [];
    let samples = 0;
    for (let y = Math.max(0, top); y < Math.min(view.height, bottom); y += 2)
      for (let x = Math.max(0, left); x < Math.min(view.width, right); x += 2) {
        samples++;
        const i = (y * view.width + x) * 4;
        const target = this.plan.targets.findIndex(t => matches(view.data, i, t.colour));
        if (target >= 0) found.push({ x: x / view.width * 1000, y: y / view.height * 1000, target });
      }
    // A colour sampled from one stage can be the floor of the next. An object never fills
    // an eighth of the area it moves in, so such a match is scenery, not a thing to react to.
    const floods = this.plan.targets.map((_, i) => found.filter(f => f.target === i).length > samples * 0.12);
    this.blind = this.plan.targets.flatMap((t, i) => floods[i] ? [t.name || t.role] : []);
    for (let i = found.length - 1; i >= 0; i--) if (floods[found[i]!.target]) found.splice(i, 1);
    this.plan.targets.forEach((_, i) => { if (found.some(f => f.target === i)) this.seen[i]!++; });

    if (this.plan.type === "tap") {
      const present = found.length >= Math.max(3, samples * 0.004);
      // Act when the object appears, not on every frame that it stays there.
      const trigger = present && !this.wasPresent && now - this.lastTap > 180;
      this.wasPresent = present;
      if (!trigger) return [];
      this.lastTap = now; this.taps++;
      return this.plan.control === "click"
        ? [{ kind: "click", point: toWindow(area, player.x, player.y), button: "left", durationMs: 30 }]
        : [{ kind: "hold", keys: [this.plan.keys.tap], buttons: [], durationMs: 40 }];
    }

    let playerX = this.x;
    if (this.plan.control === "keys" && this.plan.playerColour) {
      let sum = 0, n = 0;
      for (let y = Math.max(0, Math.floor((player.y - 60) / 1000 * view.height)); y < Math.min(view.height, (player.y + 60) / 1000 * view.height); y += 2)
        for (let x = 0; x < view.width; x += 2)
          if (matches(view.data, (y * view.width + x) * 4, this.plan.playerColour)) { sum += x / view.width * 1000; n++; }
      if (!n) return [];
      playerX = sum / n;
    }
    const half = 65, columns = 24;
    const avoiding = found.filter(f => this.plan.targets[f.target]!.role === "avoid");
    const score = (x: number) => {
      let value = -Math.abs(x - playerX) / 1000;
      for (const f of found) {
        if (Math.abs(f.x - x) > half || f.y > player.y + 30) continue;
        // Ignore the player's own pixels and anything already passed.
        if (Math.abs(f.x - playerX) < half && Math.abs(f.y - player.y) < 40 && this.plan.targets[f.target]!.role === "seek") continue;
        const near = 1 / (1 + Math.max(0, player.y - f.y) / 120);
        value += (this.plan.targets[f.target]!.role === "avoid" ? -3 : 1) * near * 0.08;
      }
      // Do not cross a hazard that is level with the player to reach a better column.
      const blocked = avoiding.some(f => Math.abs(f.y - player.y) < 90 && f.x > Math.min(x, playerX) + 10 && f.x < Math.max(x, playerX) - 10);
      return value - (blocked ? 1 : 0);
    };
    let best = playerX, bestScore = score(playerX);
    for (let c = 0; c <= columns; c++) {
      const x = region.x1 + (region.x2 - region.x1) * c / columns, value = score(x);
      if (value > bestScore + 0.02) { best = x; bestScore = value; }
    }
    if (Math.abs(best - playerX) < 15) return [];
    this.moves++;
    if (this.plan.control === "keys") {
      const key = best < playerX ? this.plan.keys.left : this.plan.keys.right;
      return [{ kind: "hold", keys: [key], buttons: [], durationMs: Math.round(Math.min(220, Math.max(40, Math.abs(best - playerX)))) }];
    }
    this.x = best;
    return [{ kind: "move", point: toWindow(area, best, player.y) }];
  }
}
