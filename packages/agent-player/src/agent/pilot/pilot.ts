import type { DesktopAction, DesktopGrab, DesktopSession } from "@game-bots/environment-sdk";
import type { Area, Frame } from "../frames.js";
import { toWindow } from "../protocol.js";
import { Response, type Answer } from "./motion.js";
import { learnKind, type PilotProfile } from "./profile.js";
import { alike } from "./vision.js";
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
  /** Things reached or chased that turned out to be nothing, and share of looks with something aimed at. */
  refused: number; aiming: number;
  foodSeen: number; threatsSeen: number;
  /** Whether the character was ever seen to answer what was pressed. */
  response: Answer;
  /** Share of looks in which the character was found. */
  selfSeen: number;
}
/** What the pilot believes right now. Positions are fractions of the game picture. */
export interface PilotView {
  player: { x: number; y: number; r: number; seen: boolean };
  things: { x: number; y: number; r: number; role: string; name: string; taught: boolean; target: boolean; aim: boolean }[];
  move: { x: number; y: number };
  intent: string;
  keys: string[];
  pointer: { x: number; y: number } | null;
  control: "keys" | "pointer";
  response: Answer;
  fps: number;
  reactionMs: number;
}
const arrows = { up: "ArrowUp", down: "ArrowDown", left: "ArrowLeft", right: "ArrowRight" };
const letters = { up: "KeyW", down: "KeyS", left: "KeyA", right: "KeyD" };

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
  readonly response = new Response();
  private selfFrames = 0;
  private aimFrames = 0;
  private aim: number | undefined;
  private recoveries = 0;
  private recoveredAt = 0;
  /** How the game was being operated before trying other ways. */
  private original: { control: "keys" | "pointer"; keys: PilotProfile["keys"] } | undefined;
  /** Set when every way of operating was tried and the character never answered. */
  deaf = false;
  /** What was tried when the character did not answer, newest last. */
  readonly tried: string[] = [];

  constructor(private readonly options: PilotOptions) {
    this.world = new World(options.profile);
    // Something already judged by its size means this is a game where size decides. Not so where one
    // shoots: there a small thing coming closer is a shot or an enemy, never a meal.
    if (!options.profile.aim && options.profile.kinds.some(k => k.role === "by_size")) options.profile.sizeRule = true;
    if (options.profile.aim) options.profile.sizeRule = false;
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
    if (this.world.player.seen) this.selfFrames++;
    // The course of the step before is what this picture shows the effect of.
    this.response.update(frame, moving ? this.course : { x: 0, y: 0 }, this.world.player, now, this.world.flow);
    this.course = { x: decision.dx, y: decision.dy };
    if (!await this.recover(grab.geometry)) return true;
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

  private course = { x: 0, y: 0 };

  /**
   * Nothing moves although a course is held: press afresh, give the game the
   * keyboard, then try the other usual ways of moving. False while pausing for
   * that. A character that has answered before is only pressed afresh: a wall
   * or a calm moment must not undo controls that are known to work, or stop the run.
   */
  private async recover(geometry: string) {
    const { profile, perform, area } = this.options;
    if (this.response.state !== "none") {
      // Another way of operating that works is worth keeping.
      if (this.response.state === "confirmed") this.original = undefined;
      return true;
    }
    if (Date.now() - this.recoveredAt < 2500) return true;
    this.recoveredAt = Date.now();
    await this.release(geometry);
    this.pointer = { x: -1, y: -1 };
    const step = this.recoveries++;
    const known = this.response.ever;
    this.response.reset();
    if (step === 0) {
      this.tried.push("pressed again after clicking the game");
      await perform({ kind: "click", point: toWindow(area, profile.player.x * 1000, profile.player.y * 1000), button: "left", durationMs: 30 }, geometry);
      return false;
    }
    if (known) { this.tried.push("pressed again"); return false; }
    this.original ??= { control: profile.control, keys: { ...profile.keys } };
    const other = profile.keys.up === arrows.up ? letters : arrows;
    if (step === 1 && profile.control === "keys") { profile.keys = { ...other }; this.tried.push("the other movement keys"); }
    else if (step === 1) { profile.control = "keys"; profile.keys = { ...letters }; this.tried.push("movement keys instead of the pointer"); }
    else if (step === 2) {
      if (this.original.control === "keys") { profile.control = "pointer"; this.tried.push("the pointer instead of keys"); }
      else { profile.keys = { ...arrows }; this.tried.push("the arrow keys"); }
    } else {
      this.restore();
      this.deaf = true;
    }
    return false;
  }

  /** Put back the way of operating that nothing tried here improved on. */
  restore() {
    if (!this.original) return;
    this.options.profile.control = this.original.control;
    this.options.profile.keys = this.original.keys;
    this.original = undefined;
  }

  private async steer(decision: Steering, frame: Frame, geometry: string, signal: AbortSignal) {
    const { profile, area, perform } = this.options;
    const player = { x: this.world.player.x / frame.width * 1000, y: this.world.player.y / frame.height * 1000 };
    const point = async (x: number, y: number) => {
      const to = toWindow(area, Math.max(10, Math.min(990, x)), Math.max(10, Math.min(990, y)));
      if (Math.abs(to.x - this.pointer.x) < 0.008 && Math.abs(to.y - this.pointer.y) < 0.008) return;
      this.pointer = to;
      await perform({ kind: "move", point: to }, geometry);
    };
    const { dx, dy } = decision;
    if (profile.control === "pointer") {
      // Keys may still be down from before the way of steering changed.
      if (this.held.size) await this.release(geometry);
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
      const target = profile.aim ? this.world.aimAt(frame.width) : undefined;
      this.aim = target?.id;
      if (target) {
        this.aimFrames++;
        // Led a little, by about the time it takes a picture to become a pointer movement.
        await point((target.blob.x + target.vx * 0.1) / frame.width * 1000, (target.blob.y + target.vy * 0.1) / frame.height * 1000);
      }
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

  /** Something else released all input, or moved the pointer. */
  released() { this.held.clear(); this.pointer = { x: -1, y: -1 }; }

  /** Carry on after an interruption: what was on screen before no longer counts. */
  reset() {
    this.released();
    this.last = this.baseline = this.dim = 0;
    this.world.tracks = [];
    this.response.reset();
    this.recoveries = this.recoveredAt = 0;
    this.deaf = false;
    this.course = { x: 0, y: 0 };
  }

  /** What is believed right now, for showing and for evidence. */
  view(): PilotView | undefined {
    const frame = this.latest?.frame, decision = this.decision;
    if (!frame || !decision) return undefined;
    const x = (v: number) => Math.round(v / frame.width * 1000) / 1000, y = (v: number) => Math.round(v / frame.height * 1000) / 1000;
    const things = this.world.tracks.filter(t => !t.lost && t.seen > 1)
      .map(t => ({ t, role: this.world.roleOf(t, frame.width) }))
      // What matters first; scenery only fills what is left.
      .sort((a, b) => Number(a.role === "ignore") - Number(b.role === "ignore") || a.t.gap - b.t.gap).slice(0, 40)
      .map(({ t, role }) => ({ x: x(t.blob.x), y: y(t.blob.y), r: x(Math.sqrt(t.blob.area / Math.PI)), role,
        name: t.kind?.name ?? "", taught: !!t.kind, target: decision.target?.id === t.id, aim: this.aim === t.id }));
    const name = (track: typeof decision.target) => track?.kind?.name;
    const intent = this.response.state === "none" || this.deaf ? "the character is not answering what I press"
      : !this.world.player.seen && this.response.state !== "confirmed" ? "cannot find my character"
      : decision.intent === "toward" ? `going after ${name(decision.target) ?? "something small"}`
      : decision.intent === "away" ? `keeping away from ${name(decision.nearestThreat) ?? "something that looks dangerous"}`
      : decision.intent === "explore" ? "nothing in reach, looking around"
      : things.some(t => t.role !== "ignore") ? "staying: moving would not gain anything or would be riskier" : "staying: nothing recognised to go to or avoid";
    const report = this.report();
    return {
      player: { x: x(this.world.player.x), y: y(this.world.player.y), r: x(this.world.player.radius), seen: this.world.player.seen },
      things, move: { x: Math.round(decision.dx * 100) / 100, y: Math.round(decision.dy * 100) / 100 }, intent,
      keys: [...this.held], pointer: this.options.profile.control === "pointer" && this.pointer.x >= 0 ? { ...this.pointer } : null,
      control: this.options.profile.control, response: this.response.ever && this.response.state === "unknown" ? "confirmed" : this.response.state,
      fps: report.fps, reactionMs: report.reaction[0]
    };
  }

  report(): PilotReport {
    const eaten = this.world.eaten.length + this.world.eatenUnknown;
    return {
      frames: this.frames, seconds: Math.round(this.activeMs / 100) / 10, fps: this.activeMs ? Math.round(this.frames / this.activeMs * 10_000) / 10 : 0,
      capture: percentiles(this.times.capture), think: percentiles(this.times.think), input: percentiles(this.times.input), reaction: percentiles(this.times.reaction),
      moving: this.activeMs ? Math.round(this.movingMs / this.activeMs * 100) / 100 : 0,
      eaten, refused: this.world.refusals, aiming: this.frames ? Math.round(this.aimFrames / this.frames * 100) / 100 : 0, foodSeen: this.food.size, threatsSeen: this.threats.size,
      response: this.response.ever ? "confirmed" : this.deaf ? "none" : this.response.state,
      selfSeen: this.frames ? Math.round(this.selfFrames / this.frames * 100) / 100 : 0
    };
  }

  /**
   * The attempt ended in defeat: note what was closest just before. A known
   * thing gets a mark against it; an unknown one is only a suspect until it is
   * there at a second defeat. This is learning without the model.
   */
  blame(): string {
    const before = [...this.recent].reverse().find(r => Date.now() - r.at > 120 && r.near && r.near.gap < 8);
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
    const size = Math.sqrt(track.blob.area) / before!.width, colours = [...track.blob.colours].map(v => Math.round(v * 1000) / 1000);
    const again = profile.suspects.findIndex(s => alike(s.colours, colours) > 0.7 && s.size / size < 1.6 && size / s.size < 1.6);
    if (again < 0) {
      profile.suspects.push({ colours, size });
      if (profile.suspects.length > 10) profile.suspects.shift();
      return "something unfamiliar";
    }
    profile.suspects.splice(again, 1);
    const learned = learnKind(profile, "what caught me " + (profile.kinds.filter(k => k.source === "experience").length + 1), "threat", track.blob, before!.width, "experience");
    learned.deaths += 2;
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
