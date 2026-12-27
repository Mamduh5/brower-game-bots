import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { PNG } from "pngjs";
import { readHud } from "../games/chrome-dino/dist/index.js";

const evidence = new URL("../docs/evidence/coach-2026-12-27/", import.meta.url);

// Use the full reference PNG decoder independently of the live decoder.
function decodeHud(bytes) {
  const { data, width, height } = PNG.sync.read(bytes);
  assert.equal(width, 800);
  assert.equal(height, 500);
  return readHud(data);
}

async function checkGoal(report, target, load) {
  assert.equal(report.target, target);
  assert.equal(report.outcome, "goal");
  assert(report.score >= target);
  assert(report.counter.length >= 2);
  assert(report.counter.at(-1).at - report.counter[0].at >= 24.99);
  assert(report.counter.every(entry => entry.raw >= target));
  assert(report.counter.some(entry => entry.raw === report.score));
  assert.equal(decodeHud(await load("threshold.png")).score, report.counter[0].raw);
  assert.equal(decodeHud(await load("end.png")).score, report.counter.at(-1).raw);
}

async function checkMiss(report, files, load) {
  assert(report.score === null || report.score < report.target);
  if (files["threshold.png"]) {
    assert.equal(decodeHud(await load("threshold.png")).score, report.counter[0].raw);
  }
  if (!files["end.png"]) {
    // An attempt that failed to open the game has no frame to verify.
    assert.equal(report.outcome, "uncertain");
    assert.equal(report.actions, 0);
    assert.equal(report.score, null);
    return;
  }
  const hud = decodeHud(await load("end.png"));
  if (report.outcome === "collision") {
    assert(hud.over);
    assert.equal(hud.score, report.score);
  } else {
    // A lone frame can be ahead of the last confirmed score, or unreadable.
    assert(hud.score === null || report.score === null || hud.score >= report.score);
  }
}

// Audit the compact evidence checked into Git, never the active memory file.
const first = name => readFile(new URL("learning/1000/" + name, evidence));
const learned = JSON.parse((await first("attempt.json")).toString("utf8"));
await checkGoal(learned, 1000, first);
const previous = JSON.parse(await readFile(new URL("learning/attempt.json", evidence), "utf8"));
assert.equal(learned.priorArcs, previous.learned.length);
assert.deepEqual(learned.initial, previous.strategy);
assert.deepEqual(learned.strategy, learned.initial);
for (const step of learned.trace) if (step.launch) assert.deepEqual(step.strategy, learned.initial);
console.log("Verified first 1,000-point goal from the prior learning session");
const last = name => readFile(new URL("learning/1300/" + name, evidence));
const milestone = JSON.parse((await last("attempt.json")).toString("utf8"));
await checkGoal(milestone, 1300, last);
assert.equal(milestone.priorArcs, previous.learned.length + learned.learned.length);
assert.deepEqual(milestone.initial, learned.strategy);
assert.deepEqual(milestone.strategy, learned.strategy);
for (const step of milestone.trace) if (step.launch) assert.deepEqual(step.strategy, learned.strategy);
console.log("Verified 1,300 from the same strategy and 79 prior observations");
const ids = new Set([previous.id, learned.id, milestone.id]);
assert.equal(ids.size, 3);
for (const [batch, target] of [
  ["initial", 300],
  ["final", 300],
  ["thousand", 1000],
  ["thousand-recovery", 1000],
  ["thousand-final", 1000],
]) {
  const dir = new URL(batch + "/", evidence);
  const summary = JSON.parse(await readFile(new URL("summary.json", dir), "utf8"));
  assert.equal(summary.target, target);
  if (target === 1000) {
    assert.deepEqual(summary.arcs, [...previous.learned, ...learned.learned]);
    assert.deepEqual(summary.strategy, learned.strategy);
  }
  assert.equal(summary.runs.length, 5);
  let wins = 0;
  for (const [i, result] of summary.runs.entries()) {
    assert.equal(result.number, i + 1);
    assert(!ids.has(result.id));
    ids.add(result.id);
    const load = async name => {
      const bytes = await readFile(new URL("run-" + result.number + "/" + name, dir));
      assert.equal(createHash("sha256").update(bytes).digest("hex"), result.files[name]);
      return bytes;
    };
    const report = JSON.parse((await load("attempt.json")).toString("utf8"));
    assert.equal(report.id, result.id);
    assert.equal(report.score, result.score);
    assert.equal(report.outcome, result.outcome);
    assert.equal(report.reason, result.reason);
    assert.equal(report.actions, result.actions);
    assert.equal(report.initialTarget, target);
    assert.equal(report.target, target);
    assert.deepEqual(report.limits, summary.limits);
    assert.deepEqual(report.initial, summary.strategy);
    assert.deepEqual(report.strategy, summary.strategy);
    for (const step of report.trace) if (step.launch) assert.deepEqual(step.strategy, summary.strategy);
    assert.equal(report.priorArcs, summary.arcs.length);
    assert(report.actions <= summary.limits.actions);
    if (report.outcome !== "goal") {
      await checkMiss(report, result.files, load);
      continue;
    }
    await checkGoal(report, target, load);
    wins++;
  }
  assert.equal(summary.wins, wins);
  assert.equal(summary.passed, wins >= 3);
  console.log(batch, wins, "verified goals in", summary.runs.length, "attempts");
}
