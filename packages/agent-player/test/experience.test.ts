import { describe, expect, it } from "vitest";
import type { Frame } from "../src/agent/frames.js";
import { barren, chooseStance, conclusions, learnKind, newProfile, noteOutcome, scoreStance, segment, stanceFor, unproven, World, type Kind, type PilotProfile } from "../src/index.js";

const width = 640, height = 360;
type Dot = { x: number; y: number; r: number; colour: [number, number, number] };
const player: Dot = { x: 320, y: 180, r: 10, colour: [240, 130, 30] };
const green: [number, number, number] = [90, 250, 120], red: [number, number, number] = [230, 40, 60];
const purple: [number, number, number] = [200, 60, 230], grey: [number, number, number] = [165, 165, 165];

function picture(dots: Dot[]): Frame {
  const data = Buffer.alloc(width * height * 4, 255);
  const put = (x: number, y: number, colour: readonly number[]) => { const i = (y * width + x) * 4; for (let c = 0; c < 3; c++) data[i + c] = colour[c]!; };
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) put(x, y, [20, 90 + y / 8, 130 + y / 8]);
  for (const d of dots) for (let y = Math.max(0, Math.floor(d.y - d.r)); y <= Math.min(height - 1, d.y + d.r); y++)
    for (let x = Math.max(0, Math.floor(d.x - d.r)); x <= Math.min(width - 1, d.x + d.r); x++)
      if (Math.hypot(d.x - x, d.y - y) <= d.r) put(x, y, d.colour);
  return { width, height, data };
}
/** Run the world over a scene that changes with time. */
function watch(world: World, scene: (t: number) => Dot[], steps: number, from = 0) {
  for (let i = from; i < from + steps; i++) {
    // The view itself holds still in these scenes.
    world.update(segment(picture(scene(i * 0.05))).blobs, width, height, 0.05, false);
    world.decide(width, height);
  }
}
const teach = (profile: PilotProfile, name: string, role: Kind["role"], dot: Dot) =>
  learnKind(profile, name, role, segment(picture([dot])).blobs[0]!, width, "model");

/** Still scenery, so that a creature's own movement can be told apart from the view's. */
const scenery: Dot[] = [{ x: 180, y: 90, r: 6, colour: grey }, { x: 480, y: 100, r: 6, colour: grey }, { x: 200, y: 280, r: 6, colour: grey }, { x: 440, y: 290, r: 6, colour: grey }];
const portal: Dot = { x: 380, y: 180, r: 14, colour: purple };
const hunter = (t: number): Dot => ({ x: 160 + t * 60, y: 180, r: 9, colour: red });

