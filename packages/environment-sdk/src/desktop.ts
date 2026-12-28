import { z } from "zod";

export const DesktopKeySchema = z.string().regex(/^(Key[A-Z]|Digit[0-9]|Space|Enter|Tab|Escape|Backspace|Delete|Arrow(Up|Down|Left|Right)|Shift|Control|Alt|Home|End|PageUp|PageDown|F([1-7]|9|1[0-2]))$/);
export const DesktopButtonSchema = z.enum(["left", "right", "middle"]);
export const DesktopPointSchema = z.object({ x: z.number().min(0).max(1), y: z.number().min(0).max(1) }).strict();
const duration = z.number().int().min(0).max(5000);
export const DesktopActionSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("move"), point: DesktopPointSchema }).strict(),
  z.object({ kind: z.literal("relative-move"), dx: z.number().int().min(-1000).max(1000), dy: z.number().int().min(-1000).max(1000) }).strict(),
  z.object({ kind: z.literal("click"), point: DesktopPointSchema, button: DesktopButtonSchema, durationMs: duration.default(50) }).strict(),
  z.object({ kind: z.literal("button-down"), button: DesktopButtonSchema }).strict(),
  z.object({ kind: z.literal("button-up"), button: DesktopButtonSchema }).strict(),
  z.object({ kind: z.literal("drag"), from: DesktopPointSchema, to: DesktopPointSchema, button: DesktopButtonSchema, durationMs: duration.default(300) }).strict(),
  z.object({ kind: z.literal("scroll"), ticks: z.number().min(-20).max(20).refine(v => Math.abs(v * 120 - Math.round(v * 120)) < 1e-6, "Wheel ticks must represent whole Windows wheel units"), axis: z.enum(["vertical", "horizontal"]).default("vertical") }).strict(),
  z.object({ kind: z.literal("key-down"), key: DesktopKeySchema }).strict(),
  z.object({ kind: z.literal("key-up"), key: DesktopKeySchema }).strict(),
  z.object({ kind: z.literal("hold"), keys: z.array(DesktopKeySchema).max(8).default([]), buttons: z.array(DesktopButtonSchema).max(3).default([]), durationMs: duration }).strict(),
  z.object({ kind: z.literal("wait"), durationMs: duration }).strict(),
  z.object({ kind: z.literal("release-all") }).strict()
]);
export type DesktopAction = z.infer<typeof DesktopActionSchema>;

export const DesktopWindowSchema = z.object({
  handle: z.string().regex(/^\d+$/), pid: z.number().int().positive(), processStartedAt: z.string(),
  title: z.string(), processName: z.string(),
  bounds: z.object({ x: z.number().int(), y: z.number().int(), width: z.number().int().positive(), height: z.number().int().positive() }),
  dpi: z.number().positive()
});
export type DesktopWindow = z.infer<typeof DesktopWindowSchema>;
export interface DesktopObservation {
  capturedAt: string;
  window: DesktopWindow;
  /** Changes on position, size, or DPI changes; input rejects stale geometry. */
  geometry: string;
  png: Buffer;
  sha256: string;
}
/** A reduced, uncompressed picture of part of the window, for the fast play loop. `data` is RGBA. */
export interface DesktopGrab { width: number; height: number; data: Buffer; geometry: string; ageMs?: number }
export interface DesktopHealth { armed: boolean; reason: string | null; heldKeys: string[]; heldButtons: string[] }
export interface TimelineEvent { atMs: number; action: DesktopAction }
export interface TimelineTelemetry {
  completed: number; positionMs: number; maxLatenessMs: number; meanLatenessMs: number; error: string | null;
  samples: { index: number; recordedMs: number; scheduledMs: number; dispatchedMs: number; latenessMs: number }[];
}
export interface DesktopSession {
  listWindows(): Promise<DesktopWindow[]>;
  bind(target: DesktopWindow, maxDurationMs: number, maxHoldMs?: number): Promise<void>;
  focus(): Promise<void>;
  observe(): Promise<DesktopObservation>;
  /** Same bounded raster pipeline as recorded Macro evidence. */
  observeMacro?(): Promise<DesktopObservation>;
  /** `area` is fractions of the client area; `width` is the picture's width in pixels. */
  grab?(area: { x: number; y: number; width: number; height: number }, width: number): Promise<DesktopGrab>;
  execute(action: DesktopAction, geometry: string, signal: AbortSignal): Promise<void>;
  /** Native monotonic replay. Returns the dispatched prefix even after interruption. */
  executeTimeline?(events: readonly TimelineEvent[], geometry: string, signal: AbortSignal, progress?: (value: TimelineTelemetry) => void): Promise<TimelineTelemetry>;
  health(): Promise<DesktopHealth>;
  /** The page inside a browser window, as fractions of the client area. Null when unknown. */
  contentArea?(): Promise<{ x: number; y: number; width: number; height: number } | null>;
  pause(): Promise<void>;
  resume(): Promise<void>;
  releaseAll(): Promise<void>;
  close(): Promise<void>;
}
