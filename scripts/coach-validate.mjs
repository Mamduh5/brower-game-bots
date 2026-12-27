import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { interpret } from "../packages/agent-player/dist/index.js";
import { CoachMemory } from "../apps/bot-gui/dist/coach-memory.js";
import { Limits, runAttempt } from "../apps/bot-gui/dist/coach-attempt.js";
import { startSampler } from "./coach-resources.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const destination = path.join(root, "data", "coach", "validation", randomUUID());
const memory = new CoachMemory(root);
if (memory.problem) throw Error(memory.problem);
const args = process.argv.slice(2);
const sampleCounters = args.at(-1) !== "--no-counters";
if (!sampleCounters) args.pop();
const argument = args[0] ?? "--target=300";
if (!/^--target=[1-9]\d{0,4}$/.test(argument) || args.length > 1) {
  throw Error("Usage: pnpm coach:validate [--target=1000] [--no-counters]");
}
const objective = "Play Chrome Dino and reach " + argument.slice("--target=".length) + " points.";
const { target } = interpret(objective);
const limits = Limits.parse({ attempts: 5 });
const strategy = Object.freeze(memory.strategy);
const arcs = Object.freeze(memory.book.arcs);
const digest = data => createHash("sha256").update(data).digest("hex");
const build = {};
for (const file of ["packages/agent-player/dist/coach/leap.js", "packages/agent-player/dist/coach/instructions.js",
  "games/chrome-dino/dist/index.js", "games/chrome-dino/dist/score.js", "packages/environment-playwright/dist/visual-session.js",
  "apps/bot-gui/dist/coach-attempt.js", "apps/bot-gui/dist/coach-memory.js", "scripts/coach-validate.mjs", "scripts/coach-resources.mjs"]) {
  build[file] = digest(await readFile(path.join(root, file)));
}
const summary = {
  objective, target, limits, strategy, arcs, build, node: process.version, startedAt: new Date().toISOString(),
  sampleCounters, runs: [], wins: 0, passed: false
};
const save = () => writeFile(path.join(destination, "summary.json"), JSON.stringify(summary, null, 2) + "\n");
await mkdir(destination, { recursive: true });
console.log("Evidence", destination);
await save();
const controller = new AbortController();
for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => controller.abort("stop"));
for (let i = 1; i <= limits.attempts && !controller.signal.aborted; i++) {
  // No review, coaching, training or updates to persistent memory between runs.
  const sampler = startSampler();
  const run = { number: i, outcome: "error", score: null };
  try {
    const r = await runAttempt(destination, {
      limits, target: () => target, strategy: () => strategy, arcs: [...arcs],
      signal: controller.signal, event() {}, preview() {}, ...(sampleCounters ? { sample: sampler.sample } : {})
    });
    const source = path.join(destination, "data", "coach", "evidence", r.id);
    const files = {};
    for (const name of ["attempt.json", "threshold.png", "end.png"]) {
      try { files[name] = digest(await readFile(path.join(source, name))); }
      catch (e) { if (e.code !== "ENOENT") throw e; }
    }
    Object.assign(run, { id: r.id, outcome: r.outcome, score: r.score, reason: r.reason, seconds: r.seconds,
      actions: r.actions, metrics: r.metrics, resources: r.resources, browser: r.browser, files });
    if (r.outcome === "goal" && r.score >= target && files["threshold.png"] && files["end.png"]) summary.wins++;
  } catch (error) {
    console.error("Attempt failed before evidence was finalized.", error.name);
  } finally {
    run.counters = await sampler.stop();
    summary.runs.push(run);
    await save();
    console.log(i, run.outcome, run.score, run.reason, run.id);
  }
}
summary.passed = summary.runs.length === 5 && summary.wins >= 3;
await save();
console.log("Wins", summary.wins, "of", summary.runs.length);
if (!summary.passed) process.exitCode = 1;
