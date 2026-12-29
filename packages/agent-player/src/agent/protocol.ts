import { z } from "zod";
import { DesktopKeySchema, type DesktopAction } from "@game-bots/environment-sdk";
import type { Area } from "./frames.js";
import { explorations, roles, triggers } from "./pilot/profile.js";

/** The kinds of screen a game has, as far as the local skills care. */
export const screenKinds = ["menu", "play", "choice", "win", "loss", "other"] as const;
export type ScreenKind = typeof screenKinds[number];

/**
 * learn: the model decides every step and the bot records what it can reuse.
 * adaptive: the bot acts on its own and asks only when it cannot.
 * independent: no model calls at all.
 */
export const agentModes = ["learn", "adaptive", "independent"] as const;
export type AgentMode = typeof agentModes[number];

/**
 * What a vision model returns for one look at the game. The shape is flat so the
 * same JSON schema works with the strict output modes of both providers.
 * Positions are integers from 0 to 1000 across the screenshot it was shown.
 */
const text = (max: number) => z.string().catch("").transform(v => v.trim().slice(0, max));
const coordinate = z.number().finite().catch(500).transform(v => Math.max(0, Math.min(1000, v)));
/** A list the model may overfill: the extra is dropped rather than losing the whole list. */
const list = <T extends z.ZodTypeAny>(item: T, max: number) => z.array(item).transform(values => values.slice(0, max) as z.output<T>[]).catch([]);
const whole = (min: number, max: number) => z.number().finite().catch(0).transform(v => Math.round(Math.max(min, Math.min(max, v))));

const actionKinds = ["click", "double_click", "move", "drag", "key", "scroll", "look", "wait"] as const;
const ModelAction = z.object({
  kind: z.enum(actionKinds), x: coordinate, y: coordinate, x2: coordinate, y2: coordinate,
  key: text(20), ms: whole(0, 3000), amount: whole(-1000, 1000), label: text(80)
});
export type ModelAction = z.infer<typeof ModelAction>;

const Point = z.object({ x: coordinate, y: coordinate });
const Reflex = z.object({
  mode: z.enum(["keep", "off", "steer", "tap", "saved"]).catch("keep"),
  description: text(200),
  region: z.object({ x1: coordinate, y1: coordinate, x2: coordinate, y2: coordinate }),
  player: Point,
  targets: list(z.object({ x: coordinate, y: coordinate, role: z.enum(["seek", "avoid"]), name: text(40) }), 6),
  control: z.enum(["pointer", "keys", "key", "click"]).catch("pointer"),
  left_key: text(20), right_key: text(20), key: text(20),
  seconds: whole(0, 60)
});
export type ReflexSpec = z.infer<typeof Reflex>;

const rect = { x1: coordinate, y1: coordinate, x2: coordinate, y2: coordinate };
const noScreen = { name: "", kind: "other" as const, anchors: [], advance: { x: 0, y: 0 }, options: [] };
/** What the bot should remember about this screen to handle it by itself. */
const Screen = z.object({
  name: text(60),
  kind: z.enum(screenKinds).catch("other"),
  anchors: list(z.object(rect), 3),
  advance: Point.catch({ x: 0, y: 0 }),
  options: list(z.object({ ...rect, label: text(80), value: whole(0, 10) }), 6)
});

const noPilot = {
  use: "keep" as const, control: "keys" as const, up: "", down: "", left: "", right: "", aim_at_threats: false, player: { x: 500, y: 500 },
  living_by_size: false, things: [], unknown_small: "seek" as const, unknown_large: "avoid" as const, explore: "wander" as const, caution: 5, greed: 5, abilities: [], ignore: []
};
/** How the fast local loop should play, taught by the model. */
const PilotSpec = z.object({
  use: z.enum(["keep", "on", "off"]).catch("keep"),
  control: z.enum(["keys", "pointer"]).catch("keys"),
  up: text(20), down: text(20), left: text(20), right: text(20),
  aim_at_threats: z.boolean().catch(false),
  player: Point.catch({ x: 500, y: 500 }),
  living_by_size: z.boolean().catch(false),
  things: list(z.object({ ...rect, name: text(40), role: z.enum(roles).catch("ignore") }), 12),
  unknown_small: z.enum(["seek", "avoid", "ignore"]).catch("seek"),
  unknown_large: z.enum(["avoid", "ignore"]).catch("avoid"),
  explore: z.enum(explorations).catch("wander"),
  caution: whole(0, 10), greed: whole(0, 10),
  abilities: list(z.object({ key: text(20), when: z.enum(triggers).catch("often") }), 6),
  ignore: list(z.object(rect), 12)
});
export type PilotSpec = z.infer<typeof PilotSpec>;

