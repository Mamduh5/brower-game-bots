// Run the window agent against a web game in a separate headless browser, so the
// desktop, mouse and keyboard stay untouched. Build first, then:
//
//   node scripts/agent-live.mjs --url <game> --objective "<words>" --allow-paid
//   node scripts/agent-live.mjs --url <game> --objective "<words>" --manual
//
// --allow-paid uses the model and limits from .env.coach and costs money.
// --manual makes no API call: each step is written to <out>/turns/NNN/ and the
// script waits for response.json there. It exercises the whole pipeline with a
// person or another tool standing in for the model, and says nothing about how
// well a real model plays.
//
// While it runs, a file <out>/say.txt is delivered to the agent as a user
// message, and a file <out>/stop ends the run.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";
import { chromium } from "playwright";
import { emptyKnowledge, GameAgent } from "../packages/agent-player/dist/index.js";
import { RunJournal } from "../apps/bot-gui/dist/agent-journal.js";
import { VisionBrain } from "../apps/bot-gui/dist/agent-model.js";

const { values } = parseArgs({ options: {
  url: { type: "string" }, objective: { type: "string" }, out: { type: "string", default: "artifacts/agent-live" },
  minutes: { type: "string", default: "8" }, manual: { type: "boolean" }, "allow-paid": { type: "boolean" }
} });
if (!values.url || !values.objective || !(values.manual || values["allow-paid"]))
  throw Error("Give --url, --objective and either --manual (no API calls) or --allow-paid (uses .env.coach).");

const root = path.resolve(import.meta.dirname, "..");
const out = path.resolve(values.out);
mkdirSync(path.join(out, "turns"), { recursive: true });
const knowledgeFile = path.join(out, "knowledge.json");
const knowledge = existsSync(knowledgeFile) ? JSON.parse(readFileSync(knowledgeFile, "utf8")) : emptyKnowledge();

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1211, height: 908 } });
await page.goto(values.url, { waitUntil: "load" });
await page.waitForTimeout(3000);

const window = async () => ({ handle: "1", pid: 1, processStartedAt: "0", processName: "headless-test", title: await page.title(),
  dpi: 96, bounds: { x: 0, y: 0, width: 1211, height: 908 } });
const point = p => [p.x * 1210, p.y * 907];
let armed = false;
const held = { keys: new Set(), buttons: new Set() };
/** The same interface the Windows helper implements, backed by one page. */
const session = {
  async listWindows() { return [await window()]; },
  async bind() {}, async focus() {},
  async resume() { armed = true; },
  async pause() { armed = false; },
  async health() { return { armed, reason: armed ? null : "Paused", heldKeys: [...held.keys], heldButtons: [...held.buttons] }; },
  async observe() {
    const png = await page.screenshot();
    return { window: await window(), geometry: "page", png, capturedAt: new Date().toISOString(), sha256: createHash("sha256").update(png).digest("hex") };
  },
  async execute(action, _geometry, signal) {
    signal.throwIfAborted();
    if (!armed) throw Error("Input is not armed");
    const wait = ms => delay(ms, undefined, { signal });
    switch (action.kind) {
      case "move": return page.mouse.move(...point(action.point));
      case "click":
        await page.mouse.move(...point(action.point)); await page.mouse.down({ button: action.button });
        await wait(action.durationMs); return page.mouse.up({ button: action.button });
      case "drag":
        await page.mouse.move(...point(action.from)); await page.mouse.down({ button: action.button });
        await page.mouse.move(...point(action.to), { steps: 20 }); return page.mouse.up({ button: action.button });
      case "hold":
        for (const key of action.keys) await page.keyboard.down(key);
        try { await wait(action.durationMs); } finally { for (const key of action.keys) await page.keyboard.up(key); }
        return;
      case "scroll": return page.mouse.wheel(0, -action.ticks * 100);
      case "wait": return wait(action.durationMs);
      default: throw Error("Not supported in the headless page: " + action.kind);
    }
  },
  async releaseAll() {}, async close() {}
};

let turns = 0;
const manual = { async ask(request, signal) {
  const directory = path.join(out, "turns", String(++turns).padStart(3, "0"));
  rmSync(directory, { recursive: true, force: true });
  mkdirSync(directory, { recursive: true });
  request.images.forEach((image, i) => writeFileSync(path.join(directory, i === request.images.length - 1 ? "current.png" : "previous.png"), image.png));
  writeFileSync(path.join(directory, "prompt.txt"), request.prompt);
  if (turns === 1) writeFileSync(path.join(out, "instructions.txt"), request.instructions);
  console.log("WAITING", directory);
  const started = performance.now();
  const reply = path.join(directory, "response.json");
  while (true) {
    await delay(200, undefined, { signal });
    if (!existsSync(reply)) continue;
    try { return { value: JSON.parse(readFileSync(reply, "utf8")), usd: 0, ms: Math.round(performance.now() - started) }; }
    catch { /* Still being written. */ }
  }
} };
const brain = values.manual ? manual : new VisionBrain(root);

const journal = new RunJournal(out);
const agent = new GameAgent({
  session, window: await window(), objective: values.objective, knowledge, brain, journal, minutes: Number(values.minutes),
  save: () => writeFileSync(knowledgeFile, JSON.stringify(knowledge, null, 1))
});
console.log("Evidence", path.join(out, "artifacts", "agent", journal.run, "report.html"));

let printed = 0;
const watch = setInterval(() => {
  const say = path.join(out, "say.txt");
  if (existsSync(say)) {
    const text = readFileSync(say, "utf8").trim();
    rmSync(say);
    if (text) { agent.hear(text); agent.resume(); console.log("YOU", text); }
  }
  if (existsSync(path.join(out, "stop"))) { rmSync(path.join(out, "stop")); void agent.stop(); }
  for (const line of agent.transcript.slice(printed)) if (line.from === "bot") console.log("BOT", line.text);
  printed = agent.transcript.length;
}, 250);

const result = await agent.run();
clearInterval(watch);
writeFileSync(path.join(out, "final.png"), await page.screenshot());
console.log("RESULT", JSON.stringify({ ...result, calls: agent.calls, usd: agent.usd, inputSteps: agent.actions }));
await browser.close();
