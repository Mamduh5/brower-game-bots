import { createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import type { DesktopAction, DesktopObservation, DesktopSession, DesktopWindow } from "@game-bots/environment-sdk";
import { PNG } from "pngjs";
import { describe, expect, it } from "vitest";
import { BrainError, GameAgent, pageArea, samePage, type Brain, type BrainRequest } from "../src/agent/game-agent.js";
import { emptyKnowledge, type Knowledge } from "../src/agent/knowledge.js";
import { compileAction, gameKey, Turn } from "../src/agent/protocol.js";

const window: DesktopWindow = {
  handle: "7", pid: 4321, processStartedAt: "1", processName: "chrome", title: "Bridge Run - Google Chrome",
  dpi: 96, bounds: { x: 0, y: 0, width: 400, height: 400 }
};
const content = { x: 0, y: 0.2, width: 1, height: 0.8 };
const W = 400, H = 400;

/** A tiny game drawn from scratch: a menu with a button, then a lane with a falling hazard. */
class World implements DesktopSession {
  screen: "menu" | "play" = "menu";
  armed = false;
  reason: string | null = null;
  title = window.title;
  player = 0.5;
  hazard = { x: 0.5, y: 0.25 };
  inputs: DesktopAction[] = [];
  observations = 0;
  closed = false;

  async listWindows() { return [window]; }
  async bind() {}
  async focus() {}
  async resume() { if (this.reason && /F8/.test(this.reason)) throw Error("F8 emergency stop is latched"); this.armed = true; this.reason = null; }
  async pause() { this.armed = false; }
  async health() { return { armed: this.armed, reason: this.reason, heldKeys: [], heldButtons: [] }; }
  async contentArea() { return content; }
  async releaseAll() {}
  async close() { this.closed = true; }
  async observe(): Promise<DesktopObservation> {
    this.observations++;
    const image = new PNG({ width: W, height: H });
    const fill = (x: number, y: number, w: number, h: number, c: number[]) => {
      for (let py = Math.max(0, y); py < Math.min(H, y + h); py++) for (let px = Math.max(0, x); px < Math.min(W, x + w); px++) {
        const i = (py * W + px) * 4;
        image.data[i] = c[0]!; image.data[i + 1] = c[1]!; image.data[i + 2] = c[2]!; image.data[i + 3] = 255;
      }
    };
    fill(0, 0, W, H, [30, 30, 40]);
    fill(0, 0, W, 80, [200, 200, 200]); // browser chrome, outside the page
    if (this.screen === "menu") fill(120, 220, 160, 40, [240, 140, 20]);
    else {
      fill(Math.round(this.player * W) - 12, 350, 24, 24, [30, 90, 240]);
      fill(Math.round(this.hazard.x * W) - 12, Math.round(this.hazard.y * H), 24, 24, [230, 30, 30]);
    }
    const png = PNG.sync.write(image);
    return { window: { ...window, title: this.title }, geometry: "g", png, capturedAt: new Date().toISOString(), sha256: createHash("sha256").update(png).digest("hex") };
  }
  async execute(action: DesktopAction, _geometry: string, signal: AbortSignal) {
    signal.throwIfAborted();
    if (!this.armed) throw Error(this.reason ?? "Input is not armed");
    this.inputs.push(action);
    if (action.kind === "click" && this.screen === "menu") {
      const { x, y } = action.point;
      if (x > 0.3 && x < 0.7 && y * H >= 220 && y * H <= 260) this.screen = "play";
    }
    if (action.kind === "move" && this.screen === "play") this.player = action.point.x;
  }
}

const nothing = { mode: "keep", description: "", region: { x1: 0, y1: 0, x2: 0, y2: 0 }, player: { x: 0, y: 0 }, targets: [], control: "pointer", left_key: "", right_key: "", key: "", seconds: 0 } as const;
type Reply = Partial<Omit<Turn, "actions" | "reflex">> & { actions?: Partial<Turn["actions"][number]>[]; reflex?: object };
const turn = (reply: Reply = {}) => ({
  scene: "", assessment: "none", assessment_note: "", plan: "", wait_ms: 0, status: "continue", say: "", remember: [], reusable_step: "",
  ...reply,
  reflex: reply.reflex ?? nothing,
  actions: (reply.actions ?? []).map(a => ({ kind: "click", x: 0, y: 0, x2: 0, y2: 0, key: "", ms: 0, amount: 0, label: "", ...a }))
});
// The button sits at x 500 of 1000 and, within the page area, at y 500.
const startButton = { kind: "click" as const, x: 500, y: 500, label: "start" };

function brain(script: (request: BrainRequest, call: number) => unknown): Brain & { requests: BrainRequest[] } {
  const requests: BrainRequest[] = [];
  return { requests, async ask(request) {
    requests.push(request);
    return { value: await script(request, requests.length), usd: 0.001, ms: 1 };
  } };
}
function agent(world: World, mind: Brain, knowledge: Knowledge = emptyKnowledge(), objective = "Start the game", journal: Record<string, unknown>[] = []) {
  return new GameAgent({ session: world, window, objective, knowledge, brain: mind, save: () => {}, journal: { record: e => { journal.push(e); } } });
}
async function until(condition: () => boolean, ms = 4000) {
  const end = Date.now() + ms;
  while (!condition()) { if (Date.now() > end) throw Error("Condition not reached"); await delay(20); }
}

describe("instruction-guided game agent", { timeout: 20_000 }, () => {
  it("looks, clicks, checks the result, remembers, and completes only after a second look", async () => {
    const world = new World(), knowledge = emptyKnowledge();
    const mind = brain((_, call) => call === 1
      ? turn({ scene: "Menu with a start button", actions: [startButton], reusable_step: "Press start" })
      : turn({ assessment: "worked", status: "done", say: "The game started.", remember: ["The orange button starts the game."] }));
    const run = await agent(world, mind, knowledge).run();
    expect(run.outcome).toBe("complete");
    expect(mind.requests).toHaveLength(3);
    expect(world.screen).toBe("play");
    expect(knowledge.notes.map(n => n.text)).toEqual(["The orange button starts the game."]);
    expect(knowledge.steps.map(s => s.name)).toEqual(["Press start"]);
    // Only the page is sent and clicked: the browser strip above it is cut away.
    expect(mind.requests[0]!.images[0]).toMatchObject({ width: 400, height: 320 });
    expect(world.inputs[0]).toMatchObject({ kind: "click", point: { x: 0.5, y: expect.closeTo(0.6) } });
    expect(world.closed).toBe(true);

    // The same screen and objective need no model call to get past the menu.
    const again = new World();
    const second = brain((_, call) => turn({ assessment: call === 1 ? "worked" : "none", status: "done" }));
    expect((await agent(again, second, knowledge).run()).outcome).toBe("complete");
    expect(again.screen).toBe("play");
    expect(second.requests).toHaveLength(2);
    expect(knowledge.steps[0]!.uses).toBe(1);
  });

  it("does not replay a remembered step for a different objective", async () => {
    const knowledge = emptyKnowledge();
    await agent(new World(), brain((_, c) => c === 1 ? turn({ actions: [startButton], reusable_step: "Press start" }) : turn({ assessment: "worked", status: "done" })), knowledge).run();
    const world = new World();
    await agent(world, brain(() => turn({ status: "done" })), knowledge, "Read the menu and tell me what it says").run();
    expect(world.screen).toBe("menu");
  });

  it("holds back input when the user speaks while the model is thinking, and passes the words on unchanged", async () => {
    const world = new World();
    let release!: () => void;
    const held = new Promise<void>(resolve => release = resolve);
    const mind = brain(async (_, call) => {
      if (call === 1) { await held; return turn({ actions: [startButton] }); }
      return turn({ status: "ask", say: "ได้เลย" });
    });
    const playing = agent(world, mind);
    const run = playing.run();
    await until(() => mind.requests.length === 1);
    playing.hear("อย่าเพิ่งกดเริ่ม ดูเมนูอัปเกรดก่อน");
    release();
    await until(() => playing.phase === "paused");
    expect(world.inputs).toEqual([]);
    expect(mind.requests[1]!.prompt).toContain("อย่าเพิ่งกดเริ่ม ดูเมนูอัปเกรดก่อน");
    expect(mind.requests[1]!.prompt).toContain("NEW");
    expect(playing.transcript.at(-1)).toMatchObject({ from: "bot", text: "ได้เลย" });
    await playing.stop();
    expect((await run).outcome).toBe("stopped");
  });

  it("pauses when the game loses focus and continues with a fresh look after resume", async () => {
    const world = new World();
    const mind = brain((_, call) => {
      if (call === 1) { world.armed = false; world.reason = "Target focus lost"; return turn({ actions: [startButton] }); }
      return turn({ status: "done" });
    });
    const playing = agent(world, mind);
    const run = playing.run();
    await until(() => playing.phase === "paused");
    expect(world.inputs).toEqual([]);
    expect(playing.reason).toContain("no longer in front");
    playing.resume();
    expect((await run).outcome).toBe("complete");
  });

  it("ends at once on the F8 emergency stop", async () => {
    const world = new World();
    const playing = agent(world, brain(() => { world.armed = false; world.reason = "F8 emergency stop"; return turn({ actions: [startButton] }); }));
    expect(await playing.run()).toEqual({ outcome: "stopped", reason: "F8 emergency stop." });
    expect(world.inputs).toEqual([]);
  });

  it("asks before touching a window whose page changed", async () => {
    const world = new World();
    const playing = agent(world, brain(() => { world.title = "My bank account - Google Chrome"; return turn({ actions: [startButton] }); }));
    const run = playing.run();
    await until(() => playing.phase === "paused");
    expect(world.inputs).toEqual([]);
    expect(playing.reason).toContain("title changed");
    await playing.stop();
    await run;
  });

  it("skips a click whose target changed while the model was thinking", async () => {
    const world = new World(), journal: Record<string, unknown>[] = [];
    const mind = brain((_, call) => {
      if (call === 1) { world.screen = "play"; return turn({ actions: [startButton] }); }
      return turn({ status: "done" });
    });
    await agent(world, mind, emptyKnowledge(), "Start", journal).run();
    expect(world.inputs.filter(i => i.kind === "click")).toEqual([]);
    expect(mind.requests[1]!.prompt).toContain("click was skipped");
    expect(journal.some(e => e.type === "skipped")).toBe(true);
  });

  it("hands the model's memo back, so it can use what has scrolled out of view", async () => {
    const world = new World();
    const mind = brain((_, call) => call === 1 ? turn({ memo: "Rifle 160 coins" }) : turn({ status: "done" }));
    await agent(world, mind, emptyKnowledge(), "List the weapons").run();
    expect(mind.requests[0]!.prompt).not.toContain("memo from earlier");
    expect(mind.requests[2]!.prompt).toContain("Rifle 160 coins");
  });

  it("runs a model-described reflex locally while waiting, without extra calls", async () => {
    const world = new World();
    world.screen = "play";
    world.hazard = { x: 0.5, y: 0.6 };
    const knowledge = emptyKnowledge();
    // Page coordinates: the player is at y (362-80)/320 = 880, the hazard near (500, 530).
    const reflex = { mode: "steer", description: "dodge red", region: { x1: 0, y1: 0, x2: 1000, y2: 1000 }, player: { x: 500, y: 880 },
      targets: [{ x: 500, y: 540, role: "avoid", name: "red block" }], control: "pointer", left_key: "", right_key: "", key: "", seconds: 30 };
    const mind = brain((_, call) => call === 1 ? turn({ reflex, wait_ms: 5000 }) : turn({ assessment: "worked", status: "done" }));
    await agent(world, mind, knowledge).run();
    expect(Math.abs(world.player - world.hazard.x)).toBeGreaterThan(0.07);
    expect(world.inputs.length).toBeGreaterThan(0);
    expect(mind.requests).toHaveLength(3);
    expect(mind.requests[1]!.prompt).toContain('Reflex "dodge red" ran');
    expect(knowledge.reflex).toMatchObject({ description: "dodge red", type: "steer" });
  });

  it("asks for help when nothing on screen reacts", async () => {
    const world = new World();
    const mind = brain(() => turn({ actions: [{ kind: "click", x: 10, y: 10 }] }));
    const playing = agent(world, mind);
    const run = playing.run();
    await until(() => playing.phase === "paused", 15_000);
    expect(playing.reason).toContain("has not reacted");
    expect(mind.requests.length).toBeLessThan(11);
    expect(mind.requests.at(-1)!.prompt).toContain("Try something clearly different");
    await playing.stop();
    await run;
  }, 20_000);

  it("retries a passing provider fault and stops at a spending limit with the reason", async () => {
    const world = new World();
    const playing = agent(world, { async ask() { throw new BrainError("This run reached its AI spending limit of $0.5.", false, true); } });
    expect(await playing.run()).toEqual({ outcome: "assistance", reason: "This run reached its AI spending limit of $0.5." });
    let calls = 0;
    const flaky = agent(new World(), { async ask() {
      if (++calls === 1) throw new BrainError("Google AI returned HTTP 503.", true);
      return { value: turn({ status: "done" }), usd: 0, ms: 1 };
    } });
    expect((await flaky.run()).outcome).toBe("complete");
    expect(calls).toBe(3);
  }, 20_000);
});

describe("agent input bounds", () => {
  it("refuses keys that leave the game and keeps the pointer inside the page", () => {
    expect(gameKey("a")).toBe("KeyA");
    expect(gameKey("Arrow Left")).toBe("ArrowLeft");
    expect(gameKey(" ")).toBe("Space");
    for (const key of ["ctrl", "control", "alt", "f5", "F11", "meta", "win"]) expect(gameKey(key)).toBeNull();
    const parsed = Turn.parse(turn({ actions: [{ kind: "key", key: "Control+w" }, { kind: "click", x: -500, y: 9000 }] }));
    expect(compileAction(parsed.actions[0]!, content)).toBeNull();
    expect(compileAction(parsed.actions[1]!, content)).toEqual([{ kind: "click", point: { x: 0, y: 1 }, button: "left", durationMs: 60 }]);
    const top = compileAction({ ...parsed.actions[1]!, y: 0 }, content)!;
    expect(top[0]).toMatchObject({ point: { y: 0.2 } });
  });

  it("recognises the same page through counters and browser suffixes only", () => {
    expect(samePage("(3) Bridge Run - Google Chrome", "Bridge Run - 1,250 pts - Microsoft Edge")).toBe(true);
    expect(samePage("หน่วยรบผ่าสะพาน — เกม - Google Chrome", "หน่วยรบผ่าสะพาน — เกม - Google Chrome")).toBe(true);
    expect(samePage("Bridge Run - Google Chrome", "Gmail - Google Chrome")).toBe(false);
    expect(pageArea({ ...window, dpi: 96, bounds: { ...window.bounds, height: 1000 } })).toMatchObject({ y: 0.145 });
    expect(pageArea({ ...window, processName: "Godot" })).toEqual({ x: 0, y: 0, width: 1, height: 1 });
  });
});
