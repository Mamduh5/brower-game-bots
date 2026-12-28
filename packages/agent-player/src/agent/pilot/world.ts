import { kindOf, type Kind, type PilotProfile, type Role } from "./profile.js";
import { alike, type Blob } from "./vision.js";

/** Things followed from frame to frame, what each one means, and which way to go. */
export interface Track {
  id: number; blob: Blob;
  /** Movement on screen, pixels a second. */
  vx: number; vy: number;
  seen: number; lost: number;
  kind: Kind | undefined;
  /** Closest it has come to the player, in pixels between their edges. */
  gap: number;
  /** Where it has stayed on screen, and for how long while the player was moving. */
  at: { x: number; y: number }; fixed: number;
  /** How long it has been coming at the player under its own power. */
  closing: number;
}
export interface Player {
  x: number; y: number; radius: number;
  /** False while nothing that looks like the character is where it should be. */
  seen: boolean;
}
export interface Threat { role: "food" | "threat" | "obstacle"; track: Track; weight: number }
export interface Steering {
  /** A unit direction, or 0,0 to stay. */
  dx: number; dy: number;
  target: Track | undefined;
  nearestThreat: Track | undefined;
  danger: number;
  /** Why this way: after something, away from something, looking around, or staying. */
  intent: "toward" | "away" | "explore" | "hold";
}

const radiusOf = (blob: Blob) => Math.sqrt(blob.area / Math.PI);
const median = (values: number[]) => values.length ? values.sort((a, b) => a - b)[values.length >> 1]! : 0;

export class World {
  tracks: Track[] = [];
  player: Player = { x: 0, y: 0, radius: 8, seen: false };
  private self: { x: number; y: number } | undefined;
  private unseen = 0;
  /** The player's own speed, estimated from how the scenery slides past. */
  speed = 0;
  /** How far the things around moved on screen in this step, when enough of them can be followed. */
  flow: { x: number; y: number } | undefined;
  private ux = 0;
  private uy = 0;
  private sequence = 0;
  private heading = { x: 1, y: 0 };
  private target: number | undefined;
  private wander = 0;
  /** The colours of the controlled character. */
  private look: Float32Array | undefined;
  private strange = 0;
  /** Food that vanished while touching the player. */
  readonly eaten: Kind[] = [];
  eatenUnknown = 0;

  constructor(private readonly profile: PilotProfile) {}

