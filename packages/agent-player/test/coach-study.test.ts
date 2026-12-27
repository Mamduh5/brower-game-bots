import { PNG } from "pngjs";
import { describe, expect, it } from "vitest";
import { see } from "../src/coach/scene.js";
import { Lesson, readLesson, windowGoal } from "../src/coach/window-language.js";
import { Effect, learnedControls, rulesFor, WindowStudy } from "../src/coach/window-study.js";

// Render plain test frames. The learner only receives observations from see().
const blue = 0x1e90ff, green = 0x32cd32;
function view(...marks: [x: number, color: number, width?: number][]) {
  const png = new PNG({ width: 100, height: 100 });
  png.data.fill(Buffer.from([100, 100, 100, 255]));
  for (const [x, color, width = 8] of marks) {
    for (let row = 46; row < 54; row++) for (let i = x; i < x + width; i++) {
      png.data.writeUInt32BE(color * 256 + 255, (row * 100 + i) * 4);
    }
  }
  return see(PNG.sync.write(png));
}
const stage = (x: number) => view([x, blue], [80, green]);
const defaults = rulesFor([]);
function teach(...texts: string[]) {
  const lessons: Lesson[] = [];
  for (const text of texts) lessons.push(readLesson(text, rulesFor(lessons).duration));
  return rulesFor(Lesson.array().parse(JSON.parse(JSON.stringify(lessons))));
}
function action(choice: ReturnType<WindowStudy["decide"]>) {
  if (choice.kind !== "act") throw Error(choice.reason);
  return choice;
}

