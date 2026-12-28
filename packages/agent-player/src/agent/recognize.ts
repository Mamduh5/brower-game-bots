import { z } from "zod";
import type { Frame } from "./frames.js";

/**
 * Recognising things seen before, locally. Screens are compared as grayscale
 * pictures: a small patch cut from one screenshot is searched for anywhere in a
 * later one. A window of another size, another zoom or another browser toolbar
 * moves things and may resize them, so neither position nor size is assumed:
 * the screenshot is reduced to whichever width makes its parts the learned size.
 */
export const matchWidth = 480;
export interface Gray { width: number; height: number; data: Uint8Array; sums?: Int32Array }
export interface Rect { x1: number; y1: number; x2: number; y2: number }

/** `x` and `y` are the centre in 0-1000 of the view it was cut from; `w` and `h` are pixels at `matchWidth`. */
export const Patch = z.object({
  x: z.number(), y: z.number(), w: z.number().int().min(4).max(128), h: z.number().int().min(4).max(64), data: z.string().max(12_000)
});
export type Patch = z.infer<typeof Patch>;

export function gray(frame: Frame, width = matchWidth): Gray {
  const scale = frame.width / width, height = Math.max(1, Math.round(frame.height / scale));
  const data = new Uint8Array(width * height);
  for (let y = 0; y < height; y++) {
    const y0 = Math.floor(y * scale), y1 = Math.min(frame.height, Math.max(y0 + 1, Math.floor((y + 1) * scale)));
    for (let x = 0; x < width; x++) {
      const x0 = Math.floor(x * scale), x1 = Math.min(frame.width, Math.max(x0 + 1, Math.floor((x + 1) * scale)));
      let sum = 0;
      for (let sy = y0; sy < y1; sy++) for (let sx = x0; sx < x1; sx++) {
        const i = (sy * frame.width + sx) * 4;
        sum += frame.data[i]! * 3 + frame.data[i + 1]! * 6 + frame.data[i + 2]!;
      }
      data[y * width + x] = sum / (10 * (y1 - y0) * (x1 - x0));
    }
  }
  return { width, height, data };
}

/**
 * One screenshot at whichever sizes are asked for. A scale of 1.2 means things
 * on screen take 1/1.2 of the share of the width they took when learned.
 */
export class View {
  private readonly made = new Map<number, Gray>();
  constructor(private readonly frame: Frame) {}
  at(scale: number): Gray {
    const width = Math.max(64, Math.round(matchWidth * scale));
    let image = this.made.get(width);
    if (!image) this.made.set(width, image = gray(this.frame, width));
    return image;
  }
}

/** The picture inside a 0-1000 rectangle, or null when it is too small or plain to recognise again. */
export function cutPatch(image: Gray, rect: Rect, maxWidth = 96, maxHeight = 40): Patch | null {
  const clamp = (v: number) => Math.max(0, Math.min(1000, v));
  const left = clamp(Math.min(rect.x1, rect.x2)) / 1000 * image.width, right = clamp(Math.max(rect.x1, rect.x2)) / 1000 * image.width;
  const top = clamp(Math.min(rect.y1, rect.y2)) / 1000 * image.height, bottom = clamp(Math.max(rect.y1, rect.y2)) / 1000 * image.height;
  if (right - left < 3 || bottom - top < 3) return null;
  // A sliver matches almost anything; take in some of its surroundings.
  const w = Math.min(maxWidth, image.width, Math.max(24, Math.round(right - left)));
  const h = Math.min(maxHeight, image.height, Math.max(12, Math.round(bottom - top)));
  const x0 = Math.max(0, Math.min(image.width - w, Math.round((left + right - w) / 2)));
  const y0 = Math.max(0, Math.min(image.height - h, Math.round((top + bottom - h) / 2)));
  const data = Buffer.alloc(w * h);
  let sum = 0, square = 0;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const v = image.data[(y0 + y) * image.width + x0 + x]!;
    data[y * w + x] = v; sum += v; square += v * v;
  }
  const mean = sum / data.length;
  if (square / data.length - mean * mean < 14 * 14) return null;
  return { x: (x0 + w / 2) / image.width * 1000, y: (y0 + h / 2) / image.height * 1000, w, h, data: data.toString("base64") };
}

interface Template { pixels: Uint8Array; mean: number }
const decoded = new Map<string, Template>();
function template(patch: Patch): Template {
  let value = decoded.get(patch.data);
  if (!value) {
    const pixels = new Uint8Array(Buffer.from(patch.data, "base64"));
    value = { pixels, mean: pixels.reduce((a, b) => a + b, 0) / pixels.length };
    if (decoded.size > 500) decoded.clear();
    decoded.set(patch.data, value);
  }
  return value;
}

/** Summed-area table, so the brightness under a patch costs four reads. */
function sums(image: Gray) {
  if (image.sums) return image.sums;
  const { width, height, data } = image, table = new Int32Array((width + 1) * (height + 1));
  for (let y = 0; y < height; y++) {
    let row = 0;
    for (let x = 0; x < width; x++) {
      row += data[y * width + x]!;
      table[(y + 1) * (width + 1) + x + 1] = table[y * (width + 1) + x + 1]! + row;
    }
  }
  return image.sums = table;
}