export const Turn = z.object({
  scene: text(600),
  assessment: z.enum(["worked", "partly", "no_effect", "failed", "none"]).catch("none"),
  assessment_note: text(300),
  plan: text(600),
  actions: list(ModelAction, 8),
  reflex: Reflex,
  memo: text(1500).default(""),
  wait_ms: whole(0, 15_000),
  status: z.enum(["continue", "done", "ask", "pause"]),
  say: text(1200),
  remember: list(text(300), 5),
  screen: Screen.catch(noScreen).default(noScreen),
  goal_wins: whole(0, 100).default(0),
  choices: list(z.object({ label: text(80), value: whole(0, 10) }), 12).default([]),
  mode: z.enum(["keep", ...agentModes]).catch("keep").default("keep"),
  pilot: PilotSpec.catch(noPilot).default(noPilot),
  general: list(text(300), 3).default([])
});
export type Turn = z.infer<typeof Turn>;

const string = { type: "string" };
const number = { type: "number" };
const object = (properties: Record<string, unknown>) =>
  ({ type: "object", additionalProperties: false, required: Object.keys(properties), properties });
const choice = (values: readonly string[]) => ({ type: "string", enum: [...values] });
const point = object({ x: number, y: number });
const box = object({ x1: number, y1: number, x2: number, y2: number });

/** JSON schema sent to the provider. Keep it in step with `Turn`. */
export const turnSchema = object({
  scene: string,
  assessment: choice(["worked", "partly", "no_effect", "failed", "none"]),
  assessment_note: string,
  plan: string,
  actions: {
    type: "array", maxItems: 8,
    items: object({ kind: choice(actionKinds), x: number, y: number, x2: number, y2: number, key: string, ms: number, amount: number, label: string })
  },
  reflex: object({
    mode: choice(["keep", "off", "steer", "tap", "saved"]),
    description: string,
    region: object({ x1: number, y1: number, x2: number, y2: number }),
    player: point,
    targets: { type: "array", maxItems: 6, items: object({ x: number, y: number, role: choice(["seek", "avoid"]), name: string }) },
    control: choice(["pointer", "keys", "key", "click"]),
    left_key: string, right_key: string, key: string,
    seconds: number
  }),
  memo: string,
  wait_ms: number,
  status: choice(["continue", "done", "ask", "pause"]),
  say: string,
  remember: { type: "array", maxItems: 5, items: string },
  screen: object({
    name: string,
    kind: choice(screenKinds),
    anchors: { type: "array", maxItems: 3, items: box },
    advance: point,
    options: { type: "array", maxItems: 6, items: object({ x1: number, y1: number, x2: number, y2: number, label: string, value: number }) }
  }),
  goal_wins: number,
  choices: { type: "array", maxItems: 12, items: object({ label: string, value: number }) },
  mode: choice(["keep", ...agentModes]),
  pilot: object({
    use: choice(["keep", "on", "off"]),
    control: choice(["keys", "pointer"]),
    up: string, down: string, left: string, right: string,
    aim_at_threats: { type: "boolean" },
    living_by_size: { type: "boolean" },
    player: point,
    things: { type: "array", maxItems: 12, items: object({ x1: number, y1: number, x2: number, y2: number, name: string, role: choice(roles) }) },
    unknown_small: choice(["seek", "avoid", "ignore"]),
    unknown_large: choice(["avoid", "ignore"]),
    explore: choice(explorations),
    caution: number, greed: number,
    abilities: { type: "array", maxItems: 6, items: object({ key: string, when: choice(triggers) }) },
    ignore: { type: "array", maxItems: 12, items: box }
  }),
  general: { type: "array", maxItems: 3, items: string }
});

