import { z } from "zod";
import type { Frame } from "./frames.js";

/**
 * Recognising things seen before, locally. Screens are compared as grayscale
 * pictures 480 pixels wide: a small patch cut from one screenshot is searched
 * for near the same place in a later one.
 */
export const matchWidth = 480;
export interface Gray { width: number; height: number; data: Uint8Array }
export interface Rect { x1: number; y1: number; x2: number; y2: number }

/** `x` and `y` are the centre in 0-1000 of the view; `w` and `h` are pixels at `matchWidth`. */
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

const decoded = new Map<string, Uint8Array>();
function pixels(patch: Patch) {
  let value = decoded.get(patch.data);
  if (!value) {
    value = new Uint8Array(Buffer.from(patch.data, "base64"));
    if (decoded.size > 500) decoded.clear();
    decoded.set(patch.data, value);
  }
  return value;
}

/** Correlation from -1 to 1, or 0 when the brightness differs too much to be the same thing (a dimmed screen). */
function compare(image: Gray, patch: Patch, data: Uint8Array, left: number, top: number, step: number) {
  let n = 0, a = 0, b = 0, aa = 0, bb = 0, ab = 0;
  for (let y = 0; y < patch.h; y += step) for (let x = 0; x < patch.w; x += step) {
    const p = data[y * patch.w + x]!, q = image.data[(top + y) * image.width + left + x]!;
    n++; a += p; b += q; aa += p * p; bb += q * q; ab += p * q;
  }
  if (Math.abs(a - b) / n > 36) return 0;
  const va = aa - a * a / n, vb = bb - b * b / n;
  return va > 0 && vb > 0 ? (ab - a * b / n) / Math.sqrt(va * vb) : 0;
}

export interface Match { score: number; dx: number; dy: number }
/**
 * Search for a patch within `rx` by `ry` pixels of where it was learned,
 * shifted by `near`. `dx` and `dy` are pixels from the learned position.
 */
export function findPatch(image: Gray, patch: Patch, rx = 16, ry = 40, near: { dx: number; dy: number } = { dx: 0, dy: 0 }): Match {
  const data = pixels(patch);
  const baseX = Math.round(patch.x / 1000 * image.width - patch.w / 2), baseY = Math.round(patch.y / 1000 * image.height - patch.h / 2);
  let best: Match = { score: -1, dx: 0, dy: 0 };
  const consider = (dx: number, dy: number, step: number) => {
    const left = baseX + dx, top = baseY + dy;
    if (left < 0 || top < 0 || left + patch.w > image.width || top + patch.h > image.height) return;
    const score = compare(image, patch, data, left, top, step);
    if (score > best.score) best = { score, dx, dy };
  };
  // Coarse first, then refine around the best place.
  for (let dy = near.dy - ry; dy <= near.dy + ry; dy += 2) for (let dx = near.dx - rx; dx <= near.dx + rx; dx += 2) consider(dx, dy, 3);
  consider(near.dx, near.dy, 3);
  const coarse = { ...best };
  best = { score: -1, dx: coarse.dx, dy: coarse.dy };
  for (let dy = coarse.dy - 2; dy <= coarse.dy + 2; dy++) for (let dx = coarse.dx - 2; dx <= coarse.dx + 2; dx++) consider(dx, dy, 1);
  return best;
}
