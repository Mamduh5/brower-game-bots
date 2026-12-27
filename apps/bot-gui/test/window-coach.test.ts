import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { DesktopAction, DesktopObservation, DesktopSession, DesktopWindow } from "@game-bots/environment-sdk";
import { PNG } from "pngjs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GameCoach } from "../src/game-coach.js";
import { WindowMemory } from "../src/window-memory.js";

const window: DesktopWindow = {
  handle: "101", pid: process.pid + 1, title: "Practice field", processName: "Fixture",
  processStartedAt: "2026-01-01T12:00:00Z", dpi: 96, bounds: { x: 0, y: 0, width: 100, height: 100 }
};
function frame(x: number) {
  const image = new PNG({ width: 100, height: 100 });
  image.data.fill(Buffer.from([64, 64, 64, 255]));
  for (let row = 45; row < 55; row++) for (let i = x; i < x + 10; i++) {
    image.data.writeUInt32BE(0x3388ffff, (row * 100 + i) * 4);
  }
  return PNG.sync.write(image);
}
const frames = [frame(15), frame(30)];

// The real learning and routing code receives only ordinary observations.
// This fake bridge records requests without interacting with the desktop.
class Bridge implements DesktopSession {
  events: string[] = [];
  armed = false;
  reason: string | null = null;
  observations = 0;
  constructor(readonly host: Host) {}
  async listWindows() { return this.host.windows; }
  async bind(target: DesktopWindow, budget: number) {
    this.events.push("bind");
    this.host.bindings.push({ target, budget });
  }
  async focus() { this.events.push("focus"); }
  async resume() { this.events.push("resume"); this.armed = true; }
  async pause() { this.armed = false; }
  async health() { return { armed: this.armed, reason: this.reason, heldKeys: [], heldButtons: [] }; }
  async observe(): Promise<DesktopObservation> {
    this.observations++;
    const png = frames[this.host.actions.length % 2]!;
    const image = { window, geometry: "original", png, capturedAt: new Date().toISOString(),
      sha256: createHash("sha256").update(png).digest("hex") };
    this.host.sample(this, image);
    return image;
  }
  async execute(action: DesktopAction, geometry: string, signal: AbortSignal) {
    if (!this.armed || geometry !== "original") throw Error("Disarmed or wrong geometry");
    signal.throwIfAborted();
    this.host.actions.push(action);
    this.events.push("execute");
    if (this.host.hold) await delay(10_000, undefined, { signal });
  }
  async releaseAll() {
    this.events.push("release");
    this.armed = false;
    if (this.host.failRelease) throw Error("Native release failed");
  }
  async close() { this.events.push("close"); this.armed = false; }
}
class Host {
  sessions: Bridge[] = [];
  actions: DesktopAction[] = [];
  bindings: { target: DesktopWindow; budget: number }[] = [];
  windows = [window];
  hold = false;
  busy = false;
  failRelease = false;
  sample: (session: Bridge, image: DesktopObservation) => void = () => {};
  create = () => {
    const bridge = new Bridge(this);
    this.sessions.push(bridge);
    return bridge;
  };
  get last() { return this.sessions.at(-1)!; }
}

const prefix = path.join(os.tmpdir(), "window-coach-test-");
let root: string, host: Host, coach: GameCoach;
beforeEach(() => {
  root = mkdtempSync(prefix);
  host = new Host();
  coach = new GameCoach(root, host.create, () => host.busy);
});
afterEach(async () => {
  await coach.close();
  if (!path.resolve(root).startsWith(prefix)) throw Error("Unexpected test root");
  rmSync(root, { recursive: true, force: true });
});
async function select(profile = "") {
  const { game } = await coach.control({ action: "select", window: host.windows[0], profile });
  if (game.kind !== "window") throw Error("Expected window selection");
  return { gameKey: game.key, selection: game.selection };
}
const begin = { action: "start", text: "Learn the controls", attempts: 1, actions: 2, seconds: 10, permitted: true };
const wait = (condition: () => boolean) => vi.waitFor(() => expect(condition()).toBe(true), { interval: 10, timeout: 2500 });
const settled = () => wait(() => !coach.windowActive);