  update(blobs: readonly Blob[], width: number, height: number, seconds: number, moving = true) {
    const centre = { x: this.profile.player.x * width, y: this.profile.player.y * height };
    // The controlled character, possibly in several pieces, is what sits at its expected place.
    // Something else that comes this close is prey or danger, so it must look like the character.
    // A camera that stops at the edge of the map, or does not follow at all, lets the character
    // leave that place; then it is followed from where it was last.
    const small = (b: Blob) => b.area < width * height * 0.04;
    const around = (where: { x: number; y: number }, within: number) =>
      blobs.filter(b => small(b) && Math.hypot(b.x - where.x, b.y - where.y) < within);
    const looks = (b: Blob) => !!this.look && alike(this.look, b.colours) > 0.4;
    let near = around(centre, Math.max(width * 0.022, this.player.radius * 1.2));
    if (this.look && !near.some(looks) && this.self) {
      const followed = around(this.self, Math.max(width * 0.05, this.player.radius * 3)).filter(looks);
      if (followed.length) near = followed;
    }
    const main = [...near].sort((a, b) => Number(looks(b)) - Number(looks(a)) || b.area - a.area)[0];
    if (main && !this.look && main.area > 20) this.look = Float32Array.from(main.colours);
    const own = near.filter(b => this.look ? looks(b) : b === main);
    const area = own.reduce((sum, b) => sum + b.area, 0);
    const radius = area ? this.player.radius * 0.85 + Math.max(5, Math.min(width * 0.09, Math.sqrt(area / Math.PI))) * 0.15 : this.player.radius;
    if (own.length && main) {
      // Pieces of one character: their common middle.
      this.self = { x: own.reduce((sum, b) => sum + b.x * b.area, 0) / area, y: own.reduce((sum, b) => sum + b.y * b.area, 0) / area };
      this.unseen = 0;
    } else this.unseen += seconds;
    // Briefly hidden behind something is not lost; lost for longer, it is assumed back in its usual place.
    if (this.unseen > 1.5) this.self = undefined;
    const where = this.self ?? centre;
    this.player = { x: where.x, y: where.y, radius, seen: own.length > 0 };
    // Keep up with the character turning, growing or changing colour.
    if (main && this.look && alike(this.look, main.colours) > 0.4) this.look = this.look.map((v, k) => v * 0.9 + main.colours[k]! * 0.1);
    else if (main && this.look && main.area > 20 && ++this.strange > 30) this.look = Float32Array.from(main.colours);
    if (main && this.look && alike(this.look, main.colours) > 0.4) this.strange = 0;

    const free = new Set(blobs.filter(b => !own.includes(b)));
    const dt = Math.max(0.01, Math.min(0.5, seconds));
    for (const track of this.tracks.sort((a, b) => b.seen - a.seen)) {
      const px = track.blob.x + track.vx * dt, py = track.blob.y + track.vy * dt;
      const reach = 16 + Math.hypot(track.vx, track.vy) * dt * 0.5 + this.speed * dt;
      let best: Blob | undefined, cost = reach;
      for (const blob of free) {
        const distance = Math.hypot(blob.x - px, blob.y - py);
        if (distance >= cost) continue;
        const ratio = blob.area / track.blob.area;
        if (ratio < 0.4 || ratio > 2.5 || alike(blob.colours, track.blob.colours) < 0.3) continue;
        best = blob; cost = distance;
      }
      if (best) {
        free.delete(best);
        const vx = (best.x - track.blob.x) / (dt * (track.lost + 1)), vy = (best.y - track.blob.y) / (dt * (track.lost + 1));
        const blend = track.seen > 1 ? 0.4 : 1;
        track.vx += (vx - track.vx) * blend; track.vy += (vy - track.vy) * blend;
        track.blob = best; track.seen++; track.lost = 0;
        if (Math.hypot(best.x - track.at.x, best.y - track.at.y) > 4) { track.at = { x: best.x, y: best.y }; track.fixed = 0; }
        else if (moving) track.fixed += dt;
        track.kind = kindOf(this.profile, best, width) ?? track.kind;
      } else {
        track.lost++;
        track.blob = { ...track.blob, x: px, y: py };
      }
    }
    // Gone right beside the player: taken in, if it was something to take.
    for (const track of this.tracks) {
      if (track.lost === 2 && track.seen >= 4 && track.gap < 3 && this.roleOf(track, width) === "food") {
        if (track.kind) { track.kind.eaten++; this.eaten.push(track.kind); } else this.eatenUnknown++;
      }
    }
    this.tracks = this.tracks.filter(t => t.lost < 4);
    for (const blob of free) this.tracks.push({ id: ++this.sequence, blob, vx: 0, vy: 0, seen: 1, lost: 0, kind: kindOf(this.profile, blob, width), gap: Infinity, at: { x: blob.x, y: blob.y }, fixed: 0, closing: 0 });
    for (const track of this.tracks) if (!track.lost) track.gap = Math.min(track.gap, this.gapTo(track));

    // Most things in the world are still, so their common movement is ours reversed.
    // Panels near the edges do not move with the world and are left out.
    const steady = this.tracks.filter(t => !t.lost && t.seen > 2 && t.fixed < 0.5
      && t.blob.x > width * 0.18 && t.blob.x < width * 0.82 && t.blob.y > height * 0.15 && t.blob.y < height * 0.85);
    this.flow = steady.length >= 3 ? { x: median(steady.map(t => t.vx)) * dt, y: median(steady.map(t => t.vy)) * dt } : undefined;
    if (steady.length >= 3) {
      this.ux += (-median(steady.map(t => t.vx)) - this.ux) * 0.4;
      this.uy += (-median(steady.map(t => t.vy)) - this.uy) * 0.4;
      const now = Math.hypot(this.ux, this.uy);
      if (now > width * 0.02) this.speed += (now - this.speed) * (now > this.speed ? 0.2 : 0.02);
    }

    // What moves by itself toward the character is what hunts it, whatever it looks like.
    const fast = (this.speed || width * 0.18) * 0.2;
    for (const track of this.tracks) {
      if (track.lost || track.seen < 3) continue;
      const vx = track.vx + this.ux, vy = track.vy + this.uy;
      const toX = this.player.x - track.blob.x, toY = this.player.y - track.blob.y, distance = Math.hypot(toX, toY);
      const towards = distance ? (vx * toX + vy * toY) / distance : 0;
      track.closing = towards > fast && distance < width * 0.35 ? Math.min(2, track.closing + dt) : Math.max(0, track.closing - dt / 2);
    }
  }

