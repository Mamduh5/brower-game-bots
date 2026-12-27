import { PNG } from "pngjs";
import { describe, expect, it } from "vitest";
import { compareScenes, findMark, see } from "../src/coach/scene.js";

type Rect = [number, number, number, number, number];
function frame(rects: Rect[], bg = (_x: number, _y: number) => 0x181e2c) {
  const png = new PNG({ width: 160, height: 120 });
  for (let y = 0; y < png.height; y++) for (let x = 0; x < png.width; x++) {
    let rgb = bg(x, y);
    for (const [left, top, width, height, color] of rects) {
      if (x >= left && x < left + width && y >= top && y < top + height) rgb = color;
    }
    png.data.writeUInt32BE(rgb * 256 + 255, (y * png.width + x) * 4);
  }
  return see(PNG.sync.write(png));
}

describe("window scene observations", () => {
  it("extracts normalized components, skips background and isolates nearby duplicates", () => {
    const scene = frame([[0, 0, 160, 5, 0xffffff], [8, 34, 1, 1, 0xff0000],
      [20, 40, 8, 10, 0x40e0d0], [120, 60, 24, 24, 0x00ffff], [70, 20, 16, 12, 0xffffff]]);
    expect(scene.marks).toHaveLength(3);
    expect(findMark(scene, "cyan")).toMatchObject({ x: .825, y: .6, width: .15, height: .2, area: .03 });
    expect(findMark(scene, "cyan", { x: .1, y: .4 })).toMatchObject({ x: .15, y: .375 });
    expect(findMark(scene, "white")?.area).toBeCloseTo(.01);
    expect(findMark(scene, "black")).toBeUndefined();
    expect(findMark(frame([[40, 30, 16, 16, 0]], () => 0xffffff), "black")?.x).toBe(.3);
  });

  it("distinguishes representative hues on a noisy surface", () => {
    const rgb = [0xff0000, 0xff8200, 0xffff00, 0x228b22, 0x00ffff, 0x0066ff, 0x8a2be2, 0xffc0cb];
    const scene = frame(rgb.map((color, i) => [i * 20 + 3, 20, 12, 12, color]),
      (x, y) => (90 + (x * 167 + y * 103) % 50) * 0x010101);
    expect(scene.marks.map(m => m.color)).toEqual(["red", "orange", "yellow", "green", "cyan", "blue", "purple", "pink"]);
  });

  it("tracks movement in either direction despite a stationary goal and a changing overlay", () => {
    const base: Rect = [100, 50, 20, 20, 0x00ff00];
    const a = frame([base, [24, 80, 10, 10, 0x40e0d0], [20, 10, 20, 10, 0xffffff]]);
    const b = frame([base, [34, 74, 10, 10, 0x40e0d0], [20, 10, 50, 10, 0xffffff]]);
    const fit = compareScenes(a, b);
    expect(fit.dx).toBeCloseTo(10 / 160);
    expect(fit.dy).toBeCloseTo(-6 / 120);
    expect(fit.confidence).toBeGreaterThan(.5);
    expect(fit.change).toBeCloseTo(500 / (160 * 120));
    expect(compareScenes(b, a).dx).toBeCloseTo(-fit.dx);
    expect(compareScenes(a, a)).toEqual({ change: 0, dx: 0, dy: 0, confidence: 0 });
  });

  it("withholds direction for opposing motion, slight noise and scene replacements", () => {
    const a = frame([[40, 40, 10, 10, 0xff0000], [100, 30, 10, 10, 0x00ff00]]);
    const b = frame([[50, 40, 10, 10, 0xff0000], [90, 30, 10, 10, 0x00ff00]]);
    expect(compareScenes(a, b)).toMatchObject({ dx: 0, dy: 0, confidence: 0 });
    expect(compareScenes(frame([]), frame([], () => 0x202030)).change).toBe(0);
    expect(compareScenes(a, frame([], () => 0xffffff))).toEqual({ dx: 0, dy: 0, change: 1, confidence: 0 });
  });

  it("measures broad textured camera translations without a color cue", () => {
    const pattern = (x: number, y: number) => {
      const col = Math.floor(x / 7), row = Math.floor(y / 6);
      return (66 + (col * 53 + row * 67 + col * row * 13) % 130) * 0x010101;
    };
    const a = frame([], pattern), b = frame([], (x, y) => pattern(x + 7, y - 3));
    expect(a.marks).toEqual([]);
    const fit = compareScenes(a, b);
    expect(fit.dx).toBeCloseTo(-7 / 160);
    expect(fit.dy).toBeCloseTo(3 / 120);
    expect(fit.confidence).toBeGreaterThan(.5);
  });

  it("withholds direction when a repeating pattern fits multiple displacements", () => {
    const stripe = (x: number) => x % 12 < 6 ? 0x606060 : 0x999999;
    expect(compareScenes(frame([], stripe), frame([], x => stripe(x + 4))))
      .toMatchObject({ dx: 0, dy: 0, confidence: 0 });
  });

  it("rejects invalid and oversized captures before decoding", () => {
    expect(() => see(Buffer.from("invalid"))).toThrow("Invalid");
    const large = PNG.sync.write(new PNG({ width: 8, height: 8 }));
    large.writeUInt32BE(4_000_000, 16);
    expect(() => see(large)).toThrow("oversized");
  });
});
