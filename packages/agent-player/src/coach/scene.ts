import { PNG } from "pngjs";

const colors = ["red", "orange", "yellow", "green", "cyan", "blue", "purple", "pink", "white", "black"] as const;
export type Color = typeof colors[number];
/** Fractional screen coordinates. x and y are the center of the bounding box. */
export interface Mark {
  color: Color;
  x: number; y: number;
  width: number; height: number;
  area: number;
}
export interface Scene {
  marks: Mark[];
  width: number;
  height: number;
  rgb: Uint8Array;
}

// One-based labels reserve zero for neutral or uncertain pixels. Hue alone is
// unreliable on dark or nearly gray surfaces, especially after downsampling.
function label(r: number, g: number, b: number) {
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const spread = max - min;
  if (max < 53 && spread < 28) return 10;
  if (min > 205 && spread < 35) return 9;
  if (max < 72 || spread < Math.max(40, max * .22)) return 0;
  const degrees = 60 * (max === r ? (g - b) / spread : max === g ? 2 + (b - r) / spread : 4 + (r - g) / spread);
  const hue = degrees < 0 ? degrees + 360 : degrees;
  if (hue > 320 && min > 135) return 8;
  if (hue < 17 || hue >= 346) return 1;
  if (hue < 44) return 2;
  if (hue < 73) return 3;
  if (hue < 160) return 4;
  if (hue < 196) return 5;
  if (hue < 257) return 6;
  return hue < 302 ? 7 : 8;
}

function components(labels: Uint8Array, width: number, height: number) {
  const marks: Mark[] = [];
  const queue = new Int32Array(labels.length);
  const minimum = Math.max(9, Math.ceil(labels.length * .00013));
  for (let i = 0; i < labels.length; i++) {
    const id = labels[i]!;
    if (!id) continue;
    let left = width, right = 0, top = height, bottom = 0, size = 0;
    function enqueue(index: number) {
      if (labels[index] !== id) return;
      labels[index] = 0;
      queue[size++] = index;
    }
    enqueue(i);
    for (let n = 0; n < size; n++) {
      const index = queue[n]!, x = index % width, y = Math.floor(index / width);
      left = Math.min(left, x); right = Math.max(right, x);
      top = Math.min(top, y); bottom = Math.max(bottom, y);
      if (x > 0) enqueue(index - 1);
      if (x + 1 < width) enqueue(index + 1);
      enqueue(index - width);
      enqueue(index + width);
    }
    const w = right - left + 1, h = bottom - top + 1;
    // Reject background planes, border strips and isolated speckles.
    if (size < minimum || w < 3 || h < 3 || size < w * h * .16 ||
        w > .72 * width || h > .72 * height || w * h > labels.length * .32) continue;
    marks.push({
      color: colors[id - 1]!, area: size / labels.length,
      x: (left + w / 2) / width, y: (top + h / 2) / height,
      width: w / width, height: h / height
    });
  }
  // Allocate each color its own shortlist, so HUD glyphs cannot evict a
  // smaller distinctive mark of another color.
  const counts = new Map<Color, number>();
  return marks.sort((a, b) => b.area - a.area).filter(mark => {
    const count = counts.get(mark.color) ?? 0;
    counts.set(mark.color, count + 1);
    return count < 8;
  });
}

/** One bounded frame, no game state, preset screen regions or object roles. */
export function see(png: Buffer): Scene {
  if (png.length < 24 || png.length > 16 * 1024 * 1024 ||
      png.subarray(0, 8).toString("hex") !== "89504e470d0a1a0a" ||
      png.readUInt32BE(16) * png.readUInt32BE(20) > 16_000_000) throw Error("Invalid or oversized game screenshot.");
  const image = PNG.sync.read(png);
  const scale = Math.min(1, 400 / Math.max(image.width, image.height));
  const width = Math.round(image.width * scale), height = Math.round(image.height * scale);
  if (width < 8 || height < 8) throw Error("Game window is too small to inspect.");
  const labels = new Uint8Array(width * height), rgb = new Uint8Array(labels.length * 3);
  for (let y = 0; y < height; y++) {
    const row = image.width * Math.floor((y + .5) * image.height / height);
    for (let x = 0; x < width; x++) {
      const offset = (row + Math.floor((x + .5) * image.width / width)) * 4;
      if (image.data[offset + 3]! < 128) continue;
      const i = y * width + x;
      const r = rgb[i * 3] = image.data[offset]!;
      const g = rgb[i * 3 + 1] = image.data[offset + 1]!;
      const b = rgb[i * 3 + 2] = image.data[offset + 2]!;
      labels[i] = label(r, g, b);
    }
  }
  return { marks: components(labels, width, height), width, height, rgb };
}

export function findMark(scene: Scene, color: Color, near?: { x: number; y: number }): Mark | undefined {
  const candidates = scene.marks.filter(mark => mark.color === color);
  if (!near) return candidates[0];
  const distance = (m: Mark) => Math.hypot(m.x - near.x, m.y - near.y);
  return candidates.sort((a, b) => distance(a) - distance(b))[0];
}

