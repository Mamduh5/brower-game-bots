import type { Frame } from "../frames.js";

/**
 * Finding the things on screen that stand out from their surroundings. Nothing
 * here knows any game: a thing is a connected patch of pixels whose colour
 * differs from the background around it.
 */
export interface Rect01 { x1: number; y1: number; x2: number; y2: number }
export interface Blob {
  /** Centre and box in pixels of the frame. */
  x: number; y: number; x1: number; y1: number; x2: number; y2: number;
  /** Foreground pixels. */
  area: number;
  r: number; g: number; b: number;
  /** Share of its pixels in each of 64 coarse colours. */
  colours: Float32Array;
  elongation: number;
}

const tile = 20, contrast = 52, panel = 16;

/** The background colour at each tile: the middle value of the tiles around it, so that things do not count. */
function background(frame: Frame) {
  const { width, height, data } = frame, columns = Math.ceil(width / tile), rows = Math.ceil(height / tile);
  const means = [new Float32Array(columns * rows), new Float32Array(columns * rows), new Float32Array(columns * rows)];
  for (let row = 0; row < rows; row++) for (let column = 0; column < columns; column++) {
    let r = 0, g = 0, b = 0, n = 0;
    for (let y = row * tile; y < Math.min(height, (row + 1) * tile); y += 3)
      for (let x = column * tile; x < Math.min(width, (column + 1) * tile); x += 3) {
        const i = (y * width + x) * 4;
        r += data[i]!; g += data[i + 1]!; b += data[i + 2]!; n++;
      }
    const at = row * columns + column;
    means[0]![at] = r / n; means[1]![at] = g / n; means[2]![at] = b / n;
  }
  const smooth = means.map(channel => {
    const out = new Float32Array(columns * rows), around = new Float32Array(25);
    for (let row = 0; row < rows; row++) for (let column = 0; column < columns; column++) {
      let n = 0;
      for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) {
        const y = Math.max(0, Math.min(rows - 1, row + dy)), x = Math.max(0, Math.min(columns - 1, column + dx));
        const value = channel[y * columns + x]!;
        // Kept in order as it is filled.
        let i = n++;
        while (i && around[i - 1]! > value) { around[i] = around[i - 1]!; i--; }
        around[i] = value;
      }
      out[row * columns + column] = around[12]!;
    }
    return out;
  });
  return { columns, rows, smooth };
}

/**
 * Pixels that stay the same while the player is moving belong to the overlay
 * (bars, scores, a map), not to the world, which scrolls.
 */
export class Overlay {
  private reference: Uint8Array | undefined;
  private still: Uint8Array = new Uint8Array();
  private width = 0;
  private height = 0;
  private moving = false;
  /** How steadily each tile has held things that did not move with the world. */
  private panels = new Uint8Array();
  private columns = 0;

  update(frame: Frame, moving: boolean) {
    const width = frame.width >> 1, height = frame.height >> 1;
    if (!this.reference || this.width !== width || this.height !== height) {
      this.width = width; this.height = height;
      this.reference = new Uint8Array(width * height);
      this.still = new Uint8Array(width * height);
      this.columns = Math.ceil(frame.width / panel);
      this.panels = new Uint8Array(this.columns * Math.ceil(frame.height / panel));
      moving = false;
    }
    this.moving = moving;
    for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
      const i = (y * 2 * frame.width + x * 2) * 4, at = y * width + x;
      const value = (frame.data[i]! + 2 * frame.data[i + 1]! + frame.data[i + 2]!) >> 2;
      if (Math.abs(value - this.reference[at]!) > 14) { this.reference[at] = value; this.still[at] = 0; }
      else if (moving && this.still[at]! < 60) this.still[at]!++;
    }
  }

  /**
   * A panel flickers as its numbers change, but its frame and most of its text
   * stay put, so the whole tile around them counts as overlay.
   */
  note(foreground: Uint8Array, width: number, height: number) {
    if (!this.moving) return;
    const found = new Uint16Array(this.panels.length);
    for (let y = 0; y < height; y += 2) for (let x = 0; x < width; x += 2)
      if (foreground[y * width + x] && this.still[(y >> 1) * this.width + (x >> 1)]! >= 30)
        found[((y / panel) | 0) * this.columns + ((x / panel) | 0)]!++;
    for (let i = 0; i < found.length; i++)
      this.panels[i] = found[i]! >= 4 ? Math.min(90, this.panels[i]! + 2) : Math.max(0, this.panels[i]! - 1);
  }

  covers(x: number, y: number) {
    return (this.still[(y >> 1) * this.width + (x >> 1)] ?? 0) >= 30 || (this.panels[((y / panel) | 0) * this.columns + ((x / panel) | 0)] ?? 0) >= 40;
  }
}

export interface Segmented { blobs: Blob[]; mask: Uint8Array }

/**
 * `ignore` holds parts of the frame (0-1) that are never looked at. A circle in
 * `keep` is never taken for overlay: a followed character stays still on screen.
 */
