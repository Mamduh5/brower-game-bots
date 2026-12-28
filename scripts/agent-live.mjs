// Run the window agent against a web game in a separate headless browser, so the
// desktop, mouse and keyboard stay untouched. Build first, then:
//
//   node scripts/agent-live.mjs --url <game> --objective "<words>" --allow-paid
//   node scripts/agent-live.mjs --url <game> --objective "<words>" --manual
//   node scripts/agent-live.mjs --url <game> --objective "<words>" --mode independent
//
// --mode learn|adaptive|independent sets how much the model is used (default
// adaptive). --wins stops after that many stage clears. Runs sharing one --out
// share what was learned (<out>/knowledge.json). An independent run refuses all
// network requests from this process, so "no API calls" is enforced and counted.
//
// --allow-paid uses the model and limits from .env.coach and costs money.
// --provider and --model pick another configured model for this run, and
// --budget-usd caps this month's recorded spending across both providers.
// --manual makes no API call: each step is written to <out>/turns/NNN/ and the
// script waits for response.json there. It exercises the whole pipeline with a
// person or another tool standing in for the model, and says nothing about how
// well a real model plays.
//
// --grab-delay <ms> slows the pilot's pictures to what the Windows helper manages.
//
// While it runs, a file <out>/say.txt is delivered to the agent as a user
// message, and a file <out>/stop ends the run.
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";
import { chromium } from "playwright";
import { decodeFrame, emptyKnowledge, GameAgent, viewOf } from "../packages/agent-player/dist/index.js";
import { lessonBook } from "../apps/bot-gui/dist/lesson-book.js";
import { RunJournal } from "../apps/bot-gui/dist/agent-journal.js";
import { VisionBrain } from "../apps/bot-gui/dist/agent-model.js";
import { ledgerFile, readLedger, usd } from "../apps/bot-gui/dist/coach-budget.js";

const { values } = parseArgs({ options: {
  url: { type: "string" }, objective: { type: "string" }, out: { type: "string", default: "artifacts/agent-live" },
  minutes: { type: "string", default: "8" }, manual: { type: "boolean" }, "allow-paid": { type: "boolean" },
  provider: { type: "string" }, model: { type: "string" }, "budget-usd": { type: "string" },
  mode: { type: "string", default: "adaptive" }, wins: { type: "string" },
  // The size of the page area on screen, and the browser's zoom within it.
  viewport: { type: "string", default: "1536x720" }, zoom: { type: "string", default: "1" },
  // A folder for the game's own saved progress. Without it every run starts a new game.
  profile: { type: "string" },
  // A pattern with one group, read from the page's text for the developer's measurements
  // (a score or a size). The agent never sees it. May be given more than once.
  watch: { type: "string", multiple: true },
  // Milliseconds added to every fast picture, to play as slowly as the real Windows capture does.
  "grab-delay": { type: "string", default: "0" }
} });
const zoom = Number(values.zoom);
// Zooming in leaves the page fewer pixels to lay itself out in, each drawn larger.
const [width, height] = values.viewport.split("x").map(v => Math.round(Number(v) / zoom));
const independent = values.mode === "independent";
if (!["learn", "adaptive", "independent"].includes(values.mode)) throw Error("--mode is learn, adaptive or independent.");
if (!values.url || !values.objective || !(independent || values.manual || values["allow-paid"]))
  throw Error("Give --url, --objective and either --mode independent, --manual (no API calls) or --allow-paid (uses .env.coach).");
let requestsSent = 0;
const realFetch = globalThis.fetch;
globalThis.fetch = (...args) => {
  requestsSent++;
  if (independent) throw Error("An independent run must not make network requests");
  return realFetch(...args);
};

const root = path.resolve(import.meta.dirname, "..");
const out = path.resolve(values.out);
mkdirSync(path.join(out, "turns"), { recursive: true });
const knowledgeFile = path.join(out, "knowledge.json");
const knowledge = existsSync(knowledgeFile) ? JSON.parse(readFileSync(knowledgeFile, "utf8")) : emptyKnowledge();

const browser = values.profile
  ? await chromium.launchPersistentContext(path.resolve(values.profile), { viewport: { width, height }, deviceScaleFactor: zoom })
  : await chromium.launch();
const page = browser.pages?.()[0] ?? await browser.newPage(values.profile ? {} : { viewport: { width, height }, deviceScaleFactor: zoom });
await page.goto(values.url, { waitUntil: "load" });
await page.waitForTimeout(3000);

const cdp = await page.context().newCDPSession(page);
const window = async () => ({ handle: "1", pid: 1, processStartedAt: "0", processName: "headless-test", title: await page.title(),
  dpi: 96, bounds: { x: 0, y: 0, width, height } });