describe("desktop selection and local learning", () => {
  it("filters the host and untitled windows, then rejects a reused handle before binding", async () => {
    host.windows.push({ ...window, pid: process.pid }, { ...window, title: " " });
    expect(await coach.windows()).toEqual([window]);
    expect(host.last.events).toEqual(["close"]);
    const selected = await select();
    host.windows = [{ ...window, processStartedAt: "2026-01-02T12:00:00Z" }];
    await coach.control({ ...selected, ...begin });
    await settled();
    expect(coach.state()).toMatchObject({ phase: "assistance", activity: expect.stringContaining("changed") });
    await expect(coach.control({ action: "select", window })).rejects.toThrow("changed");
    expect(host.bindings).toEqual([]);
  });

  it("requires fresh selection, explicit permission, valid bounds and exclusive control", async () => {
    const first = await select(), fresh = await select();
    expect(fresh.gameKey).toBe(first.gameKey);
    expect(fresh.selection).not.toBe(first.selection);
    await expect(coach.control({ ...first, ...begin })).rejects.toThrow("selection");
    await expect(coach.control({ ...fresh, ...begin, gameKey: "dino" })).rejects.toThrow("selection");
    await expect(coach.control({ ...fresh, ...begin, permitted: false })).rejects.toThrow("allowed");
    await expect(coach.control({ ...fresh, action: "start", text: "Jump" })).rejects.toThrow("allowed");
    await expect(coach.control({ ...fresh, ...begin, actions: 501 })).rejects.toThrow("limits");
    await expect(coach.control({ ...fresh, ...begin, keys: ["F8"] })).rejects.toThrow("limits");
    host.busy = true;
    await expect(coach.control({ ...fresh, ...begin })).rejects.toThrow("disarm");
    expect(host.sessions).toHaveLength(2); // Selection only, never an input session.
    expect(host.bindings).toEqual([]);
    expect(coach.windowActive).toBe(false);
  });

  it("restores only the intended profile on restart without affecting Dino or advisor usage", async () => {
    await coach.control({ action: "instruct", text: "Jump later" });
    const dinoFile = path.join(root, "data", "coach", "dino.json");
    const dino = readFileSync(dinoFile);
    const first = await select("First world");
    const usage = coach.state().ai;
    await coach.control({ ...first, action: "instruct", text: "Use the arrow keys instead" });
    await coach.control({ ...first, action: "instruct", text: "Avoid Space" });
    await expect(coach.control({ ...first, action: "advise", provider: "openai" })).rejects.toThrow();
    expect(coach.state().ai.providers).toEqual(usage.providers);
    await select("Other world");
    expect(coach.state().knowledge).toEqual([]);
    await coach.close();
    host.windows = [{ ...window, handle: "202", pid: window.pid + 1, processStartedAt: "new instance" }];
    coach = new GameCoach(root, host.create);
    const restored = await select(" first   WORLD ");
    expect(restored.gameKey).toBe(first.gameKey);
    expect(coach.state().knowledge).toHaveLength(2);
    expect(coach.state().strategy).toContain("arrow keys");
    await expect(coach.control({ ...first, action: "reset" })).rejects.toThrow("selection");
    await coach.control({ ...restored, action: "reset" });
    expect(coach.state().knowledge).toEqual([]);
    await coach.control({ action: "select", window: null });
    expect(coach.state().strategy).toContain("-20 ms");
    expect(readFileSync(dinoFile)).toEqual(dino);
    expect(host.bindings).toHaveLength(0);
  });

  it("leaves a mismatched saved book untouched and refuses to arm it", async () => {
    const selected = await select();
    await coach.control({ ...selected, action: "instruct", text: "Avoid W" });
    await coach.control({ action: "select", window: null });
    const file = path.join(root, "data", "coach", "windows", selected.gameKey + ".json");
    const invalid = JSON.stringify({ key: "x".repeat(64) });
    writeFileSync(file, invalid);
    await expect(select()).rejects.toThrow("verify");
    expect(readFileSync(file, "utf8")).toBe(invalid);
    expect(coach.state().game.kind).toBe("dino");
    expect(host.bindings).toHaveLength(0);
  });
});

