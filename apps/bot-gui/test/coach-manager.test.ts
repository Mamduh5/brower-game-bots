import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { adjust, planLeap, Strategy } from "@game-bots/agent-player";
import { VisualSession } from "@game-bots/environment-playwright";
import { CoachManager } from "../src/coach-manager.js";
import { CoachMemory } from "../src/coach-memory.js";
import { Limits, type Attempt } from "../src/coach-attempt.js";

const prefix = path.join(os.tmpdir(), "game-learning-");
let root: string;
beforeEach(() => { root = mkdtempSync(prefix); });
afterEach(() => {
  if (!path.resolve(root).startsWith(prefix)) throw Error("Unsafe cleanup");
  rmSync(root, { recursive: true, force: true });
});

function report(outcome: "goal" | "collision", strategy: Strategy): Attempt {
  const arc = { apex: 280, flight: 580, lift: 90, speed: .36 };
  const box = { x: 20, y: 100, width: 40, height: 30 };
  const launch = planLeap(arc, box, { ...box, x: 140 }, undefined, strategy);
  return {
    id: randomUUID(), startedAt: new Date().toISOString(), target: 300, score: outcome === "goal" ? 300 : 80,
    initialTarget: 300, outcome, reason: "Fixture", actions: 5, seconds: 10, limits: Limits.parse({}),
    browser: "fixture", resources: undefined, metrics: { stale: 0 }, strategy, initial: strategy, priorArcs: 0,
    learned: [arc], cleared: 3, candidate: outcome === "goal" ? null : adjust(strategy, "earlier"), counter: [],
    trace: [{ at: 5000, type: "cross", score: 45, launch, strategy }]
  };
}

describe("bounded coach sessions", () => {
  it("starts from measurements and protects the incumbent on a failed challenger", () => {
    const store = new CoachMemory(root);
    expect(store.book.arcs).toEqual([]);
    store.record(report("collision", store.strategy));
    const next = new CoachMemory(root);
    expect(next.strategy.biasMs).toBe(20);
    expect(next.book.arcs).toHaveLength(1);
    next.record(report("goal", next.strategy));
    next.teach("Jump later", ["later"]);
    expect(next.strategy.biasMs).toBe(0);
    next.record(report("collision", next.strategy));
    const restarted = new CoachMemory(root);
    expect(restarted.strategy.biasMs).toBe(20);
    expect(restarted.book.tips[0]?.status).toBe("contradicted");
    expect(restarted.book.arcs).toHaveLength(2);
    expect(restarted.book.results).toHaveLength(3);
  });

  it("does not promote a late, untested instruction or leak it into reviews", () => {
    const store = new CoachMemory(root);
    const attempt = report("goal", store.strategy);
    store.teach("private correction", ["small"]);
    attempt.strategy = store.strategy;
    store.record(attempt);
    expect(store.book.champion).toBeNull();
    expect(store.book.tips[0]?.status).toBe("testing");
    expect(store.review()).not.toContain("private");
  });

  it("persists, selectively forgets and resets knowledge separately from session state", async () => {
    const manager = new CoachManager(root);
    await manager.control({ action: "instruct", text: "Jump later" });
    await manager.control({ action: "instruct", text: "Track increasing speed" });
    const restarted = new CoachManager(root);
    expect(restarted.state().phase).toBe("idle");
    expect(restarted.state().strategy).toContain("-20 ms");
    const id = restarted.state().knowledge.find(k => k.detail.includes("Jump later"))!.id;
    await restarted.control({ action: "forget", id });
    expect(restarted.state().strategy).toContain("short motion window");
    expect(restarted.state().strategy).not.toContain("-20 ms");
    await restarted.control({ action: "reset" });
    expect(new CoachManager(root).state().knowledge).toEqual([]);
  });

  it("rejects invalid budgets, arbitrary actions and broken memory before opening a game", async () => {
    const m = new CoachManager(root);
    await expect(m.control({ action: "start", text: "Play", attempts: 0 })).rejects.toThrow();
    await expect(m.control({ action: "start", text: "Play", actions: 501 })).rejects.toThrow();
    await expect(m.control({ action: "start", text: "Play", seconds: 301 })).rejects.toThrow();
    await expect(m.control({ action: "start", text: "Play", url: "file:///" })).rejects.toThrow();
    await expect(m.control({ action: "advise", provider: "openai" })).rejects.toThrow();
    await m.control({ action: "instruct", text: "Remember what you learned" });
    writeFileSync(path.join(root, "data", "coach", "dino.json"), "invalid");
    const recovered = new CoachManager(root);
    expect(recovered.state().phase).toBe("assistance");
    await expect(recovered.control({ action: "start", text: "Play" })).rejects.toThrow("unreadable");
    expect((await recovered.control({ action: "reset" })).phase).toBe("idle");
  });

  it("refuses unsupported inputs, aborted dispatch and unowned targets", async () => {
    const target = { url: "chrome://dino/" as const, width: 800, height: 500, controls: ["Space"] };
    expect(() => new VisualSession({ ...target, controls: ["Alt"] })).toThrow();
    const session = new VisualSession(target);
    await expect(session.setKey("Space", true, AbortSignal.abort())).rejects.toThrow();
    await expect(session.setKey("Space", true, new AbortController().signal)).rejects.toThrow("Invalid input");
    await session.close();
  });
});
