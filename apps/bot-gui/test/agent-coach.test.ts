import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { BrainError, type BrainRequest } from "@game-bots/agent-player";
import type { DesktopAction, DesktopObservation, DesktopSession, DesktopWindow } from "@game-bots/environment-sdk";
import { PNG } from "pngjs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { RunJournal } from "../src/agent-journal.js";
import { agentSettings, decodeResponse, VisionBrain } from "../src/agent-model.js";
import { ledgerFile, readLedger } from "../src/coach-budget.js";
import { GameCoach } from "../src/game-coach.js";

const window: DesktopWindow = {
  handle: "101", pid: process.pid + 1, title: "Lane Game - Google Chrome", processName: "chrome",
  processStartedAt: "1", dpi: 96, bounds: { x: 0, y: 0, width: 100, height: 100 }
};
const png = (() => {
  const image = new PNG({ width: 100, height: 100 });
  image.data.fill(Buffer.from([64, 64, 64, 255]));
  return PNG.sync.write(image);
})();

class Bridge implements DesktopSession {
  armed = false;
  constructor(readonly host: Host) {}
  async listWindows() { return this.host.windows; }
  async bind() {}
  async focus() {}
  async resume() { this.armed = true; }
  async pause() { this.armed = false; }
  async health() { return { armed: this.armed, reason: null, heldKeys: [], heldButtons: [] }; }
  async observe(): Promise<DesktopObservation> {
    return { window: this.host.windows[0]!, geometry: "g", png, capturedAt: new Date().toISOString(), sha256: createHash("sha256").update(png).digest("hex") };
  }
  async execute(action: DesktopAction) { if (!this.armed) throw Error("Input is not armed"); this.host.actions.push(action); }
  async releaseAll() {}
  async close() { this.armed = false; }
}
class Host { windows = [window]; actions: DesktopAction[] = []; create = () => new Bridge(this); }

const reflex = { mode: "keep", description: "", region: { x1: 0, y1: 0, x2: 0, y2: 0 }, player: { x: 0, y: 0 }, targets: [], control: "pointer", left_key: "", right_key: "", key: "", seconds: 0 };
const turn = (extra: object = {}) => ({ scene: "A menu", assessment: "none", assessment_note: "", plan: "Open it", actions: [], reflex,
  wait_ms: 0, status: "continue", say: "", remember: [], ...extra });
const press = { kind: "click", x: 500, y: 500, x2: 0, y2: 0, key: "", ms: 0, amount: 0, label: "menu" };

let root: string, host: Host, coach: GameCoach, requests: BrainRequest[], script: (request: BrainRequest) => unknown;
const make = () => new GameCoach(root, host.create, () => false, () => ({ async ask(request) {
  requests.push(request);
  return { value: await script(request), usd: 0.002, ms: 1 };
} }));
beforeEach(() => {
  root = mkdtempSync(path.join(os.tmpdir(), "agent-coach-test-"));
  host = new Host(); requests = []; script = () => turn({ status: "done" });
  coach = make();
});
afterEach(async () => { await coach.close(); rmSync(root, { recursive: true, force: true }); });

const select = async () => (await coach.control({ action: "select", window: host.windows[0]! })) as any;
const send = async (action: string, extra: object = {}) => {
  const state = coach.state() as any;
  return (await coach.control({ action, gameKey: state.game.key, selection: state.game.selection, ...extra })) as any;
};
async function settled(phase: string) {
  for (let i = 0; i < 400; i++) {
    const state = coach.state() as any;
    if (state.phase === phase && !state.message.startsWith("Thinking")) return state;
    await delay(20);
  }
  throw Error("Still " + (coach.state() as any).phase);
}