describe("window input lifecycle", () => {
  it("pauses in-flight input, gates preview, and requires a permitted resume with the original allowance", async () => {
    const selected = await select();
    host.hold = true;
    await coach.control({ ...selected, ...begin });
    await wait(() => host.actions.length === 1);
    expect(coach.preview(selected.gameKey, selected.selection)).toEqual(frames[0]);
    expect(coach.preview(selected.gameKey, "stale")).toBeUndefined();
    expect(coach.preview("dino", selected.selection)).toBeUndefined();
    await coach.control({ ...selected, action: "instruct", text: "Pause" });
    expect(coach.state().phase).toBe("paused");
    expect(host.last.events.slice(-2)).toEqual(["release", "close"]);
    expect(host.last.armed).toBe(false);
    await expect(coach.control({ action: "select", window: null })).rejects.toThrow("Stop");
    await expect(coach.control({ ...selected, action: "reset" })).rejects.toThrow("Stop");
    await expect(coach.control({ ...selected, action: "resume" })).rejects.toThrow("allowed");
    await coach.control({ ...selected, action: "instruct", text: "Use the arrow keys instead" });
    host.hold = false;
    await coach.control({ ...selected, action: "resume", permitted: true, actions: 500, seconds: 300 });
    await settled();
    expect(host.bindings[1]!.budget).toBeLessThan(host.bindings[0]!.budget);
    expect(host.actions).toMatchObject([{ keys: ["KeyD"] }, { keys: ["ArrowRight"] }]);
    expect(coach.state().results[0]).toMatchObject({ actions: 2, outcome: "limit" });
    expect(host.last.events.slice(-2)).toEqual(["release", "close"]);
  });

  it("honors emergency stop even with stale tokens and never replays interrupted input", async () => {
    const selected = await select();
    host.hold = true;
    await coach.control({ ...selected, ...begin, attempts: 4 });
    await wait(() => host.actions.length === 1);
    await coach.control({ action: "stop", selection: "stale", gameKey: "other" });
    expect(coach.state()).toMatchObject({ phase: "stopped", metrics: { actions: 1, savedProbes: 0 } });
    expect(host.last.events.slice(-2)).toEqual(["release", "close"]);
    expect(coach.windowActive).toBe(false);
    await expect(coach.control({ ...selected, action: "resume", permitted: true })).rejects.toThrow("paused");
    expect(host.bindings).toHaveLength(1);
  });

  it.each(["focus", "geometry"])("pauses on native %s loss without automatic recovery", async mode => {
    host.sample = (bridge, image) => {
      if (bridge.observations !== 2) return;
      if (mode === "geometry") image.geometry = "moved";
      else { bridge.armed = false; bridge.reason = "Target focus lost"; }
    };
    await coach.control({ ...await select(), ...begin, attempts: 3 });
    await wait(() => coach.state().phase === "paused");
    await delay(30);
    expect(host.actions).toEqual([]);
    expect(host.last.events).toEqual(["bind", "focus", "resume", "release", "close"]);
    expect(host.bindings).toHaveLength(1);
    await coach.control({ action: "stop" });
    expect(coach.state().results[0]).toMatchObject({ actions: 0, outcome: "stopped" });
  });

  it.each(["F8", "stale", "identity"])("rejects an unsafe observation for %s and cleans up", async mode => {
    host.sample = (bridge, image) => {
      if (bridge.observations !== 2) return;
      if (mode === "F8") { bridge.armed = false; bridge.reason = "F8 pressed"; }
      if (mode === "stale") image.capturedAt = new Date(Date.now() - 2000).toISOString();
      if (mode === "identity") image.window = { ...window, title: "Other window" };
    };
    await coach.control({ ...await select(), ...begin, attempts: 3 });
    await settled();
    expect(coach.state().phase).toBe(mode === "F8" ? "stopped" : "assistance");
    expect(coach.state().activity).toMatch(mode === "F8" ? /F8/ : mode === "stale" ? /stale/i : /changed/);
    expect(host.actions).toEqual([]);
    expect(host.bindings).toHaveLength(1);
    expect(host.last.events.slice(-2)).toEqual(["release", "close"]);
  });

  it("does not repeat an interrupted discrete input after focus loss", async () => {
    const selected = await select();
    host.sample = (bridge) => {
      if (bridge.observations === 3) throw Error("Target focus lost");
    };
    await coach.control({ ...selected, ...begin, text: "Press E", attempts: 3 });
    await settled();
    expect(host.actions).toHaveLength(1);
    expect(coach.state()).toMatchObject({ phase: "assistance", activity: expect.stringContaining("discrete") });
    await expect(coach.control({ ...selected, action: "resume", permitted: true })).rejects.toThrow("paused");
    expect(new WindowMemory(root, window).book.effects).toHaveLength(0);
  });

  it("never credits stale feedback as a completed experiment", async () => {
    host.sample = (bridge, image) => {
      if (bridge.observations === 3) image.capturedAt = new Date(Date.now() - 2000).toISOString();
    };
    await coach.control({ ...await select(), ...begin, attempts: 3 });
    await settled();
    expect(host.actions).toHaveLength(1);
    expect(coach.state().phase).toBe("assistance");
    const { book } = new WindowMemory(root, window);
    expect(book.effects).toHaveLength(0);
    expect(book.results).toMatchObject([{ actions: 1, outcome: "uncertain", evidence: [] }]);
  });

  it("surfaces unverified release and still shuts down the helper", async () => {
    host.failRelease = true;
    await coach.control({ ...await select(), ...begin, text: "Interact" });
    await settled();
    expect(host.last.events.slice(-2)).toEqual(["release", "close"]);
    expect(coach.state()).toMatchObject({ phase: "assistance", activity: expect.stringContaining("release") });
  });

  it("accounts for every bounded trial and reloads measured input effects without sending frames to AI", async () => {
    const selected = await select();
    const { providers } = coach.state().ai;
    await coach.control({ ...selected, ...begin, attempts: 2, actions: 1 });
    await settled();
    expect(host.bindings).toEqual([{ target: window, budget: 20_000 }]);
    expect(host.last.events.filter(e => e === "focus")).toHaveLength(1);
    expect(host.actions).toHaveLength(2);
    const book = new WindowMemory(root, window).book;
    expect(book.results).toHaveLength(2);
    expect(new Set(book.results.map(r => r.id)).size).toBe(2);
    for (const trial of book.results) {
      expect(trial).toMatchObject({ outcome: "limit", actions: 1, score: null });
      expect(trial.evidence).toHaveLength(1);
      expect(trial.evidence[0]!.before).not.toBe(trial.evidence[0]!.after);
    }
    expect(book.effects).toHaveLength(2);
    expect(book.effects[0]).toMatchObject({ response: true, key: "KeyD", tracked: "blue" });
    expect(coach.state().ai.providers).toEqual(providers);
    expect(host.last.events.slice(-2)).toEqual(["release", "close"]);
  });
});