function pair(mark: Mark, scene: Scene) {
  let best: Mark | undefined, cost = Infinity, second = Infinity;
  for (const other of scene.marks) {
    if (mark.color !== other.color) continue;
    const size = Math.max(Math.abs(Math.log(mark.width / other.width)), Math.abs(Math.log(mark.height / other.height)),
      Math.abs(Math.log(mark.area / other.area)));
    const distance = Math.hypot(other.x - mark.x, other.y - mark.y);
    if (size > .48 || distance > .5) continue;
    const value = distance + .35 * size;
    if (value < cost) { second = cost; cost = value; best = other; }
    else second = Math.min(second, value);
  }
  return second - cost < .015 ? undefined : best;
}

// For textured views without distinct foreground marks, test whether a
// translation explains broad changes across several parts of the image.
// A menu opening or a local animation should not look like camera movement.
function translation(before: Scene, after: Scene) {
  const { width, height, rgb } = before;
  const step = Math.max(1, Math.floor(Math.max(width, height) / 48));
  const rx = Math.floor(width / 6), ry = Math.floor(height / 6);
  const loss = (dx: number, dy: number) => {
    const sums = [0, 0, 0, 0];
    // Stagger samples within cells to avoid consistently missing repeated
    // edges when the grid spacing is a multiple of the texture period.
    for (let top = ry; top + step <= height - ry; top += step) {
      for (let left = rx; left + step <= width - rx; left += step) {
        const x = left + Math.floor(top / step) % step;
        const y = top + Math.floor(left / step) % step;
        const i = (y * width + x) * 3, j = i + (dy * width + dx) * 3;
        const delta = Math.abs(rgb[i]! - after.rgb[j]!) + Math.abs(rgb[i + 1]! - after.rgb[j + 1]!) +
          Math.abs(rgb[i + 2]! - after.rgb[j + 2]!);
        sums[Number(x >= width / 2) + 2 * Number(y >= height / 2)]! += Math.min(240, delta);
      }
    }
    return sums;
  };
  const base = loss(0, 0);
  let best = { dx: 0, dy: 0, confidence: 0 };
  const alternatives: (typeof best)[] = [];
  const score = (dx: number, dy: number) => {
    const gains = loss(dx, dy).map((v, i) => 1 - (v + 100) / (base[i]! + 100)).sort((a, b) => a - b);
    const confidence = gains[1]!; // support in at least three quadrants
    if (confidence > .42) alternatives.push({ dx, dy, confidence });
    if (confidence > best.confidence) best = { dx, dy, confidence };
  };
  const stride = Math.max(1, Math.floor(step / 2));
  for (let y = -ry; y <= ry; y += stride) for (let x = -rx; x <= rx; x += stride) score(x, y);
  if (stride > 1 && best.confidence > .1) {
    const { dx, dy } = best;
    for (let y = Math.max(-ry, dy - stride); y <= Math.min(ry, dy + stride); y++) {
      for (let x = Math.max(-rx, dx - stride); x <= Math.min(rx, dx + stride); x++) score(x, y);
    }
  }
  // Repeated patterns can fit equally well at several unrelated offsets.
  const ambiguous = alternatives.some(other => other.confidence >= best.confidence - .08 &&
    Math.hypot(other.dx - best.dx, other.dy - best.dy) > stride * 2);
  return { dx: best.dx / width, dy: best.dy / height, confidence: ambiguous ? 0 : best.confidence };
}

/** Estimate a coherent displacement. Ambiguous, static and unpaired objects
 * supply no direction. A change alone is never proof of goal completion. */
export function compareScenes(before: Scene, after: Scene) {
  const still = { dx: 0, dy: 0, confidence: 0 };
  const { width, height, rgb } = before;
  if (width !== after.width || height !== after.height) return { ...still, change: 1 };
  let count = 0;
  for (let i = 0; i < rgb.length; i += 3) {
    if (Math.max(Math.abs(rgb[i]! - after.rgb[i]!), Math.abs(rgb[i + 1]! - after.rgb[i + 1]!),
      Math.abs(rgb[i + 2]! - after.rgb[i + 2]!)) > 28) count++;
  }
  const change = count < 3 ? 0 : count / (width * height);
  if (!change) return { ...still, change };
  if (change > .08) {
    const pan = translation(before, after);
    if (pan.confidence > .5) return { ...pan, change };
  }
  const motions = [];
  for (const mark of before.marks) {
    const match = pair(mark, after);
    if (!match || pair(match, before) !== mark) continue;
    const dx = match.x - mark.x, dy = match.y - mark.y;
    if (Math.hypot(dx * width, dy * height) < .95) continue;
    const stable = Math.min(match.area, mark.area) / Math.max(mark.area, match.area);
    motions.push({ dx, dy, stable, area: Math.min(match.area, mark.area) });
  }
  const total = motions.reduce((sum, m) => sum + m.area, 0);
  let result = still;
  for (const candidate of motions) {
    const agreeing = motions.filter(m => Math.hypot((candidate.dx - m.dx) * width, (candidate.dy - m.dy) * height) < 1.6);
    const support = agreeing.reduce((sum, m) => sum + m.area * m.stable, 0);
    const confidence = support / total * Math.min(1, support * width * height / 20, 6 * support / change);
    if (confidence > .5 && confidence > result.confidence) {
      result = { dx: candidate.dx, dy: candidate.dy, confidence };
    }
  }
  return { ...result, change };
}