/** Mean brightness of the picture under a patch-sized rectangle. */
function under(table: Int32Array, row: number, left: number, top: number, w: number, h: number) {
  return (table[(top + h) * row + left + w]! - table[top * row + left + w]! - table[(top + h) * row + left]! + table[top * row + left]!) / (w * h);
}

/** Correlation from -1 to 1, or 0 when the brightness differs too much to be the same thing (a dimmed screen). */
function compare(image: Gray, patch: Patch, { pixels, mean }: Template, left: number, top: number) {
  const { w, h } = patch;
  if (Math.abs(under(sums(image), image.width + 1, left, top, w, h) - mean) > 36) return 0;
  let a = 0, b = 0, aa = 0, bb = 0, ab = 0;
  for (let y = 0; y < h; y++) for (let x = 0, q = (top + y) * image.width + left; x < w; x++, q++) {
    const u = pixels[y * w + x]!, v = image.data[q]!;
    a += u; b += v; aa += u * u; bb += v * v; ab += u * v;
  }
  const n = w * h, va = aa - a * a / n, vb = bb - b * b / n;
  return va > 0 && vb > 0 ? (ab - a * b / n) / Math.sqrt(va * vb) : 0;
}

/** `x` and `y` are the centre of the best place, in pixels of the searched picture. */
export interface Match { score: number; x: number; y: number }
export interface Near { x: number; y: number; rx: number; ry: number }

/** The best place for a patch: anywhere in the picture, or around `near`. */
export function locate(image: Gray, patch: Patch, near?: Near): Match {
  const found = template(patch), { w, h } = patch;
  const lastX = image.width - w, lastY = image.height - h;
  let best: Match = { score: -1, x: 0, y: 0 };
  if (lastX < 0 || lastY < 0) return best;
  const x0 = near ? Math.max(0, Math.round(near.x - near.rx - w / 2)) : 0, x1 = near ? Math.min(lastX, Math.round(near.x + near.rx - w / 2)) : lastX;
  const y0 = near ? Math.max(0, Math.round(near.y - near.ry - h / 2)) : 0, y1 = near ? Math.min(lastY, Math.round(near.y + near.ry - h / 2)) : lastY;
  // Every position, judged on a few pixels: text one pixel off can score like
  // unrelated text, so skipping positions would miss it. Several likely places
  // are kept and then judged on all their pixels.
  const sx = Math.max(2, Math.round(w / 10)), sy = Math.max(2, Math.round(h / 5));
  const count = Math.ceil(w / sx) * Math.ceil(h / sy), offsets = new Int32Array(count), values = new Float64Array(count);
  for (let y = 0, k = 0; y < h; y += sy) for (let x = 0; x < w; x += sx, k++) { offsets[k] = y * image.width + x; values[k] = found.pixels[y * w + x]!; }
  const average = values.reduce((a, b) => a + b, 0) / count;
  let spread = 0;
  for (let k = 0; k < count; k++) { values[k] = values[k]! - average; spread += values[k]! * values[k]!; }
  const table = sums(image), row = image.width + 1, data = image.data;
  const darkest = (found.mean - 36) * w * h, lightest = (found.mean + 36) * w * h;
  const likely: { score: number; left: number; top: number }[] = [];
  let weakest = 0;
  for (let top = y0; top <= y1; top++) for (let left = x0; left <= x1; left++) {
    const total = table[(top + h) * row + left + w]! - table[top * row + left + w]! - table[(top + h) * row + left]! + table[top * row + left]!;
    if (total < darkest || total > lightest) continue;
    let sum = 0, square = 0, cross = 0;
    for (let k = 0, base = top * image.width + left; k < count; k++) {
      const v = data[base + offsets[k]!]!;
      sum += v; square += v * v; cross += v * values[k]!;
    }
    const variance = square - sum * sum / count;
    // A flat area correlates with nothing; dividing by its spread would say otherwise.
    if (variance < count || cross <= 0 || cross * cross <= weakest * weakest * spread * variance) continue;
    const score = cross / Math.sqrt(spread * variance);
    const close = likely.findIndex(c => Math.abs(c.left - left) <= 2 && Math.abs(c.top - top) <= 2);
    if (close >= 0) { if (likely[close]!.score >= score) continue; likely.splice(close, 1); }
    likely.push({ score, left, top });
    likely.sort((p, q) => q.score - p.score);
    if (likely.length > 24) likely.pop();
    if (likely.length === 24) weakest = likely[23]!.score;
  }
  for (const place of likely)
    for (let top = Math.max(y0, place.top - 1); top <= Math.min(y1, place.top + 1); top++)
      for (let left = Math.max(x0, place.left - 1); left <= Math.min(x1, place.left + 1); left++) {
        const score = compare(image, patch, found, left, top);
        if (score > best.score) best = { score, x: left + w / 2, y: top + h / 2 };
      }
  return best;
}
