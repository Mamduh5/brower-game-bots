import { PNG } from "pngjs";
import { expect, it } from "vitest";
import { DinoVision } from "@game-bots/chrome-dino";

// Plain rectangles at different monochrome contrasts. No sprites or game logic.
function silhouettes(background: number, ink: number) {
  const raster = new PNG({ width: 800, height: 500 });
  raster.data.fill(background);
  for (let y = 130; y < 163; y++) {
    for (const [x, length] of [[151, 40], [350, 25]] as const) {
      const index = 4 * (800 * y + x);
      raster.data.fill(ink, index, index + 4 * length);
    }
  }
  return PNG.sync.write(raster);
}

it("reacquires both silhouettes as foreground contrast reverses, failing closed at zero contrast", () => {
  const vision = new DinoVision();
  for (const [background, ink] of [[255, 82], [170, 121], [100, 145], [20, 197]] as const) {
    const state = vision.observe(silhouettes(background, ink));
    expect(state.player).toMatchObject({ x: 151, width: 40 });
    expect(state.objects).toMatchObject([{ x: 350, width: 25 }]);
    expect(state.score).toBeNull();
  }
  expect(vision.observe(silhouettes(125, 125)).player).toBeUndefined();
});