  private gapTo(track: Track) {
    const { x, y, radius } = this.player, b = track.blob;
    // A long or large shape is as near as its nearest edge; a round one as its centre less its radius.
    if (b.elongation > 4 || b.area > 1500) return Math.hypot(Math.max(b.x1 - x, 0, x - b.x2), Math.max(b.y1 - y, 0, y - b.y2)) - radius;
    return Math.hypot(b.x - x, b.y - y) - radiusOf(b) - radius;
  }

  /** What a tracked thing means to the player right now. */
  roleOf(track: Track, width: number): Role {
    const b = track.blob, player = this.player.radius;
    const size = radiusOf(b);
    const kind = track.kind;
    // Fixed to the screen while the world slides past: part of the overlay.
    if (track.fixed > 1.2) return "ignore";
    if (kind && kind.role !== "by_size") return kind.role;
    if (kind) return size < player * 0.85 ? "food" : "threat";
    // Long walls and very large shapes are in the way whatever they are.
    if (b.elongation > 6 && Math.max(b.x2 - b.x1, b.y2 - b.y1) > width * 0.15) return "obstacle";
    if (size > player * 5) return "obstacle";
    if (track.closing > 0.4 && size >= player * 0.35) return "threat";
    if (size < player * 0.8) {
      if (this.profile.small !== "seek") return this.profile.small === "avoid" ? "threat" : "ignore";
      // Tiny dull specks are decoration; bright or colourful ones may be worth taking.
      return Math.max(b.r, b.g, b.b) > 190 && b.elongation < 3 ? "food" : "ignore";
    }
    // About the player's own size: neither worth chasing nor a proven danger.
    return this.profile.large === "avoid" && size > player * 1.05 && b.elongation < 4 ? "threat" : "ignore";
  }

