import type { DesktopAction, DesktopGrab, DesktopSession } from "@game-bots/environment-sdk";
import type { Area, Frame } from "../frames.js";
import { toWindow } from "../protocol.js";
import { learnKind, type PilotProfile } from "./profile.js";
import { Overlay, segment } from "./vision.js";
import { World, type Steering } from "./world.js";

/**
 * The fast local loop for live play: watch, work out what is where and moving
 * how, choose a direction, steer. It makes no model calls and waits for none;
 * the model only changes the profile it plays by.
 */
export interface PilotOptions {
  session: DesktopSession;
  area: Area;
  profile: PilotProfile;
  perform(action: DesktopAction, geometry: string): Promise<void>;
  /** Width the game is looked at in. Small things need more. */
  width?: number;
}
export interface PilotReport {
  frames: number; seconds: number; fps: number;
  /** Milliseconds, typical and 95th percentile. */
  capture: [number, number]; think: [number, number]; input: [number, number];
  /** From asking for a frame to the input it led to. */
  reaction: [number, number];
  /** Share of the time a movement key or pointer course was held. */
  moving: number;
  /** Things that vanished while touching the player. */
  eaten: number;
  foodSeen: number; threatsSeen: number;
}

const percentiles = (values: number[]): [number, number] => {
  if (!values.length) return [0, 0];
  const sorted = [...values].sort((a, b) => a - b);
  return [Math.round(sorted[sorted.length >> 1]!), Math.round(sorted[Math.floor(sorted.length * 0.95)]!)];
};
const brightness = (frame: Frame) => {
  let sum = 0, n = 0;
  for (let i = 0; i < frame.data.length; i += 4 * 97) { sum += frame.data[i]! + 2 * frame.data[i + 1]! + frame.data[i + 2]!; n++; }
  return sum / n / 4;
};

export class Pilot {
  readonly world: World;
  private readonly overlay = new Overlay();
  private readonly held = new Set<string>();
  private pressedAt = 0;
  private pointer = { x: -1, y: -1 };
  private last = 0;
  private baseline = 0;
  private dim = 0;
  private readonly used = new Map<string, number>();
  private readonly times = { capture: [] as number[], think: [] as number[], input: [] as number[], reaction: [] as number[] };
  private frames = 0;
  private movingMs = 0;
  private activeMs = 0;
  private food = new Set<number>();
  private threats = new Set<number>();
  /** The nearest thing in the last moments, for working out what ended an attempt. */
  private readonly recent: { at: number; near: ReturnType<World["nearestToPlayer"]>; width: number }[] = [];
  private eatenBefore = 0;
  latest: { frame: Frame; geometry: string; at: number } | undefined;
  /** A picture from about a second before the latest, for showing how an attempt ended. */
  earlier: Frame | undefined;
  private marked: { frame: Frame; at: number } | undefined;
  decision: Steering | undefined;

  constructor(private readonly options: PilotOptions) {
    this.world = new World(options.profile);
  }

  /**
   * One cycle. False when the screen has dimmed or gone, which in most games
   * means the attempt is over or a menu has opened.
   */
  async step(signal: AbortSignal): Promise<boolean> {
    signal.throwIfAborted();
    const { session, profile } = this.options;
    const asked = performance.now();
    const grab: DesktopGrab = await session.grab!(this.options.area, this.options.width ?? 640);
    const got = performance.now();
    signal.throwIfAborted();
    const frame: Frame = { width: grab.width, height: grab.height, data: grab.data };
    this.latest = { frame, geometry: grab.geometry, at: Date.now() };
    const now = got, seconds = this.last ? (now - this.last) / 1000 : 0.05;
    this.last = now;

    const light = brightness(frame);
    if (this.baseline && light < this.baseline * 0.72) {
      if (++this.dim >= 2) { await this.release(); return false; }
      return true;
    }
    this.dim = 0;
    this.baseline = this.baseline ? this.baseline * 0.95 + light * 0.05 : light;
    if (!this.marked) this.marked = { frame, at: Date.now() };
    else if (Date.now() - this.marked.at > 900) { this.earlier = this.marked.frame; this.marked = { frame, at: Date.now() }; }

    const moving = this.held.size > 0 || profile.control === "pointer" && !!(this.decision?.dx || this.decision?.dy);
    this.overlay.update(frame, moving);
    const { x, y } = profile.player;
    const { blobs } = segment(frame, this.overlay, profile.ignore, { x: x * frame.width, y: y * frame.height, radius: frame.width * 0.08 });
    this.world.update(blobs, frame.width, frame.height, seconds, moving);
    const decision = this.world.decide(frame.width, frame.height);
    this.decision = decision;
    const thought = performance.now();

    await this.steer(decision, frame, grab.geometry, signal);
    const sent = performance.now();

    this.frames++;
    this.activeMs += seconds * 1000;
    if (decision.dx || decision.dy) this.movingMs += seconds * 1000;
    for (const list of Object.values(this.times)) if (list.length > 600) list.splice(0, 300);
    this.times.capture.push(got - asked); this.times.think.push(thought - got);
    this.times.input.push(sent - thought); this.times.reaction.push(sent - asked);
    for (const track of this.world.tracks) {
      if (track.seen !== 3) continue;
      const role = this.world.roleOf(track, frame.width);
      if (role === "food") this.food.add(track.id); else if (role === "threat") this.threats.add(track.id);
    }
    this.recent.push({ at: Date.now(), near: this.world.nearestToPlayer(frame.width), width: frame.width });
    while (this.recent.length && Date.now() - this.recent[0]!.at > 1500) this.recent.shift();
    return true;
  }

