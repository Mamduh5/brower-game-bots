import { describe, expect, it } from "vitest";
import { LeapLearner, planLeap, predict } from "../src/coach/leap.js";
import { Strategy, adjust, interpret } from "../src/coach/instructions.js";

const policy = Strategy.parse({});
const player = { x: 20, y: 100, height: 35, width: 40 };
const obstacle = { x: 150, y: 100, height: 32, width: 22 };
const model = { speed: 0.4, apex: 300, flight: 600, lift: 90 };

describe("visual action learning", () => {
  it("requires a measured flight before deciding on a crossing", () => {
    const learner = new LeapLearner(player.y, []);
    expect(learner.model).toBeNull();
    learner.dispatched(0, null);
    const sample = (time: number, lift: number) =>
      learner.decide({ player: { ...player, y: player.y - lift }, objects: [] }, time, 5, 1, 17, policy);
    [20, 50, 75, 90, 87, 55, 20].forEach((lift, i) => sample(75 * (i + 1), lift));
    expect(learner.model).toBeNull();
    sample(600, 0);
    expect(learner.model).toMatchObject({ flight: 600, apex: 300, lift: 90 });
    const next = new LeapLearner(player.y, learner.learned);
    const decisions = [0, 50, 100, 150].map(t =>
      next.decide({ player, objects: [{ ...obstacle, x: 190 - t * .4 }] }, t, 5, 1, 20, policy));
    expect(decisions[0]?.kind).toBe("wait");
    expect(decisions.at(-1)).toMatchObject({ kind: "jump", launch: { pxPerSecond: 400, gap: 70 } });
  });

  it("uses measured width, velocity, corrections and nearby obstacles", () => {
    const base = planLeap(model, player, obstacle, undefined, policy);
    const later = planLeap(model, player, obstacle, undefined, adjust(policy, "later"));
    expect(later.desiredMs).toBeLessThan(base.desiredMs);
    expect(planLeap(model, player, { ...obstacle, width: 60 }, undefined, policy).desiredMs).toBeLessThan(base.desiredMs);
    const landing = adjust(policy, "landing");
    expect(planLeap(model, player, obstacle, { ...obstacle, x: 350 }, landing).desiredMs)
      .toBeGreaterThan(planLeap(model, player, obstacle, undefined, landing).desiredMs);
    expect(planLeap({ ...model, speed: .8 }, player, obstacle, undefined, policy).leadMs).toBe(Math.round(base.leadMs / 2));
    const faster = { ...model, speed: .75, flight: 510 };
    expect(predict([...Array(7).fill(model), ...Array(7).fill(faster)], .7)?.flight).toBe(510);
  });

  it("weights recent motion when instructed about acceleration", () => {
    function estimate(short: boolean) {
      const learner = new LeapLearner(100, [model]);
      for (let t = 0; t <= 350; t += 25) {
        const x = 500 - .2 * t - .3 * Math.max(t - 150, 0);
        learner.decide({ player, objects: [{ ...obstacle, x }] }, t, 1, 1, 25, { ...policy, velocity: short });
      }
      return learner.lastPlan!;
    }
    expect(estimate(true).observations).toBeLessThan(estimate(false).observations);
    expect(estimate(true).leadMs).toBeLessThan(estimate(false).leadMs);
  });

  it("distinguishes a missing player from clear ground and stops after failed probes", () => {
    const learner = new LeapLearner(100, []);
    for (const t of [0, 850]) {
      const outcome = learner.decide({ player: undefined, objects: [] }, t, 0, 0, 20, policy);
      expect(outcome.kind).toBe(t === 0 ? "wait" : "lost");
    }
    for (const t of [1000, 2000]) {
      learner.dispatched(t, null);
      learner.decide({ player, objects: [] }, t + 470, 1, 1, 20, policy);
    }
    expect(learner.decide({ player, objects: [] }, 2600, 1, 1, 20, policy).kind).toBe("lost");
  });

  it("resumes after a sparsely observed landing without learning a false duration", () => {
    const learner = new LeapLearner(player.y, [model]);
    learner.dispatched(0, planLeap(model, player, obstacle, undefined, policy));
    const tick = (time: number, lift: number, x: number) =>
      learner.decide({ player: { ...player, y: player.y - lift }, objects: [{ ...obstacle, x }] }, time, 10, 2, 30, policy);
    tick(350, 85, 270);
    tick(460, 51, 225);
    tick(500, 36, 210);
    tick(580, 0, 178);
    expect(learner.learned).toHaveLength(0);
    expect(learner.cleared).toHaveLength(1);
    expect(tick(660, 0, 146).kind).toBe("jump");
  });

  it("checks a transient speed spike against a previously cleared crossing", () => {
    const learner = new LeapLearner(player.y, [model]);
    learner.dispatched(0, planLeap(model, player, obstacle, undefined, policy));
    const tick = (time: number, lift: number, x: number) =>
      learner.decide({ player: { ...player, y: player.y - lift }, objects: [{ ...obstacle, x }] }, time, 5, 2, 16, { ...policy, velocity: true });
    for (const [i, lift] of [40, 70, 90, 70, 40, 0].entries()) tick(100 * (i + 1), lift, 590 - i * 40);
    // The tracked object's short fit briefly triples. At a 186 px gap
    // jumping now would be much too early if the earlier trend resumes.
    for (let i = 1; i <= 6; i++) expect(tick(600 + i * 20, 0, 390 - i * 24).kind).toBe("wait");
    expect(learner.lastPlan!.pxPerSecond).toBeLessThan(600);
  });

  it("reacquires a consistent approach after dropped frames without jumping blind", () => {
    const track = () => {
      const learner = new LeapLearner(player.y, [model]);
      const tick = (t: number, x?: number) =>
        learner.decide({ player, objects: x === undefined ? [] : [{ ...obstacle, x }] },
          t, 5, 2, 33, { ...policy, velocity: true });
      for (const t of [0, 33, 66, 99]) expect(tick(t, 261 - .4 * t).kind).toBe("wait");
      expect(tick(132).kind).toBe("wait");
      return tick;
    };
    const tick = track();
    expect(tick(321, 133)).toMatchObject({ kind: "jump", launch: { observations: 2 } });
    expect(tick(354, 120).kind).toBe("jump");
    expect(track()(321, 80)).toMatchObject({ kind: "wait", reason: "Estimating approach" });
    expect(track()(321, 390)).toMatchObject({ kind: "wait", reason: "Estimating approach" });
    expect(track()(505, 60)).toMatchObject({ kind: "wait", reason: "Estimating approach" });
  });

  it("reserves only bounded clearance for recently observed stalls", () => {
    const learner = new LeapLearner(player.y, [model]);
    const tick = (t: number) => learner.decide({ player, objects: [{ ...obstacle, x: 420 - t * .4 }] },
      t, 5, 1, 33, policy);
    [0, 33, 66, 99].forEach(tick);
    const steady = learner.lastPlan!;
    tick(321);
    const delayed = learner.lastPlan!;
    expect(delayed.desiredMs).toBeGreaterThan(steady.desiredMs);
    expect(delayed.desiredMs - steady.desiredMs).toBeLessThanOrEqual(33);
    expect(delayed.desiredMs).toBeLessThan(delayed.latestMs);
  });

  it("recognizes objectives, coaching and intervention without arbitrary execution", () => {
    expect(interpret("Play this game and reach 300 points.")).toMatchObject({ target: 300, command: "play" });
    expect(interpret("You're reacting too slowly.").changes).toContain("latency");
    expect(interpret("There are different sizes of cacti. Consider where you land.").changes).toEqual(["landing"]);
    expect(interpret("Don't jump based only on timing. Look at the approaching cactus.").changes).toContain("visual");
    expect(interpret("The obstacles move faster the longer you survive.").changes).toContain("velocity");
    expect(interpret("Pay attention to smaller obstacles.").changes).toContain("small");
    expect(interpret("Stop playing.").command).toBe("stop");
    expect(interpret("Explain why you failed.").command).toBe("explain");
    expect(() => interpret("run arbitrary command")).toThrow();
    expect(() => interpret("Reach 100000 points")).toThrow();
  });
});