  decide(width: number, height: number, now = Date.now()): Steering {
    const speed = this.speed || width * 0.18;
    const { caution, greed, explore } = this.profile;
    const live: Threat[] = [];
    for (const track of this.tracks) {
      if (track.lost > 1) continue;
      const role = this.roleOf(track, width);
      if (role === "ignore" || role === "by_size") continue;
      // World movement is screen movement plus our own.
      live.push({ role: role === "food" ? "food" : role === "obstacle" ? "obstacle" : "threat", track, weight: track.seen > 1 ? 1 : 0.5 });
    }
    const times = [0.1, 0.25, 0.45, 0.7, 1];
    const predict = (item: Threat, ux: number, uy: number, t: number) => {
      const b = item.track.blob;
      // Threats are led by their movement; so is prey that clearly swims.
      const vx = item.track.vx + this.ux, vy = item.track.vy + this.uy;
      const moving = item.track.seen > 2 && (item.role === "threat" || item.role === "food" && Math.hypot(vx, vy) > speed * 0.25);
      const wx = moving ? vx : 0, wy = moving ? vy : 0;
      const shiftX = (wx - ux) * t, shiftY = (wy - uy) * t;
      const { x, y, radius } = this.player;
      if (item.role === "obstacle") return Math.hypot(Math.max(b.x1 + shiftX - x, 0, x - b.x2 - shiftX), Math.max(b.y1 + shiftY - y, 0, y - b.y2 - shiftY)) - radius;
      return Math.hypot(b.x + shiftX - x, b.y + shiftY - y) - radiusOf(b) - radius;
    };
    // Now and then, somewhere new.
    if (now - this.wander > 2500) {
      this.wander = now;
      const fixed: Record<string, [number, number]> = { up: [0, -1], down: [0, 1], left: [-1, 0], right: [1, 0], stay: [0, 0] };
      const turn = Math.atan2(this.heading.y, this.heading.x) + (Math.random() - 0.5) * 2;
      const way = fixed[explore] ?? [Math.cos(turn), Math.sin(turn)];
      this.heading = { x: way[0], y: way[1] };
    }

    let best: Steering = { dx: 0, dy: 0, target: undefined, nearestThreat: undefined, danger: 0, intent: "hold" }, bestScore = -Infinity;
    for (let k = -1; k < 16; k++) {
      const dx = k < 0 ? 0 : Math.cos(k * Math.PI / 8), dy = k < 0 ? 0 : Math.sin(k * Math.PI / 8);
      const ux = dx * speed, uy = dy * speed;
      let danger = 0, reward = 0, target: Track | undefined, nearest: Track | undefined, nearestGap = Infinity;
      for (const item of live) {
        const now0 = predict(item, ux, uy, 0);
        if (item.role === "food") {
          let closest = now0;
          for (const t of times) closest = Math.min(closest, predict(item, ux, uy, t));
          // A speck is worth less than a morsel: it is often only decoration.
          const bulk = Math.max(0.45, Math.min(1, radiusOf(item.track.blob) / (this.player.radius * 0.5)));
          const value = item.weight * bulk * (item.track.kind ? 1.2 : 0.7) * (item.track.id === this.target ? 1.3 : 1);
          const gain = value * Math.max(-1, Math.min(1, (now0 - Math.max(0, closest)) / speed)) / (1 + Math.max(0, now0) / (width * 0.15))
            + (closest <= 1 ? value * 0.4 : 0);
          if (gain > reward) { reward = gain; target = item.track; }
          continue;
        }
        if (now0 > width * 0.35) continue;
        const safe = width * (item.role === "obstacle" ? 0.025 : 0.02 + 0.006 * caution);
        let worst = 0;
        for (const t of times) worst = Math.max(worst, Math.exp(-Math.max(0, predict(item, ux, uy, t)) / safe) * (1.25 - t));
        // Unfamiliar things that sit still are more often scenery than hunters.
        const still = !item.track.kind && item.track.seen > 4 && Math.hypot(item.track.vx + this.ux, item.track.vy + this.uy) < speed * 0.25;
        danger += worst * item.weight * (item.role === "obstacle" ? 0.6 : still ? 0.45 : 1);
        if (item.role === "threat" && now0 < nearestGap) { nearestGap = now0; nearest = item.track; }
      }
      const score = reward * (0.3 + greed / 10) - danger * (0.3 + caution / 7)
        + (reward < 0.05 ? (explore === "stay" ? (k < 0 ? 0.1 : 0) : 0.08 * (dx * this.heading.x + dy * this.heading.y)) : 0)
        + 0.03 * (dx * this.heading.x + dy * this.heading.y);
      if (score > bestScore) { bestScore = score; best = { dx, dy, target, nearestThreat: nearest, danger, intent: "explore" }; }
    }
    best.intent = !best.dx && !best.dy ? "hold" : best.target && best.danger < 0.6 ? "toward" : best.nearestThreat && best.danger > 0.05 ? "away" : best.target ? "toward" : "explore";
    this.target = best.target?.id;
    if (best.target && (best.dx || best.dy)) this.heading = { x: best.dx, y: best.dy };
    return best;
  }

  /** The thing that was closest when the attempt ended, the likeliest cause. */
  nearestToPlayer(width: number): { track: Track; gap: number } | undefined {
    return this.tracks.filter(t => t.seen > 2 && this.roleOf(t, width) !== "ignore")
      .map(track => ({ track, gap: this.gapTo(track) })).sort((a, b) => a.gap - b.gap)[0];
  }
}