const point = p => [p.x * (width - 1), p.y * (height - 1)];
let armed = false;
const held = { keys: new Set(), buttons: new Set() };
const stream = { width: 0, latest: undefined, count: 0, taken: 0,
  async next(wide) {
    if (this.width !== wide) {
      if (!this.width) cdp.on("Page.screencastFrame", event => {
        this.latest = Buffer.from(event.data, "base64"); this.count++;
        cdp.send("Page.screencastFrameAck", { sessionId: event.sessionId }).catch(() => {});
      });
      else await cdp.send("Page.stopScreencast");
      this.width = wide; this.latest = undefined;
      await cdp.send("Page.startScreencast", { format: "png", maxWidth: wide, maxHeight: wide });
    }
    // A still page sends nothing new; after a moment the last picture is current.
    for (let waited = 0; (this.count === this.taken && waited < 60) || (!this.latest && waited < 2000); waited += 4) await delay(4);
    if (!this.latest) throw Error("No picture from the page");
    this.taken = this.count;
    return this.latest;
  } };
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
  /** Like the helper's small capture, 320 pixels on the long side, for the reflex. */
  async observeMacro() {
    const { data } = await cdp.send("Page.captureScreenshot", { format: "png", clip: { x: 0, y: 0, width, height, scale: 320 / Math.max(width, height) / zoom } });
    const png = Buffer.from(data, "base64");
    return { window: await window(), geometry: "page", png, capturedAt: new Date().toISOString(), sha256: createHash("sha256").update(png).digest("hex") };
  },
  /**
   * The fast reduced picture the pilot plays from. A screenshot takes 65 ms here,
   * so frames come from the browser's own stream (about 50 a second).
   */
  async grab(area, outputWidth) {
    await delay(Number(values["grab-delay"]));
    const whole = decodeFrame(await stream.next(Math.ceil(outputWidth / area.width)));
    const frame = area.width === 1 && area.height === 1 && whole.width <= outputWidth ? whole : viewOf(whole, area, outputWidth);
    return { width: frame.width, height: frame.height, data: frame.data, geometry: "page" };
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
      case "key-down": return page.keyboard.down(action.key);
      case "key-up": return page.keyboard.up(action.key);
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
const recorded = () => ["google", "openai"].reduce((sum, p) => sum + readLedger(ledgerFile(root, p)).micros, 0) / usd;
function paid() {
  const overrides = {};
  if (values.provider) overrides.COACH_AGENT_PROVIDER = values.provider;
  if (values.model) overrides[`COACH_AGENT_${String(values.provider).toUpperCase()}_MODEL`] = values.model;
  if (values["budget-usd"]) {
    const left = Number(values["budget-usd"]) - recorded();
    if (!(left > 0.01)) throw Error(`Budget used up: $${recorded().toFixed(4)} is already recorded this month.`);
    overrides.COACH_AGENT_SESSION_USD = Math.min(left, 0.5).toFixed(6);
  }
  if (values.model && !values.provider) throw Error("Give --provider with --model.");
  const vision = new VisionBrain(root, fetch, 60_000, overrides);
  console.log("MODEL", vision.description, "recorded spend so far $" + recorded().toFixed(4));
  // One line per call, for latency and cost reporting. Never includes the request or the key.
  return { async ask(request, signal) {
    const answer = await vision.ask(request, signal);
    console.log("CALL", ++turns, `${answer.ms} ms`, `$${answer.usd.toFixed(5)}`);
    return answer;
  } };
}
const noModel = { async ask() { throw Error("An independent run must not ask the model"); } };
const brain = independent ? noModel : values.manual ? manual : paid();

const journal = new RunJournal(out);
const recordedBefore = recorded();
const agent = new GameAgent({
  session, window: await window(), objective: values.objective, knowledge, brain, journal, minutes: Number(values.minutes),
  mode: values.mode, lessons: lessonBook(path.join(out, "lessons.json")), ...(values.wins ? { wins: Number(values.wins) } : {}),
  save: () => writeFileSync(knowledgeFile, JSON.stringify(knowledge, null, 1))
});
console.log("Evidence", path.join(out, "artifacts", "agent", journal.run, "report.html"));

const watched = [], seen = {};
const measuring = values.watch && setInterval(async () => {
  const text = await page.evaluate(() => document.body.innerText).catch(() => "");
  for (const pattern of values.watch) {
    const found = new RegExp(pattern).exec(text)?.[1];
    if (found !== undefined && found !== seen[pattern]) {
      seen[pattern] = found;
      watched.push({ at: Math.round((performance.now() - runStarted) / 100) / 10, pattern, value: found });
    }
  }
}, 500);
const runStarted = performance.now();
let printed = 0, pausedSince = 0;
const watch = setInterval(() => {
  // Nobody is here to press Resume: a run left paused for half a minute ends.
  if (agent.phase !== "paused") pausedSince = 0;
  else if (!(pausedSince ||= Date.now()) || Date.now() - pausedSince > 30_000) { console.log("PAUSED", agent.reason); void agent.stop(); }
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
if (measuring) { clearInterval(measuring); writeFileSync(path.join(out, "artifacts", "agent", journal.run, "watched.json"), JSON.stringify(watched)); }
for (const pattern of values.watch ?? []) console.log("WATCHED", pattern, watched.filter(w => w.pattern === pattern).map(w => `${w.value}@${w.at}`).join(" "));
const final = await page.screenshot();
writeFileSync(path.join(out, "final.png"), final);
writeFileSync(path.join(out, "artifacts", "agent", journal.run, "final.png"), final);
const summary = { run: journal.run, ...result, ...agent.metrics, inputSteps: agent.actions, requestsSent,
  seconds: Math.round(performance.now() / 100) / 10, recordedUsdThisRun: Number((recorded() - recordedBefore).toFixed(5)),
  skills: knowledge.skills.map(k => `${k.name}:${k.kind}:${k.status}`) };
appendFileSync(path.join(out, "runs.jsonl"), JSON.stringify(summary) + "\n");
console.log("RESULT", JSON.stringify(summary));
if (!values.manual) console.log("RECORDED this month $" + recorded().toFixed(4));
await browser.close();