  private async steer(decision: Steering, frame: Frame, geometry: string, signal: AbortSignal) {
    const { profile, area, perform } = this.options;
    const player = { x: profile.player.x * 1000, y: profile.player.y * 1000 };
    const point = async (x: number, y: number) => {
      const to = toWindow(area, Math.max(10, Math.min(990, x)), Math.max(10, Math.min(990, y)));
      if (Math.abs(to.x - this.pointer.x) < 0.008 && Math.abs(to.y - this.pointer.y) < 0.008) return;
      this.pointer = to;
      await perform({ kind: "move", point: to }, geometry);
    };
    const { dx, dy } = decision;
    if (profile.control === "pointer") {
      // The character swims toward the pointer; on the character itself it rests.
      await point(player.x + dx * 220 * frame.height / frame.width, player.y + dy * 220);
    } else {
      const wanted = new Set<string>();
      if (dx > 0.38) wanted.add(profile.keys.right); else if (dx < -0.38) wanted.add(profile.keys.left);
      if (dy > 0.38) wanted.add(profile.keys.down); else if (dy < -0.38) wanted.add(profile.keys.up);
      // Native input releases keys that are held too long, so press afresh before that.
      if (this.held.size && Date.now() - this.pressedAt > 3500) await this.release(geometry);
      for (const key of [...this.held]) if (!wanted.has(key)) { await perform({ kind: "key-up", key }, geometry); this.held.delete(key); }
      for (const key of wanted) if (!this.held.has(key)) {
        signal.throwIfAborted();
        if (!this.held.size) this.pressedAt = Date.now();
        await perform({ kind: "key-down", key }, geometry); this.held.add(key);
      }
      const threat = decision.nearestThreat;
      if (profile.aim && threat) await point(threat.blob.x / frame.width * 1000, threat.blob.y / frame.height * 1000);
    }
    for (const ability of profile.abilities) {
      const due = Date.now() - (this.used.get(ability.key) ?? 0) > 2500;
      const wanted = ability.when === "often" || (ability.when === "threat_near" ? decision.danger > 0.8 : !!decision.target);
      if (!due || !wanted) continue;
      this.used.set(ability.key, Date.now());
      const button = ability.key === "click";
      await perform(button ? { kind: "click", point: this.pointer.x >= 0 ? this.pointer : toWindow(area, player.x, player.y), button: "left", durationMs: 30 }
        : { kind: "hold", keys: [ability.key], buttons: [], durationMs: 40 }, geometry);
    }
  }

  async release(geometry = this.latest?.geometry ?? "") {
    for (const key of [...this.held]) {
      await this.options.perform({ kind: "key-up", key }, geometry).catch(() => undefined);
      this.held.delete(key);
    }
  }

  /** Something else released all input. */
  released() { this.held.clear(); this.pointer = { x: -1, y: -1 }; }

  /** Carry on after an interruption: what was on screen before no longer counts. */
  reset() {
    this.released();
    this.last = this.baseline = this.dim = 0;
    this.world.tracks = [];
  }

  report(): PilotReport {
    const eaten = this.world.eaten.length + this.world.eatenUnknown;
    return {
      frames: this.frames, seconds: Math.round(this.activeMs / 100) / 10, fps: this.activeMs ? Math.round(this.frames / this.activeMs * 10_000) / 10 : 0,
      capture: percentiles(this.times.capture), think: percentiles(this.times.think), input: percentiles(this.times.input), reaction: percentiles(this.times.reaction),
      moving: this.activeMs ? Math.round(this.movingMs / this.activeMs * 100) / 100 : 0,
      eaten, foodSeen: this.food.size, threatsSeen: this.threats.size
    };
  }

  /**
   * The attempt ended in defeat: note what was closest just before, and treat
   * it with more care from now on. This is learning without the model.
   */
  blame(): string {
    const before = [...this.recent].reverse().find(r => Date.now() - r.at > 120 && r.near && r.near.gap < 14) ?? undefined;
    const near = before?.near;
    if (!near) return "";
    const { profile } = this.options, { track } = near;
    const kind = track.kind;
    if (kind) {
      kind.deaths++;
      if (kind.role === "food" && kind.deaths >= 2 && kind.deaths > kind.eaten) kind.role = "by_size";
      if (kind.role === "ignore" && kind.deaths >= 2) kind.role = "threat";
      return kind.name;
    }
    if (Math.sqrt(track.blob.area / Math.PI) < this.world.player.radius * 0.65) return "";
    const learned = learnKind(profile, "what caught me " + (profile.kinds.filter(k => k.source === "experience").length + 1), "threat", track.blob, before!.width, "experience");
    learned.deaths++;
    return learned.name;
  }

  /** Attempts so far, for judging whether the profile is getting better. */
  record(seconds: number, nearest: string) {
    const eaten = this.world.eaten.length + this.world.eatenUnknown;
    const attempts = this.options.profile.attempts;
    attempts.push({ at: new Date().toISOString(), seconds: Math.round(seconds * 10) / 10, eaten: eaten - this.eatenBefore, nearest: nearest.slice(0, 40) });
    this.eatenBefore = eaten;
    if (attempts.length > 60) attempts.splice(0, attempts.length - 60);
  }
}