/** A chat reply when no run is active. */
export const Reply = z.object({ say: text(1500), remember: z.array(text(300)).max(5).catch([]) });
export type Reply = z.infer<typeof Reply>;
export const replySchema = object({ say: string, remember: { type: "array", maxItems: 5, items: string } });

const keyAliases: Record<string, string> = {
  space: "Space", spacebar: "Space", " ": "Space", enter: "Enter", return: "Enter", tab: "Tab",
  escape: "Escape", esc: "Escape", backspace: "Backspace", delete: "Delete", shift: "Shift",
  up: "ArrowUp", down: "ArrowDown", left: "ArrowLeft", right: "ArrowRight",
  arrowup: "ArrowUp", arrowdown: "ArrowDown", arrowleft: "ArrowLeft", arrowright: "ArrowRight",
  home: "Home", end: "End", pageup: "PageUp", pagedown: "PageDown"
};

/**
 * Game keys only. Control, Alt and function keys are refused so the agent cannot
 * close tabs, reload, switch windows or open browser tools.
 */
export function gameKey(name: string): string | null {
  const value = name.length === 1 && name !== " " ? name.toLowerCase() : name.replace(/[\s_-]/g, "").toLowerCase() || name;
  const key = /^[a-z]$/.test(value) ? "Key" + value.toUpperCase()
    : /^[0-9]$/.test(value) ? "Digit" + value
    : /^key[a-z]$/.test(value) ? "Key" + value.slice(3).toUpperCase()
    : /^digit[0-9]$/.test(value) ? "Digit" + value.slice(5)
    : keyAliases[value];
  return key && DesktopKeySchema.safeParse(key).success ? key : null;
}

/** Convert a model position (0-1000 of the game view) to window client fractions. */
export function toWindow(area: Area, x: number, y: number) {
  const clamp = (v: number) => Math.max(0, Math.min(1, v));
  return { x: clamp(area.x + area.width * x / 1000), y: clamp(area.y + area.height * y / 1000) };
}

/** Bounded native input for one model action. Every pointer position stays inside the game view. */
export function compileAction(action: ModelAction, area: Area): DesktopAction[] | null {
  const from = toWindow(area, action.x, action.y);
  switch (action.kind) {
    case "click": return [{ kind: "click", point: from, button: "left", durationMs: Math.min(1500, Math.max(60, action.ms)) }];
    case "double_click": return [
      { kind: "click", point: from, button: "left", durationMs: 50 }, { kind: "wait", durationMs: 80 },
      { kind: "click", point: from, button: "left", durationMs: 50 }];
    case "move": return [{ kind: "move", point: from }];
    case "drag": return [{ kind: "drag", from, to: toWindow(area, action.x2, action.y2), button: "left", durationMs: Math.min(2000, Math.max(200, action.ms)) }];
    case "key": {
      const keys = action.key.split("+").map(k => gameKey(k.trim() || k));
      if (!keys.length || keys.length > 3 || keys.some(k => !k)) return null;
      return [{ kind: "hold", keys: keys as string[], buttons: [], durationMs: Math.min(2500, Math.max(60, action.ms)) }];
    }
    case "scroll": {
      const ticks = Math.max(-10, Math.min(10, action.amount));
      return ticks ? [{ kind: "move", point: from }, { kind: "scroll", ticks, axis: "vertical" }] : null;
    }
    // Relative mouse movement for camera-style games: amount is horizontal, x2-500 vertical.
    case "look": return [{ kind: "move", point: toWindow(area, 500, 500) },
      { kind: "relative-move", dx: action.amount, dy: Math.round(action.y2 - 500) }];
    case "wait": return [{ kind: "wait", durationMs: Math.max(100, action.ms) }];
  }
}

export function describeAction(a: ModelAction): string {
  const at = `(${Math.round(a.x)},${Math.round(a.y)})`;
  const body = a.kind === "key" ? `key ${a.key} ${a.ms}ms` : a.kind === "wait" ? `wait ${a.ms}ms`
    : a.kind === "drag" ? `drag ${at} to (${Math.round(a.x2)},${Math.round(a.y2)})`
    : a.kind === "scroll" ? `scroll ${a.amount} at ${at}` : a.kind === "look" ? `look ${a.amount},${Math.round(a.y2 - 500)}`
    : `${a.kind} ${at}`;
  return a.label ? `${body} [${a.label}]` : body;
}