describe("window learning through observed effects", () => {
  it.each([
    ["Learn how movement controls work", "done"],
    ["Win a race in the mountains", "help"]
  ])("distinguishes completed discovery from an unverifiable objective — %s", (goal, outcome) => {
    const study = new WindowStudy(goal, []);
    expect(study.discoveryOnly).toBe(outcome === "help");
    const x = [30, 35, 40, 35, 30];
    const keys: string[] = [];
    for (let i = 0; i < x.length - 1; i++) {
      const before = stage(x[i]!);
      const plan = action(study.decide(before, before, defaults));
      if (plan.action.kind !== "hold") throw Error("Expected a bounded key experiment");
      keys.push(...plan.action.keys);
      const result = study.record(plan, before, before, stage(x[i + 1]!));
      expect(result.response).toBe(true);
      expect(result.dx).toBeCloseTo((x[i + 1]! - x[i]!) / 100);
    }
    expect(keys).toEqual(["KeyD", "KeyD", "KeyA", "KeyA"]);
    expect(learnedControls(study.history)).toMatchObject([
      { status: "repeated motion", detail: expect.stringContaining("right") },
      { status: "repeated motion", detail: expect.stringContaining("left") }
    ]);
    expect(study.decide(stage(30), stage(30), defaults).kind).toBe(outcome);
    const transfer = new WindowStudy("Reach the green target", study.history);
    expect(action(transfer.decide(stage(30), stage(30), defaults))).toMatchObject({
      actor: { color: "blue" }, action: { keys: ["KeyD"] }
    });
  });

  it("subtracts comparable idle motion and bounds inconclusive probes", () => {
    const study = new WindowStudy("Discover controls", []);
    const idle = stage(20), current = stage(30), after = stage(40);
    for (let i = 0; i < 12; i++) {
      const plan = action(study.decide(idle, current, defaults));
      const result = study.record(plan, idle, current, after);
      expect(result.baseline).toBeGreaterThan(0);
      expect(result).toMatchObject({ response: false, dx: 0, dy: 0 });
    }
    expect(study.history.some(s => s.duration > defaults.duration)).toBe(true);
    expect(study.decide(idle, current, defaults).kind).toBe("help");
    expect(learnedControls(study.history).every(c => c.status === "testing")).toBe(true);
  });

  it("replaces a bad movement prior and uses reloaded observations on another frame", () => {
    const goal = "Move the blue player to the green target";
    const study = new WindowStudy(goal, []);
    const before = stage(30), farther = stage(20);
    const wrong = action(study.decide(before, before, defaults));
    expect(wrong.action).toMatchObject({ keys: ["KeyD"] });
    expect(study.record(wrong, before, before, farther).delta).toBeLessThan(0);
    const alternate = action(study.decide(farther, farther, defaults));
    expect(alternate.action).toMatchObject({ keys: ["ArrowRight"] });
    expect(study.record(alternate, farther, farther, stage(35)).delta).toBeGreaterThan(0);
    const history = Effect.array().parse(JSON.parse(JSON.stringify(study.history)));
    expect(history.map(h => h.tracked)).toEqual(["blue", "blue"]);
    const resumed = new WindowStudy(goal, history);
    expect(action(resumed.decide(stage(42), stage(42), defaults)).action).toMatchObject({ keys: ["ArrowRight"] });
    const corrected = teach("Use WASD", "Use L to move right", "Hold keys longer");
    expect(action(resumed.decide(stage(42), stage(42), corrected)).action)
      .toMatchObject({ keys: ["KeyL"], durationMs: corrected.duration });
    expect(corrected.duration).toBeGreaterThan(defaults.duration);
    expect(resumed.decide(stage(71), stage(71), corrected).kind).toBe("done");
  });

  it("learns missing object roles and waits for stable visual confirmation of proximity", () => {
    const study = new WindowStudy("Reach the target", []);
    const a = stage(40);
    expect(study.decide(a, a, defaults).kind).toBe("help");
    const rules = teach("I am blue", "The target is green", "Use the arrow keys instead");
    expect(action(study.decide(a, a, rules)).action).toMatchObject({ keys: ["ArrowRight"] });
    expect(study.decide(a, stage(71), rules).kind).toBe("observe");
    expect(study.decide(stage(71), stage(71), rules).kind).toBe("done");
  });

  it("lets a correction replace mistaken roles in the initial objective", () => {
    const study = new WindowStudy("Move the green player to blue", []);
    const scene = stage(30);
    expect(action(study.decide(scene, scene, defaults)).action).toMatchObject({ keys: ["KeyA"] });
    const corrected = teach("The player is blue", "The destination is green");
    expect(action(study.decide(scene, scene, corrected)).action).toMatchObject({ keys: ["KeyD"] });
  });

  it("stops trying to navigate when the player never responds", () => {
    const study = new WindowStudy("Go from blue to green", []);
    const scene = stage(35);
    for (let i = 0; i < 6; i++) {
      const plan = action(study.decide(scene, scene, defaults));
      expect(study.record(plan, scene, scene, scene).response).toBe(false);
    }
    expect(study.decide(scene, scene, defaults).kind).toBe("help");
  });
});