describe("window agent in the coach", { timeout: 20_000 }, () => {
  it("needs a configured key before it touches a window", async () => {
    coach = new GameCoach(root, host.create);
    const state = await select();
    expect(state.brain.problem).toContain("API key");
    await expect(send("start", { text: "Play", permitted: true })).rejects.toThrow("API key");
    expect(host.actions).toEqual([]);
  });

  it("requires permission, records the run with evidence and keeps learning across restarts and title changes", async () => {
    await select();
    await expect(send("start", { text: "Open the menu" })).rejects.toThrow("automation is allowed");
    let calls = 0;
    script = () => ++calls === 1 ? turn({ actions: [press], remember: ["The grey square opens the menu."] }) : turn({ status: "done", say: "Done." });
    await send("start", { text: "ช่วยเปิดเมนูให้หน่อย", permitted: true });
    const done = await settled("complete");
    expect(done.results[0]).toMatchObject({ outcome: "complete", calls: 3, actions: 1, objective: "ช่วยเปิดเมนูให้หน่อย" });
    expect(done.conversation.map((l: any) => l.text)).toEqual(["ช่วยเปิดเมนูให้หน่อย", "Done."]);
    const report = RunJournal.read(root, done.report, "report.html")!.toString();
    expect(report).toContain("What the model was told");
    expect(report).toContain("frames/0000.png");
    expect(RunJournal.read(root, done.report, "frames/0000.png")).toBeDefined();
    expect(RunJournal.read(root, done.report, "../../../.env.coach")).toBeUndefined();

    await coach.close();
    host.windows = [{ ...window, handle: "555", pid: window.pid + 9, title: "(2) Lane Game - Google Chrome" }];
    coach = make();
    const again = await select();
    expect(again.game.key).toBe(done.game.key);
    expect(again.knowledge.map((k: any) => k.detail)).toContain("The grey square opens the menu.");
    expect(again.results).toHaveLength(1);
    requests = [];
    script = () => turn({ status: "done" });
    await send("start", { text: "Open it again", permitted: true });
    await settled("complete");
    expect(requests[0]!.prompt).toContain("The grey square opens the menu.");
  });

  it("plays independently without ever building a provider, and says what is missing", async () => {
    await select();
    await expect(send("start", { text: "Play", permitted: true, mode: "independent" })).rejects.toThrow("Nothing has been learned");
    script = () => turn({ status: "done", screen: { name: "grey", kind: "menu", anchors: [], advance: { x: 0, y: 0 }, options: [] } });
    await send("start", { text: "Play", permitted: true, mode: "learn" });
    await settled("complete");
    expect((coach.state() as any).mode).toBe("learn");
    const asked = requests.length;
    await send("instruct", { text: "what did you learn?", mode: "independent" });
    expect((coach.state() as any).conversation.at(-1).text).toContain("Independent mode cannot read messages");
    expect(requests).toHaveLength(asked);
  });

  it("answers messages between runs without any input, and saves what they teach", async () => {
    await select();
    script = () => ({ say: "I will keep the rifle.", remember: ["The user wants to keep the rifle."] });
    await send("instruct", { text: "please don't swap away from the rifle even if a crate offers it" });
    const state = await settled("idle");
    expect(requests[0]!.name).toBe("reply");
    expect(requests[0]!.images).toEqual([]);
    expect(state.conversation.at(-1)).toMatchObject({ from: "bot", text: "I will keep the rifle." });
    expect(state.knowledge[0]).toMatchObject({ source: "from you", detail: "The user wants to keep the rifle." });
    expect(host.actions).toEqual([]);
    const removed = await send("forget", { id: state.knowledge[0].id });
    expect(removed.knowledge).toEqual([]);
  });

  it("carries a new message into a paused run, and stops on a plain stop in either language", async () => {
    await select();
    script = () => turn({ status: "ask", say: "Which weapon?" });
    await send("start", { text: "Play well", permitted: true });
    await settled("paused");
    script = () => turn({ status: "ask", say: "OK" });
    await send("instruct", { text: "the left one, it spreads", permitted: true });
    for (let i = 0; i < 200 && requests.length < 2; i++) await delay(20);
    expect(requests[1]!.prompt).toContain("the left one, it spreads");
    expect(requests[1]!.prompt).toContain("You: Which weapon?");
    await send("instruct", { text: "หยุดครับ" });
    expect((coach.state() as any).phase).toBe("stopped");
  });
});

