import type { Frame } from "../frames.js";
import type { PilotView } from "./pilot.js";

type Colour = [number, number, number];
const colours: Record<string, Colour> = { food: [60, 255, 90], threat: [255, 50, 60], enemy: [255, 0, 170], obstacle: [255, 165, 0], by_size: [200, 120, 255], ignore: [150, 150, 150] };

/** A copy of the picture with what the pilot believed drawn on it, for evidence. */
export function annotate(frame: Frame, view: PilotView): Frame {
  const data = Buffer.from(frame.data), { width, height } = frame;
  const dot = (x: number, y: number, c: Colour) => {
    const px = Math.round(x), py = Math.round(y);
    if (px < 0 || py < 0 || px >= width || py >= height) return;
    const i = (py * width + px) * 4;
    data[i] = c[0]; data[i + 1] = c[1]; data[i + 2] = c[2];
  };
  const ring = (x: number, y: number, radius: number, c: Colour) => {
    const points = Math.max(12, Math.round(radius * 7));
    for (let k = 0; k < points; k++) {
      const a = k / points * Math.PI * 2;
      dot(x + Math.cos(a) * radius, y + Math.sin(a) * radius, c);
      dot(x + Math.cos(a) * (radius + 1), y + Math.sin(a) * (radius + 1), c);
    }
  };
  const line = (x1: number, y1: number, x2: number, y2: number, c: Colour) => {
    const steps = Math.max(1, Math.round(Math.hypot(x2 - x1, y2 - y1)));
    for (let k = 0; k <= steps; k++) {
      const x = x1 + (x2 - x1) * k / steps, y = y1 + (y2 - y1) * k / steps;
      dot(x, y, c); dot(x + 1, y, c); dot(x, y + 1, c);
    }
  };
  for (const thing of view.things) {
    const c = colours[thing.role] ?? colours.ignore!;
    ring(thing.x * width, thing.y * height, thing.r * width + 2, c);
    if (thing.target) ring(thing.x * width, thing.y * height, thing.r * width + 5, [255, 255, 0]);
    // A cross marks what is being aimed at.
    if (thing.aim) {
      const x = thing.x * width, y = thing.y * height, r = thing.r * width + 7;
      line(x - r, y, x + r, y, [255, 255, 255]); line(x, y - r, x, y + r, [255, 255, 255]);
    }
  }
  const px = view.player.x * width, py = view.player.y * height;
  ring(px, py, view.player.r * width + 3, view.player.seen ? [255, 255, 255] : [255, 0, 255]);
  if (view.move.x || view.move.y) line(px, py, px + view.move.x * width * 0.08, py + view.move.y * width * 0.08, [255, 255, 0]);
  return { width, height, data };
}
