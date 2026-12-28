import { describe, expect, it } from "vitest";
import type { DesktopAction, DesktopSession } from "@game-bots/environment-sdk";
import type { Frame } from "../src/agent/frames.js";
import { learnExamples, learnKind, newProfile, Pilot, segment, World } from "../src/index.js";

const width = 640, height = 360;
type Dot = { x: number; y: number; r: number; colour: [number, number, number] };
const player: Dot = { x: 320, y: 180, r: 10, colour: [240, 130, 30] };
const green: [number, number, number] = [90, 250, 120], red: [number, number, number] = [230, 40, 60];

/** A made-up game: discs on a plain background that shades from top to bottom. */
function picture(dots: Dot[], shade = 1): Frame {
  const data = Buffer.alloc(width * height * 4, 255);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const i = (y * width + x) * 4, dot = dots.find(d => Math.hypot(d.x - x, d.y - y) <= d.r);
    const colour = dot?.colour ?? [20, 90 + y / 8, 130 + y / 8];
    for (let c = 0; c < 3; c++) data[i + c] = colour[c]! * shade;
  }
  return { width, height, data };
}
const decide = (world: World, dots: Dot[]) => {
  const { blobs } = segment(picture(dots));
  for (let i = 0; i < 4; i++) world.update(blobs, width, height, 0.05);
  return world.decide(width, height);
};

describe("real-time pilot", () => {
  it("finds what stands out from the background and nothing else", () => {
    const { blobs } = segment(picture([player, { x: 100, y: 100, r: 5, colour: green }]));
    expect(blobs.map(b => [Math.round(b.x), Math.round(b.y)]).sort((a, b) => a[0]! - b[0]!)).toEqual([[100, 100], [320, 180]]);
  });

  it("heads for something small and away from something large", () => {
    const food = decide(new World(newProfile()), [player, { x: 420, y: 180, r: 4, colour: green }]);
    expect(food.dx).toBeGreaterThan(0.9);
    const threat = decide(new World(newProfile()), [player, { x: 360, y: 180, r: 20, colour: red }]);
    expect(threat.dx).toBeLessThan(-0.5);
  });

  it("lets what it was taught override what a thing looks like", () => {
    const small: Dot = { x: 370, y: 180, r: 5, colour: red };
    const profile = newProfile();
    // The model boxes one on a screenshot: small, but dangerous.
    learnExamples(profile, picture([player, small]), [{ x1: 560, y1: 480, x2: 600, y2: 520, name: "spike", role: "threat" }]);
    expect(profile.kinds.map(k => `${k.name}:${k.role}`)).toEqual(["spike:threat"]);
    expect(decide(new World(profile), [player, small]).dx).toBeLessThan(-0.3);
    // Teaching the same look again replaces the meaning instead of adding a second one.
    learnKind(profile, "coin", "food", segment(picture([small])).blobs[0]!, width, "model");
    expect(profile.kinds).toHaveLength(1);
    expect(decide(new World(profile), [player, small]).dx).toBeGreaterThan(0.5);
  });

  it("never takes the character's own look as an example", () => {
    const profile = newProfile();
    learnExamples(profile, picture([player]), [{ x1: 480, y1: 460, x2: 520, y2: 540, name: "enemy", role: "threat" }]);
    expect(profile.kinds).toEqual([]);
  });

  it("holds keys toward food, and lets go when the screen dims", async () => {
    let dots = [player, { x: 440, y: 180, r: 4, colour: green }] as Dot[], shade = 1;
    const sent: DesktopAction[] = [];
    const session = { grab: async () => ({ ...picture(dots, shade), geometry: "g" }) } as unknown as DesktopSession;
    const pilot = new Pilot({ session, area: { x: 0, y: 0, width: 1, height: 1 }, profile: newProfile(), perform: async a => { sent.push(a); } });
    const signal = new AbortController().signal;
    for (let i = 0; i < 4; i++) expect(await pilot.step(signal)).toBe(true);
    expect(sent).toContainEqual({ kind: "key-down", key: "KeyD" });
    shade = 0.3; dots = [];
    await pilot.step(signal);
    expect(await pilot.step(signal)).toBe(false);
    expect(sent.at(-1)).toEqual({ kind: "key-up", key: "KeyD" });
  });
});
