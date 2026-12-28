import type { Frame } from "../frames.js";

/**
 * Whether pressing something actually moves anything. A dispatched key proves
 * only that it was sent: the game may not have focus, the control may be wrong,
 * or the character may not answer to it at all.
 */
const cells = 160, reach = 10;

interface Plain { data: Float32Array; width: number; height: number; step: number }

/** A coarse grey copy, enough to see which way the scenery went. */
export function coarse(frame: Frame): Plain {
  const step = Math.max(1, Math.round(frame.width / cells));
  const width = Math.floor(frame.width / step), height = Math.floor(frame.height / step);
  const data = new Float32Array(width * height);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const i = (y * step * frame.width + x * step) * 4;
    data[y * width + x] = (frame.data[i]! + 2 * frame.data[i + 1]! + frame.data[i + 2]!) / 4;
  }
  return { data, width, height, step };
}

/**
 * How far the scenery slid between two pictures, in frame pixels. `along` is
 * the direction that matters; undefined when the background is too plain in
 * that direction to tell movement from stillness.
 */
export function slide(before: Plain, after: Plain, along: { x: number; y: number }): { x: number; y: number } | undefined {
  const { width, height } = after;
  if (before.width !== width || before.height !== height) return undefined;
  // Panels sit at the edges and the character in the middle; neither says how the world moved.
  const x1 = Math.floor(width * 0.14), x2 = Math.ceil(width * 0.86), y1 = Math.floor(height * 0.16), y2 = Math.ceil(height * 0.84);
  const centre = { x: width / 2, y: height / 2 }, own = width * 0.07;
  const cost = (dx: number, dy: number) => {
    let sum = 0, n = 0;
    for (let y = y1; y < y2; y += 2) for (let x = x1; x < x2; x += 2) {
      if (Math.abs(x - centre.x) < own && Math.abs(y - centre.y) < own) continue;
      const px = x + dx, py = y + dy;
      if (px < 0 || py < 0 || px >= width || py >= height) continue;
      // Capped, so that a few things moving by themselves do not outvote the background.
      sum += Math.min(24, Math.abs(after.data[py * width + px]! - before.data[y * width + x]!)); n++;
    }
    return n ? sum / n : Infinity;
  };
  let best = { x: 0, y: 0 }, lowest = cost(0, 0);
  for (let dy = -reach; dy <= reach; dy++) for (let dx = -reach; dx <= reach; dx++) {
    if (!dx && !dy) continue;
    const value = cost(dx, dy) + 0.004 * Math.hypot(dx, dy);
    if (value < lowest) { lowest = value; best = { x: dx, y: dy }; }
  }
  // Shifted further along the direction of interest, the fit must get clearly worse.
  const length = Math.hypot(along.x, along.y) || 1, ux = Math.round(along.x / length * 4), uy = Math.round(along.y / length * 4);
  const either = Math.min(cost(best.x + ux, best.y + uy), cost(best.x - ux, best.y - uy));
  if (either - cost(best.x, best.y) < 0.35) return undefined;
  return { x: best.x * after.step, y: best.y * after.step };
}

export type Answer = "unknown" | "confirmed" | "none";

/**
 * Compares the direction asked for with what was seen to happen, over a few
 * seconds. "none" needs steering in two clearly different directions with
 * nothing moving: one alone can be a wall or the edge of the map.
 */
export class Response {
  state: Answer = "unknown";
  /** Has the character ever visibly answered in this attempt. */
  ever = false;
  private quiet = 0;
  private readonly tried: number[] = [];
  private since: { at: number; picture: Plain; player: { x: number; y: number }; angle: number; flow: { x: number; y: number; steps: number } } | undefined;

  reset() { this.state = "unknown"; this.quiet = 0; this.tried.length = 0; this.since = undefined; }

  /**
   * `commanded` is the unit direction being held, `player` where the character
   * is seen, and `flow` how the things around it moved since the last picture.
   */
  update(frame: Frame, commanded: { x: number; y: number }, player: { x: number; y: number; seen: boolean }, now: number, flow?: { x: number; y: number }) {
    if (!commanded.x && !commanded.y) { this.since = undefined; return; }
    const angle = Math.atan2(commanded.y, commanded.x);
    const since = this.since;
    // Only a course held steadily can be judged.
    if (!since || Math.abs(Math.atan2(Math.sin(angle - since.angle), Math.cos(angle - since.angle))) > 0.6) {
      this.since = { at: now, picture: coarse(frame), player: { x: player.x, y: player.y }, angle, flow: { x: 0, y: 0, steps: 0 } };
      return;
    }
    if (flow) { since.flow.x += flow.x; since.flow.y += flow.y; since.flow.steps++; }
    const seconds = (now - since.at) / 1000;
    if (seconds < 0.25) return;
    const picture = coarse(frame);
    const world = slide(since.picture, picture, commanded);
    const self = player.seen ? { x: player.x - since.player.x, y: player.y - since.player.y } : { x: 0, y: 0 };
    this.since = { at: now, picture, player: { x: player.x, y: player.y }, angle, flow: { x: 0, y: 0, steps: 0 } };
    // Our own movement is the character's on screen less the world's. The background and the
    // things in it are two witnesses: light effects and panels stay put while the world moves.
    const followed = since.flow.steps ? { x: since.flow.x, y: since.flow.y } : undefined;
    const judged = [world, followed].map(seen => {
      const moved = { x: self.x - (seen?.x ?? 0), y: self.y - (seen?.y ?? 0) };
      const distance = Math.hypot(moved.x, moved.y);
      return { speed: distance / seconds, towards: distance ? (moved.x * commanded.x + moved.y * commanded.y) / distance : 0 };
    });
    if (judged.some(j => j.speed > frame.width * 0.03 && j.towards > 0.5)) {
      this.state = "confirmed"; this.ever = true; this.quiet = 0; this.tried.length = 0;
    } else if (world && followed && judged.every(j => j.speed < frame.width * 0.012)) {
      this.quiet += seconds;
      this.tried.push(angle);
      const spread = this.tried.some(a => Math.cos(a - this.tried[0]!) < 0.5);
      if (this.quiet > 1.5 && spread) this.state = "none";
    }
  }
}
