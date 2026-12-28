import { PNG } from "pngjs";

/** A decoded screenshot. `data` is RGBA. */
export interface Frame { width: number; height: number; data: Buffer }
/** Fractions of a frame, from the top left. */
export interface Area { x: number; y: number; width: number; height: number }
export const fullArea: Area = { x: 0, y: 0, width: 1, height: 1 };

export function decodeFrame(png: Buffer): Frame {
  if (png.length < 24 || png.length > 24 * 1024 * 1024 || png.subarray(1, 4).toString("latin1") !== "PNG")
    throw new Error("Invalid or oversized screenshot");
  const pixels = png.readUInt32BE(16) * png.readUInt32BE(20);
  if (!pixels || pixels > 16_000_000) throw new Error("Invalid or oversized screenshot");
  const { width, height, data } = PNG.sync.read(png);
  return { width, height, data };
}

export function encodeFrame(frame: Frame): Buffer {
  const png = new PNG({ width: frame.width, height: frame.height });
  frame.data.copy(png.data);
  return PNG.sync.write(png, { deflateLevel: 4, colorType: 2 });
}

/** Cut an area out and shrink it so that its longer side is at most `maxSide`. */
export function viewOf(frame: Frame, area: Area = fullArea, maxSide = 1280): Frame {
  const left = Math.max(0, Math.round(area.x * frame.width)), top = Math.max(0, Math.round(area.y * frame.height));
  const sourceWidth = Math.max(1, Math.min(frame.width - left, Math.round(area.width * frame.width)));
  const sourceHeight = Math.max(1, Math.min(frame.height - top, Math.round(area.height * frame.height)));
  const scale = Math.min(1, maxSide / Math.max(sourceWidth, sourceHeight));
  const width = Math.max(1, Math.round(sourceWidth * scale)), height = Math.max(1, Math.round(sourceHeight * scale));
  const data = Buffer.alloc(width * height * 4);
  // Box average: small text stays legible when a large window is reduced.
  for (let y = 0; y < height; y++) {
    const y0 = top + Math.floor(y * sourceHeight / height), y1 = Math.max(y0 + 1, top + Math.floor((y + 1) * sourceHeight / height));
    for (let x = 0; x < width; x++) {
      const x0 = left + Math.floor(x * sourceWidth / width), x1 = Math.max(x0 + 1, left + Math.floor((x + 1) * sourceWidth / width));
      let r = 0, g = 0, b = 0;
      for (let sy = y0; sy < y1; sy++) for (let sx = x0; sx < x1; sx++) {
        const i = (sy * frame.width + sx) * 4;
        r += frame.data[i]!; g += frame.data[i + 1]!; b += frame.data[i + 2]!;
      }
      const n = (y1 - y0) * (x1 - x0), out = (y * width + x) * 4;
      data[out] = r / n; data[out + 1] = g / n; data[out + 2] = b / n; data[out + 3] = 255;
    }
  }
  return { width, height, data };
}

/** A coarse colour grid used to recognise a screen seen before. */
export function signature(frame: Frame, area: Area = fullArea, columns = 16, rows = 12): number[] {
  const values: number[] = [];
  for (let row = 0; row < rows; row++) for (let column = 0; column < columns; column++) {
    let r = 0, g = 0, b = 0;
    for (const sy of [0.2, 0.5, 0.8]) for (const sx of [0.2, 0.5, 0.8]) {
      const x = Math.min(frame.width - 1, Math.max(0, Math.floor((area.x + area.width * (column + sx) / columns) * frame.width)));
      const y = Math.min(frame.height - 1, Math.max(0, Math.floor((area.y + area.height * (row + sy) / rows) * frame.height)));
      const i = (y * frame.width + x) * 4;
      r += frame.data[i]!; g += frame.data[i + 1]!; b += frame.data[i + 2]!;
    }
    values.push(Math.round(r / 9), Math.round(g / 9), Math.round(b / 9));
  }
  return values;
}

/** 1 is identical. Cells that changed a lot count more than a slight global shade. */
export function resemblance(a: readonly number[], b: readonly number[]): number {
  if (!a.length || a.length !== b.length) return 0;
  let changed = 0, total = 0;
  for (let i = 0; i < a.length; i += 3) {
    const d = (Math.abs(a[i]! - b[i]!) + Math.abs(a[i + 1]! - b[i + 1]!) + Math.abs(a[i + 2]! - b[i + 2]!)) / 3;
    total += d;
    if (d > 24) changed++;
  }
  const cells = a.length / 3;
  return Math.max(0, 1 - changed / cells - total / cells / 255);
}

/** The area around a point, clipped to the frame. */
export function around(x: number, y: number, width = 0.08, height = 0.08): Area {
  const left = Math.max(0, Math.min(1 - width, x - width / 2)), top = Math.max(0, Math.min(1 - height, y - height / 2));
  return { x: left, y: top, width, height };
}

/** Fraction of sampled pixels that visibly differ between two frames. */
export function changedFraction(a: Frame, b: Frame): number {
  if (a.width !== b.width || a.height !== b.height) return 1;
  let changed = 0, count = 0;
  const step = Math.max(1, Math.floor(Math.sqrt(a.width * a.height / 20_000)));
  for (let y = 0; y < a.height; y += step) for (let x = 0; x < a.width; x += step) {
    const i = (y * a.width + x) * 4;
    count++;
    if (Math.abs(a.data[i]! - b.data[i]!) + Math.abs(a.data[i + 1]! - b.data[i + 1]!) + Math.abs(a.data[i + 2]! - b.data[i + 2]!) > 48) changed++;
  }
  return changed / count;
}