describe("bounded window commands", () => {
  it("distinguishes first-person statements from taught keys and rejects conditional inputs", () => {
    expect(readLesson("I use E to interact", 155)).toEqual({ kind: "bind", role: "interact", key: "KeyE" });
    expect(readLesson("I move right with L", 155)).toEqual({ kind: "bind", role: "right", key: "KeyL" });
    expect(readLesson("Use Space to jump", 155)).toEqual({ kind: "bind", role: "jump", key: "Space" });
    expect(() => readLesson("Press W and E to interact", 155)).toThrow();
    for (const text of ["No click on red", "I can't click red", "Click only if green", "Find red and click",
      "Select red when ready", "Stop", "Don't move right", "Press E if present"]) {
      expect(() => windowGoal(text), text).toThrow();
    }
  });

  it("does not learn from constant drift over a longer action interval", () => {
    for (const goal of ["Learn the controls", "Move blue to green"]) {
      const study = new WindowStudy(goal, []);
      const idle = stage(20), current = stage(21), next = stage(24);
      const plan = action(study.decide(idle, current, defaults));
      expect(study.record(plan, idle, current, next, 3).response).toBe(false);
      expect(study.history[0]?.dx).toBe(0);
    }
  });

  it("uses one hold for paired keys and honors avoid/allow corrections", () => {
    const study = new WindowStudy("Hold W and Space together", []);
    const scene = stage(30);
    expect(study.decide(scene, scene, teach("Don't press Space")).kind).toBe("help");
    const rules = teach("Avoid Space", "Allow Space", "Take smaller steps");
    expect(rules.duration).toBeLessThan(defaults.duration);
    const plan = action(study.decide(scene, scene, rules));
    expect(plan.action).toEqual({ kind: "hold", keys: ["KeyW", "Space"], buttons: [], durationMs: rules.duration });
    study.record(plan, scene, scene, stage(36));
    expect(study.history).toHaveLength(0); // A paired input cannot teach either key independently.
  });

  it("rejects unsupported controls, destructive instructions and unknown steps", () => {
    for (const text of ["Press F8", "Hold Alt and F4", "Press Enter", "Press W and D and Space",
      "Click 0.35, 0.48", "Buy a green item", "Press E then win a race", "Jump then jump then jump then jump then jump"]) {
      expect(() => windowGoal(text), text).toThrow();
    }
    expect(() => readLesson("Press F8 to interact", defaults.duration)).toThrow();
    expect(() => readLesson("Don't press Ctrl", defaults.duration)).toThrow();
  });

  it("withholds clicks near an edge, on moving objects and on duplicate targets", () => {
    const study = new WindowStudy("Click the green button", []);
    const edge = view([0, green, 3]);
    expect(study.decide(edge, edge, defaults).kind).toBe("help");
    const multiple = view([20, green], [80, green]);
    const fresh = new WindowStudy("Select green", []);
    expect(fresh.decide(multiple, view([80, green]), defaults).kind).toBe("observe");
    expect(study.decide(view([20, green]), view([40, green]), defaults).kind).toBe("observe");
    expect(study.decide(multiple, multiple, defaults).kind).toBe("observe");
    expect(study.decide(view(), view(), defaults).kind).toBe("observe");
    expect(study.decide(view(), view(), defaults).kind).toBe("help");
  });

  it("does not repeat an unanswered click", () => {
    const study = new WindowStudy("Click green", []);
    const scene = stage(30);
    const plan = action(study.decide(scene, scene, defaults));
    expect(plan.action).toMatchObject({ kind: "click", button: "left", point: { x: .84, y: .5 } });
    expect(study.record(plan, scene, scene, scene).response).toBe(false);
    expect(study.decide(scene, scene, defaults).kind).toBe("help");
  });

  it("requires a taught inventory key and respects later restrictions", () => {
    const study = new WindowStudy("Open inventory", []);
    const scene = stage(30);
    expect(study.decide(scene, scene, defaults).kind).toBe("help");
    const mapped = teach("I opens inventory");
    expect(action(study.decide(scene, scene, mapped)).action).toMatchObject({ keys: ["KeyI"] });
    expect(study.decide(scene, scene, teach("I opens inventory", "Avoid I")).kind).toBe("help");
  });

  it("advances through visually checked steps with a taught key, click and pointer movement", () => {
    const study = new WindowStudy("Move blue to green, then interact then select orange then look left", []);
    const arrived = stage(71), orange = view([55, 0xff8300]);
    expect(study.decide(arrived, arrived, defaults).kind).toBe("observe");
    expect(study.decide(arrived, arrived, defaults).kind).toBe("help");
    const corrected = teach("Use E to interact");
    const key = action(study.decide(arrived, arrived, corrected));
    expect(key.action).toMatchObject({ keys: ["KeyE"] });
    study.record(key, arrived, arrived, orange);
    expect(study.stage).toBe(3);
    const choose = action(study.decide(orange, orange, corrected));
    expect(choose.action).toMatchObject({ kind: "click", button: "left", point: { x: .59, y: .5 } });
    study.record(choose, orange, orange, arrived);
    const look = action(study.decide(arrived, arrived, corrected));
    expect(look.action).toMatchObject({ kind: "move", point: { x: .37, y: .5 } });
    study.record(look, arrived, arrived, stage(60));
    expect(study.decide(stage(60), stage(60), corrected)).toMatchObject({
      kind: "done", reason: expect.stringContaining("unverified")
    });
  });
});
