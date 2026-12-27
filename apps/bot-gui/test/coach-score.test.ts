import { describe, expect, it } from "vitest";
import { readHud, ScoreTracker } from "../../../games/chrome-dino/src/score.js";

// Synthetic bars with the same per-row ink totals as a captured number.
function paint(frame: Buffer, x: number, y: number, rows: number[]) {
  rows.forEach((count, row) => {
    const offset = 4 * (x + 800 * (y + row));
    frame.fill(83, offset, offset + 4 * count);
  });
}

describe("Dino scoreboard", () => {
  it("reads the right five digits independently of HI and the terminal overlay", () => {
    const frame = Buffer.alloc(800 * 500 * 4, 255);
    const zero = [4, 7, 5, 6, 6, 6, 6, 7, 5, 4, 4];
    const three = [8, 8, 3, 2, 6, 6, 3, 6, 6, 7, 7];
    for (let i = 0; i < 5; i++) paint(frame, 543 + 11 * i, 45, three);
    expect(readHud(frame)).toEqual({ score: null, over: false });
    for (let i = 0; i < 5; i++) paint(frame, 610 + 11 * i, 45, i === 2 ? three : zero);
    expect(readHud(frame)).toEqual({ score: 300, over: false });
    paint(frame, 305, 77, [63, 63, 43, 44, 44, 67, 51, 51, 42, 58, 58]);
    frame[4 * (610 + 800 * 45)] = 255;
    expect(readHud(frame)).toEqual({ score: null, over: true });
    expect(readHud(frame.subarray(4))).toEqual({ score: null, over: false });
  });

  it("requires two plausible visible scores across separate observations", () => {
    const tracker = new ScoreTracker();
    expect(tracker.update(300, 100)).toBeNull();
    expect(tracker.update(299, 30000)).toBeNull();
    expect(tracker.update(300, 30100)).toBe(299);
    expect(tracker.update(300, 30101)).toBe(299);
    expect(tracker.update(null, 30150)).toBe(299);
    expect(tracker.confirmed(300)).toBe(false);
    expect(tracker.update(300, 30300)).toBe(300);
    expect(tracker.confirmed(300)).toBe(true);
    expect(tracker.confirmed(301)).toBe(false);
  });

  it("does not count a transient high digit, a very stale frame or impossible growth", () => {
    const tracker = new ScoreTracker();
    for (const [i, score] of [297, 298, 300, 299, 299, 988, 988].entries()) {
      tracker.update(score, 30000 + 60 * i);
    }
    expect(tracker.update(300, 30500)).toBe(299);
    expect(tracker.update(301, 33500)).toBe(299);
    expect(tracker.confirmed(300)).toBe(false);
    expect(tracker.update(301, 33600)).toBe(301);
  });

  it("reacquires a moving counter after a flashing milestone", () => {
    const tracker = new ScoreTracker();
    for (let t = 30000; t <= 33000; t += 100) tracker.update(t % 200 ? 300 : null, t);
    expect(tracker.update(352, 33050)).toBe(300);
    expect(tracker.update(353, 33100)).toBe(352);
    expect(tracker.update(999, 33200)).toBe(352);
  });
});