describe("agent model access", () => {
  const env = (extra = "") => writeFileSync(path.join(root, ".env.coach"),
    "COACH_GOOGLE_API_KEY=google-secret-key\nCOACH_OPENAI_API_KEY=openai-secret-key\n" + extra);
  const request: BrainRequest = { name: "turn", instructions: "Play.", prompt: "Look.", images: [{ label: "Current screenshot:", png, width: 100, height: 100 }], schema: { type: "object" } };
  const google = (text: string, status = 200) => new Response(status === 200 ? JSON.stringify({
    candidates: [{ finishReason: "STOP", content: { parts: [{ text: "ignored", thought: true }, { text }] } }],
    usageMetadata: { promptTokenCount: 2000, candidatesTokenCount: 100, thoughtsTokenCount: 200, totalTokenCount: 2300 }
  }) : text, { status });

  it("is unavailable without keys and follows the chosen provider", () => {
    expect(agentSettings(root).problem).toContain("Add a Google or OpenAI API key");
    env("COACH_GOOGLE_ENABLED=false\n");
    expect(agentSettings(root)).toMatchObject({ provider: "openai", model: "gpt-6.1-terra", problem: "" });
    env("COACH_AGENT_PROVIDER=google\nCOACH_GOOGLE_ENABLED=false\n");
    expect(agentSettings(root).problem).toContain("COACH_GOOGLE_ENABLED=true");
    env("COACH_AGENT_GOOGLE_MODEL=gemini-unpriced\n");
    expect(agentSettings(root).problem).toContain("Unsupported agent model");
  });

  it("sends the screenshot and schema to Gemini or OpenAI and records real usage", async () => {
    env();
    const sent: { url: string; body: any; headers: any }[] = [];
    const brain = new VisionBrain(root, (async (url: string, init: RequestInit) => {
      sent.push({ url, body: JSON.parse(init.body as string), headers: init.headers });
      return google('{"ok":true}');
    }) as typeof fetch);
    const answer = await brain.ask(request, new AbortController().signal);
    expect(answer.value).toEqual({ ok: true });
    expect(sent[0]!.url).toContain("gemini-3.8-flash:generateContent");
    expect(sent[0]!.body.generationConfig).toMatchObject({ responseJsonSchema: { type: "object" }, thinkingConfig: { thinkingLevel: "LOW" } });
    expect(sent[0]!.body.contents[0].parts.at(-1).inlineData.data).toBe(png.toString("base64"));
    expect(sent[0]!.url).not.toContain("secret");
    const month = readLedger(ledgerFile(root, "google"));
    expect(month).toMatchObject({ calls: 1, unconfirmed: 0, inputTokens: 2000, outputTokens: 300, micros: Math.ceil(2000 * 1.875 + 300 * 7.5) });
    expect(answer.usd).toBeCloseTo(month.micros / 1e6);

    env("COACH_AGENT_PROVIDER=openai\n");
    const openai = new VisionBrain(root, (async (url: string, init: RequestInit) => {
      sent.push({ url, body: JSON.parse(init.body as string), headers: init.headers });
      return new Response(JSON.stringify({ status: "completed", output: [{ type: "reasoning" }, { type: "message", content: [{ type: "output_text", text: '{"ok":1}' }] }], usage: { input_tokens: 1000, output_tokens: 100 } }));
    }) as typeof fetch);
    expect((await openai.ask(request, new AbortController().signal)).value).toEqual({ ok: 1 });
    expect(sent[1]!.body).toMatchObject({ model: "gpt-6.1-terra", store: false, text: { format: { strict: true } } });
    expect(sent[1]!.body.input[0].content.at(-1)).toMatchObject({ type: "input_image", detail: "high" });
  });

  it("enforces run and monthly limits before any request", async () => {
    let requested = 0;
    const answer = (async () => { requested++; return google('{}'); }) as typeof fetch;
    env("COACH_AGENT_SESSION_CALLS=1\n");
    const once = new VisionBrain(root, answer);
    await once.ask(request, new AbortController().signal);
    await expect(once.ask(request, new AbortController().signal)).rejects.toMatchObject({ spent: true });
    env("COACH_AGENT_SESSION_USD=0.001\n");
    await expect(new VisionBrain(root, answer).ask(request, new AbortController().signal)).rejects.toThrow("spending limit");
    env("COACH_GOOGLE_MONTH_USD=0.01\n");
    await expect(new VisionBrain(root, answer).ask(request, new AbortController().signal)).rejects.toThrow("monthly");
    expect(requested).toBe(1);
  });

  it("explains provider failures without leaking the key, and keeps the charge when the outcome is unknown", async () => {
    env();
    const rejected = new VisionBrain(root, (async () => google(JSON.stringify({ error: { status: "INVALID_ARGUMENT", message: "Bad key google-secret-key" } }), 400)) as typeof fetch);
    const failure = await rejected.ask(request, new AbortController().signal).catch(e => e as BrainError);
    expect(failure.message).toContain("HTTP 400");
    expect(failure.message).toContain("INVALID_ARGUMENT");
    expect(failure.message).not.toContain("google-secret-key");
    expect(readLedger(ledgerFile(root, "google"))).toMatchObject({ micros: 1, unconfirmed: 0 });

    const lost = new VisionBrain(root, (async () => { throw Error("socket closed google-secret-key"); }) as typeof fetch);
    await expect(lost.ask(request, new AbortController().signal)).rejects.toThrow("Could not reach");
    const month = readLedger(ledgerFile(root, "google"));
    expect(month.unconfirmed).toBe(1);
    expect(month.micros).toBeGreaterThan(10_000);
    expect(readFileSync(ledgerFile(root, "google"), "utf8")).not.toContain("secret");
  });

  it("treats cut-off replies as a passing fault", () => {
    expect(() => decodeResponse("google", { candidates: [{ finishReason: "MAX_TOKENS", content: { parts: [{ text: "{" }] } }] })).toThrow("incomplete (MAX_TOKENS)");
    expect(() => decodeResponse("openai", { status: "incomplete", incomplete_details: { reason: "max_output_tokens" } })).toThrow("max_output_tokens");
  });
});