export function segment(frame: Frame, overlay?: Overlay, ignore: readonly Rect01[] = [], keep?: { x: number; y: number; radius: number }, maxBlobs = 120): Segmented {
  const { width, height, data } = frame, { columns, rows, smooth } = background(frame);
  const raw = new Uint8Array(width * height);
  // Which two tile columns each pixel column lies between, and how far.
  const left = new Int32Array(width), right = new Int32Array(width), share = new Float32Array(width);
  for (let x = 0; x < width; x++) {
    const tx = Math.max(0, Math.min(columns - 1, (x + 0.5) / tile - 0.5));
    left[x] = tx | 0; right[x] = Math.min(columns - 1, (tx | 0) + 1); share[x] = tx - (tx | 0);
  }
  const lines = [new Float32Array(columns), new Float32Array(columns), new Float32Array(columns)];
  for (let y = 0; y < height; y++) {
    const ty = Math.max(0, Math.min(rows - 1, (y + 0.5) / tile - 0.5)), y0 = ty | 0, y1 = Math.min(rows - 1, y0 + 1), fy = ty - y0;
    for (let c = 0; c < 3; c++) {
      const channel = smooth[c]!, line = lines[c]!;
      for (let column = 0; column < columns; column++)
        line[column] = channel[y0 * columns + column]! * (1 - fy) + channel[y1 * columns + column]! * fy;
    }
    const red = lines[0]!, green = lines[1]!, blue = lines[2]!;
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4, a = left[x]!, b = right[x]!, f = share[x]!;
      const difference = Math.abs(data[i]! - red[a]! - (red[b]! - red[a]!) * f)
        + Math.abs(data[i + 1]! - green[a]! - (green[b]! - green[a]!) * f)
        + Math.abs(data[i + 2]! - blue[a]! - (blue[b]! - blue[a]!) * f);
      if (difference > contrast) raw[y * width + x] = 1;
    }
  }
  overlay?.note(raw, width, height);
  // Panels reach a little past the box they were pointed out with.
  const pad = Math.ceil(width / 100);
  for (const rect of ignore) {
    for (let y = Math.max(0, Math.floor(rect.y1 * height) - pad); y < Math.min(height, Math.ceil(rect.y2 * height) + pad); y++)
      raw.fill(0, y * width + Math.max(0, Math.floor(rect.x1 * width) - pad), y * width + Math.min(width, Math.ceil(rect.x2 * width) + pad));
  }
  if (overlay) for (let y = 0; y < height; y++) for (let x = 0; x < width; x++)
    if (raw[y * width + x] && overlay.covers(x, y) && !(keep && Math.hypot(x - keep.x, y - keep.y) < keep.radius)) raw[y * width + x] = 0;

  // Grow by one pixel so that the stripes of one thing join up.
  const mask = new Uint8Array(width * height);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    if (!raw[y * width + x]) continue;
    for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
      const px = x + dx, py = y + dy;
      if (px >= 0 && py >= 0 && px < width && py < height) mask[py * width + px] = 1;
    }
  }

  const seen = new Uint8Array(width * height), stack = new Int32Array(width * height), blobs: Blob[] = [];
  for (let start = 0; start < mask.length; start++) {
    if (!mask[start] || seen[start]) continue;
    let size = 0, sx = 0, sy = 0, sxx = 0, syy = 0, sxy = 0, r = 0, g = 0, b = 0, n = 0;
    let x1 = width, y1 = height, x2 = 0, y2 = 0, top = 0;
    const colours = new Float32Array(64);
    stack[top++] = start; seen[start] = 1;
    while (top) {
      const at = stack[--top]!, x = at % width, y = (at / width) | 0;
      size++; sx += x; sy += y; sxx += x * x; syy += y * y; sxy += x * y;
      if (x < x1) x1 = x; if (x > x2) x2 = x; if (y < y1) y1 = y; if (y > y2) y2 = y;
      if (raw[at]) {
        const i = at * 4;
        r += data[i]!; g += data[i + 1]!; b += data[i + 2]!; n++;
        colours[(data[i]! >> 6) << 4 | (data[i + 1]! >> 6) << 2 | data[i + 2]! >> 6]!++;
      }
      if (x > 0 && mask[at - 1] && !seen[at - 1]) { seen[at - 1] = 1; stack[top++] = at - 1; }
      if (x < width - 1 && mask[at + 1] && !seen[at + 1]) { seen[at + 1] = 1; stack[top++] = at + 1; }
      if (y > 0 && mask[at - width] && !seen[at - width]) { seen[at - width] = 1; stack[top++] = at - width; }
      if (y < height - 1 && mask[at + width] && !seen[at + width]) { seen[at + width] = 1; stack[top++] = at + width; }
    }
    if (n < 3) continue;
    for (let k = 0; k < 64; k++) colours[k]! /= n;
    const cx = sx / size, cy = sy / size;
    const vx = sxx / size - cx * cx, vy = syy / size - cy * cy, vxy = sxy / size - cx * cy;
    const spread = Math.sqrt((vx - vy) ** 2 + 4 * vxy * vxy);
    blobs.push({
      x: cx, y: cy, x1, y1, x2, y2, area: n, r: r / n, g: g / n, b: b / n, colours,
      elongation: Math.sqrt((vx + vy + spread + 0.5) / Math.max(0.5, vx + vy - spread + 0.5))
    });
  }
  blobs.sort((a, b) => b.area - a.area);
  return { blobs: blobs.slice(0, maxBlobs), mask };
}

/** 1 when two things are made of the same colours in the same shares. */
export function alike(a: ArrayLike<number>, b: ArrayLike<number>) {
  let shared = 0;
  for (let k = 0; k < 64; k++) shared += Math.min(a[k] ?? 0, b[k] ?? 0);
  return shared;
}
