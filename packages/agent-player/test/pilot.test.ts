import { describe, expect, it } from "vitest";
import type { DesktopAction, DesktopSession } from "@game-bots/environment-sdk";
import type { Frame } from "../src/agent/frames.js";
import { learnExamples, learnKind, newProfile, Pilot, Reflex, Response, segment, World } from "../src/index.js";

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

  it("releases held keys when it is told to steer with the pointer instead", async () => {
    const dots: Dot[] = [player, { x: 440, y: 180, r: 4, colour: green }], profile = newProfile();
    const sent: DesktopAction[] = [];
    const session = { grab: async () => ({ ...picture(dots), geometry: "g" }) } as unknown as DesktopSession;
    const pilot = new Pilot({ session, area: { x: 0, y: 0, width: 1, height: 1 }, profile, perform: async a => { sent.push(a); } });
    const signal = new AbortController().signal;
    for (let i = 0; i < 4; i++) await pilot.step(signal);
    expect(sent).toContainEqual({ kind: "key-down", key: "KeyD" });
    profile.control = "pointer";
    await pilot.step(signal);
    expect(sent.findIndex(a => a.kind === "key-up" && a.key === "KeyD")).toBeGreaterThan(-1);
  });

  it("tells from the picture whether the character answers the input", () => {
    // A patterned floor that scrolls when the character walks, with the character held in the middle.
    const floor = (offset: number): Frame => {
      const data = Buffer.alloc(width * height * 4, 255);
      for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
        const at = x + offset, i = (y * width + x) * 4;
        const shade = (Math.floor(at / 27) * 37 + Math.floor(y / 27) * 91) % 128 + 60;
        data[i] = data[i + 1] = data[i + 2] = shade;
      }
      return { width, height, data };
    };
    const centre = { x: 320, y: 180, seen: true };
    const walking = new Response();
    for (let i = 0; i <= 10; i++) walking.update(floor(i * 12), { x: 1, y: 0 }, centre, i * 100);
    expect(walking.state).toBe("confirmed");
    const stuck = new Response();
    for (let i = 0; i <= 24; i++) stuck.update(floor(0), { x: 1, y: 0 }, centre, i * 100, { x: 0, y: 0 });
    // One direction alone is not enough: it may be a wall.
    expect(stuck.state).toBe("unknown");
    for (let i = 25; i <= 50; i++) stuck.update(floor(0), { x: 0, y: 1 }, centre, i * 100, { x: 0, y: 0 });
    expect(stuck.state).toBe("none");
  });

  it("ignores a watched colour that turns out to be the floor", () => {
    const reflex = new Reflex({ description: "avoid fire", type: "tap", control: "click", region: { x1: 0, y1: 0, x2: 1000, y2: 1000 },
      player: { x: 500, y: 500 }, playerColour: null, targets: [{ colour: red, role: "avoid", name: "fire" }], keys: { left: "", right: "", tap: "Space" } });
    const floor = { width, height, data: Buffer.alloc(width * height * 4) };
    for (let i = 0; i < floor.data.length; i += 4) floor.data.set([...red, 255], i);
    expect(reflex.step(floor, { x: 0, y: 0, width: 1, height: 1 })).toEqual([]);
    expect(reflex.useless).toBe(true);
    expect(reflex.telemetry()).toContain("ignored: fire");
  });
});
