// Chrome for Testing 147, 800 × 500 CSS pixels at 1×. Horizontal ink counts
// measured on screenshots of the visible counter. No sprite or DOM access.
const digitRows = [
  "47566667544", "24422222288", "79647656499", "88326636677", "46667699333",
  "88389336677", "67338866677", "99634233333", "58568566477", "79669834355"
];
const gameOverRows = [63, 63, 43, 44, 44, 67, 51, 51, 42, 58, 58];
const stride = 800 * 4;

export function readHud(rgba: Buffer): { score: number | null; over: boolean } {
  if (rgba.length !== stride * 500) return { score: null, over: false };
  const background = rgba[43 * stride + 607 * 4]!;
  function ink(x: number, y: number, width: number) {
    let count = 0;
    const start = y * stride + x * 4;
    for (let i = start; i < start + width * 4; i += 4) {
      if (Math.abs(rgba[i]! - background) > 128) count++;
    }
    return count;
  }

  // GAME OVER can be present even if the score is blinking or unreadable.
  const over = gameOverRows.every((expected, y) => ink(305, 77 + y, 191) === expected);
  let score = 0;
  for (let column = 0; column < 5; column++) {
    // Only the right-hand counter. Never substitute the historical HI field.
    let signature = "";
    for (let y = 45; y < 56; y++) signature += ink(610 + 11 * column, y, 9);
    const digit = digitRows.indexOf(signature);
    if (digit < 0) return { score: null, over };
    score = score * 10 + digit;
  }
  return { score, over };
}

interface Reading { score: number; ms: number }

// Loose bound for frame jitter, quantization and acceleration. Time can only
// veto a reading. It can never produce points in the absence of visible digits.
function plausible(previous: Reading, next: Reading) {
  const gain = next.score - previous.score;
  return gain >= 0 && gain <= 3 + (next.ms - previous.ms) * 25 / 1000;
}

/** One tracker per attempt. elapsedMs is measured from pressing Play. */
export class ScoreTracker {
  private pending?: Reading;
  private trusted?: Reading;

  update(raw: number | null, elapsedMs: number): number | null {
    const last = this.trusted ?? { score: 0, ms: 0 };
    if (raw !== null && Number.isInteger(raw) && raw >= 0 && raw <= 99999 &&
        Number.isFinite(elapsedMs) && elapsedMs >= (this.pending?.ms ?? 0)) {
      const current = { score: raw, ms: elapsedMs };
      if (plausible(last, current)) {
        const prior = this.pending;
        if (!prior || !plausible(prior, current) || elapsedMs - prior.ms > 2000) {
          this.pending = current;
        } else if (elapsedMs - prior.ms >= 25) {
          // Only the lower of two consecutive, credible visible readings is proven.
          // A milestone may blink the same number for seconds while play
          // continues. Bound growth from its first confirmation, not the last
          // blink, or legitimate progress after the flash looks impossible.
          if (this.trusted?.score !== prior.score) this.trusted = prior;
          this.pending = current;
        }
      }
    }
    return this.trusted?.score ?? null;
  }

  confirmed(target: number): boolean {
    return this.trusted !== undefined && this.trusted.score >= target;
  }
}
