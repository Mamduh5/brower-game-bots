import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { PNG } from "pngjs";
import { readHud } from "../games/chrome-dino/dist/index.js";

// Audit the compact evidence checked into Git, never the active memory file.
// Use the full reference PNG decoder independently of the live decoder.
for (const batch of ["initial", "final"]) {
  const dir = new URL("../docs/evidence/coach-2026-12-27/" + batch + "/", import.meta.url);
  const summary = JSON.parse(await readFile(new URL("summary.json", dir), "utf8"));
  assert.equal(summary.target, 300);
  assert.equal(summary.runs.length, 5);
  const ids = new Set();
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
    assert.deepEqual(report.strategy, summary.strategy);
    assert.equal(report.priorArcs, summary.arcs.length);
    assert(report.actions <= summary.limits.actions);
    if (report.outcome !== "goal") continue;
    assert(report.score >= 300);
    assert(report.counter.at(-1).at - report.counter[0].at >= 24.99);
    assert(report.counter.every(entry => entry.raw >= 300));
    for (const name of ["threshold.png", "end.png"]) {
      const { data, width, height } = PNG.sync.read(await load(name));
      assert.equal(width, 800);
      assert.equal(height, 500);
      assert(readHud(data).score >= 300);
    }
    wins++;
  }
  assert.equal(summary.wins, wins);
  assert.equal(summary.passed, wins >= 3);
  console.log(batch, wins, "verified goals in", summary.runs.length, "attempts");
}
