import { inflateSync } from "node:zlib";
import { PNG } from "pngjs";
import { readHud } from "./score.js";
export { ScoreTracker, readHud } from "./score.js";

export const dinoTarget = {
  url: "chrome://dino/", width: 800, height: 500, controls: ["Space"]
} as const;

// Chrome's screencast normally uses RGB, Up-filtered scanlines. Only the red
// channel in the first 180 rows is needed for this monochrome instrument.
export class DinoVision {
  private pixels = Buffer.alloc(800 * 500 * 4);
  private decode(frame: Buffer) {
    if (frame.readUInt32BE(16) !== 800 || frame.readUInt32BE(20) !== 500) throw Error("Unexpected game resolution");
    if (frame[25] !== 2 || frame[24] !== 8 || frame[28] !== 0) return PNG.sync.read(frame).data;
    const chunks = [];
    for (let offset = 8; offset + 12 <= frame.length;) {
      const length = frame.readUInt32BE(offset);
      if (frame.toString("ascii", offset + 4, offset + 8) === "IDAT") {
        chunks.push(frame.subarray(offset + 8, offset + 8 + length));
      }
      offset += length + 12;
    }
    // A known-size output buffer avoids dozens of small chunks and a second
    // full-frame concatenation on every observation.
    const bytes = 2401 * 500;
    const rows = inflateSync(Buffer.concat(chunks), { chunkSize: bytes + 1, maxOutputLength: bytes });
    for (let y = 0; y < 180; y++) {
      const start = y * 2401;
      if (rows[start] !== 2) return PNG.sync.read(frame).data;
      for (let x = 0; x < 800; x++) {
        const i = (800 * y + x) * 4;
        this.pixels[i] = (y ? this.pixels[i - 3200]! : 0) + rows[start + x * 3 + 1]!;
      }
    }
    return this.pixels;
  }

  observe(frame: Buffer, sensitive = false) {
    const data = this.decode(frame);
    const background = data[0]!;
    const hud = readHud(data);
    // During a palette change even solid objects briefly have low contrast.
    // Estimate current foreground strength from the player band. Never lower
    // the HUD threshold or predict points during an unreadable transition.
    let contrast = 0;
    for (let y = 24; y <= 162; y += 2) {
      for (let x = 120; x < 195; x += 2) {
        contrast = Math.max(contrast, Math.abs(data[(800 * y + x) * 4]! - background));
      }
    }
    const cutoff = Math.max(6, Math.min(128, contrast * 0.75));
    // Segment solid silhouettes above the ground line. Thin landscape pixels,
    // the pale clouds and the counter occupy different intensity/height bands.
    function boxes(left: number, right: number, top: number, join: number) {
      const result: { x: number; width: number; y: number; height: number }[] = [];
      let end = -100, start = left, high = 162, low = top;
      function flush() {
        if (end >= start && low - high > (sensitive ? 5 : 10) && end - start >= 3) {
          result.push({ x: start, width: end - start + 1, y: high, height: 1 + low - high });
        }
      }
      for (let x = left; x < right; x++) {
        for (let y = top; y <= 162; y++) {
          if (Math.abs(data[(y * 800 + x) * 4]! - background) <= cutoff) continue;
          if (x - end > join) {
            flush();
            start = x; high = y; low = y;
          }
          end = x;
          high = Math.min(high, y);
          low = Math.max(low, y);
        }
      }
      flush();
      return result;
    }
    const player = boxes(120, 195, 24, 3).find(p => p.width >= 28 && p.height >= 25);
    const objects = boxes(195, 678, 112, 6).map(b => ({ ...b, height: 173 - b.y }));
    return { ...hud, player, objects, contrast };
  }
}