describe("learning from what play shows, with no model", () => {
  it("shoots at what moves like a creature, not at a nearer fixture", () => {
    const profile = newProfile();
    const gate = teach(profile, "portal", "threat", portal);
    teach(profile, "skull", "threat", hunter(0));
    const world = new World(profile);
    watch(world, t => [player, portal, hunter(t), ...scenery], 40);
    expect(world.aimAt(width)?.kind?.name).toBe("skull");
    expect(gate.still).toBeGreaterThan(0);
    expect(gate.moved).toBe(0);
  });

  it("aims at nothing when only fixtures are about", () => {
    const profile = newProfile();
    teach(profile, "portal", "threat", portal);
    const world = new World(profile);
    watch(world, () => [player, portal, ...scenery], 40);
    expect(world.aimAt(width)).toBeUndefined();
  });

  it("stops chasing something it sits on without getting anything", () => {
    const profile = newProfile();
    const orb = teach(profile, "orb", "food", { x: 100, y: 100, r: 5, colour: green });
    const world = new World(profile);
    const beside: Dot = { x: 340, y: 180, r: 5, colour: green };
    watch(world, () => [player, beside, ...scenery], 60);
    expect(world.refusals).toBe(1);
    expect(world.decide(width, height).target).toBeUndefined();
    expect(orb.recent).toBe("-");
  });

  it("counts food as taken only when it does not come back", () => {
    const profile = newProfile();
    const orb = teach(profile, "orb", "food", { x: 100, y: 100, r: 5, colour: green });
    const beside: Dot = { x: 340, y: 180, r: 5, colour: green };
    const eaten = new World(profile);
    watch(eaten, () => [player, beside, ...scenery], 8);
    watch(eaten, () => [player, ...scenery], 64, 8);
    expect(orb.recent).toBe("+");
    const covered = new World(profile);
    watch(covered, () => [player, beside, ...scenery], 8);
    watch(covered, () => [player, ...scenery], 8, 8);
    watch(covered, () => [player, beside, ...scenery], 30, 16);
    expect(orb.recent).toBe("+-");
  });

  it("gives a kind up only on repeated failure, and takes it back on success", () => {
    const orb = teach(newProfile(), "orb", "food", { x: 100, y: 100, r: 5, colour: green });
    for (let i = 0; i < 3; i++) noteOutcome(orb, false);
    expect(barren(orb)).toBe(false);
    noteOutcome(orb, false);
    expect(barren(orb)).toBe(true);
    noteOutcome(orb, true); noteOutcome(orb, true);
    expect(barren(orb)).toBe(false);
  });

  it("gives up on a kind it has gone after at length without ever taking one", () => {
    const profile = newProfile();
    const bubble = teach(profile, "bubble", "food", { x: 100, y: 100, r: 5, colour: green });
    bubble.chased = 44.8;
    const world = new World(profile);
    watch(world, () => [player, { x: 460, y: 180, r: 5, colour: green }, ...scenery], 20);
    expect(barren(bubble)).toBe(true);
    expect(world.decide(width, height).target).toBeUndefined();
    noteOutcome(bubble, true);
    expect(barren(bubble)).toBe(false);
  });

  it("does not take something that only now and then sits beside it for part of itself", () => {
    const enemy: Dot = { x: 320, y: 152, r: 6, colour: red };
    const profile = newProfile();
    teach(profile, "skull", "enemy", enemy);
    const world = new World(profile);
    const slide = (i: number) => scenery.map(s => ({ ...s, x: s.x - i * 3 }));
    for (let i = 0; i < 100; i++) world.update(segment(picture([player, ...slide(i % 30), ...(i >= 80 ? [enemy] : [])])).blobs, width, height, 0.05, true);
    const track = world.tracks.find(t => t.kind?.name === "skull")!;
    expect(world.roleOf(track, width)).toBe("enemy");
  });

  it("treats what rides along with the character as part of it", () => {
    const tag: Dot = { x: 320, y: 152, r: 6, colour: red };
    const profile = newProfile();
    teach(profile, "what caught me 1", "threat", tag);
    const world = new World(profile);
    for (let i = 0; i < 30; i++) world.update(segment(picture([player, tag, ...scenery.map(s => ({ ...s, x: s.x - i * 3 }))])).blobs, width, height, 0.05, true);
    const track = world.tracks.find(t => Math.abs(t.blob.y - 152) < 4)!;
    expect(world.roleOf(track, width)).toBe("ignore");
  });

  it("treats a moving creature smaller than itself as prey where size decides", () => {
    const fish = (t: number): Dot => ({ x: 450 - t * 40, y: 120, r: 6, colour: [90, 90, 110] });
    for (const sizeRule of [true, false]) {
      const profile = newProfile();
      profile.sizeRule = sizeRule;
      const world = new World(profile);
      watch(world, t => [player, fish(t), ...scenery], 30);
      const track = world.tracks.find(t => Math.abs(t.blob.y - 120) < 4)!;
      expect(track.alive).toBe(true);
      expect(world.roleOf(track, width)).toBe(sizeRule ? "food" : "threat");
    }
  });

  it("needs two defeats before something unknown counts as dangerous, and forgets it if harmless", () => {
    const kind = teach(newProfile(), "what caught me 1", "threat", { x: 100, y: 100, r: 8, colour: red });
    kind.source = "experience";
    kind.deaths = 1;
    expect(unproven(kind)).toBe(true);
    kind.deaths = 2;
    expect(unproven(kind)).toBe(false);
    kind.harmless = 5;
    expect(unproven(kind)).toBe(true);
  });

  it("tries each way of playing and then keeps the one whose lives last longest", () => {
    const profile = newProfile();
    profile.small = "avoid"; profile.caution = 9; profile.greed = 1;
    const lasted = (small: string) => small === "avoid" ? 10 : 30;
    const played: string[] = [];
    for (let life = 0; life < 12; life++) {
      const stance = chooseStance(profile, life);
      played.push(stance.small);
      scoreStance(stance, lasted(stance.small));
    }
    expect(profile.stances).toHaveLength(2);
    expect(played.slice(0, 4).filter(s => s === "avoid")).toHaveLength(2);
    expect(played.slice(8).filter(s => s === "seek").length).toBeGreaterThanOrEqual(3);
    expect(conclusions(profile).join()).toContain("go for small unfamiliar things");
    // What is learned is part of the saved profile.
    expect(stanceFor(JSON.parse(JSON.stringify(profile)), profile.stances[0]!, "model").results.length).toBeGreaterThan(0);
  });
});
