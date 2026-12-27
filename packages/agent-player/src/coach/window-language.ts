import { z } from "zod";
import type { Color } from "./scene.js";

// Keep text separate from executable actions. Instructions can select a small
// set of proposals, never arbitrary keys, coordinates, URLs or native commands.
const colors = ["red", "green", "blue", "yellow", "orange", "purple", "pink", "cyan", "white", "black"] as const;
const named = z.enum(colors);
export const ProbeKey = z.string().regex(/^(Key[A-Z]|Digit[0-9]|Arrow(Left|Right|Up|Down)|Space)$/);
const directions = ["left", "right", "up", "down"] as const;
export type Direction = typeof directions[number];
const direction = z.enum(directions);
export const Lesson = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("layout"), value: z.enum(["arrows", "wasd", "auto"]) }),
  z.object({ kind: z.literal("duration"), value: z.number().int().min(60).max(600) }),
  z.object({ kind: z.literal("bind"), role: z.enum([...directions, "interact", "jump", "inventory"]), key: ProbeKey }),
  z.object({ kind: z.literal("ban"), key: ProbeKey, avoid: z.boolean() }),
  z.object({ kind: z.literal("color"), role: z.enum(["player", "target"]), color: named })
]);
export type Lesson = z.infer<typeof Lesson>;
export type WindowStep =
  | { kind: "discover"; explicit: boolean }
  | { kind: "reach"; player?: Color; target?: Color }
  | { kind: "click"; target: Color }
  | { kind: "look"; direction: Direction }
  | { kind: "press"; keys: string[] }
  | { kind: "use"; role: Direction | "interact" | "jump" | "inventory" };

function normalize(raw: string) {
  return raw.toLowerCase().replace(/[’']/g, "").replace(/\b(turquoise|teal|aqua)\b/g, "cyan")
    .replace(/\bviolet\b/g, "purple").replace(/\bforwards?\b/g, "up").replace(/\bback(wards?)?\b/g, "down")
    .replace(/\s+/g, " ").trim().replace(/[.!?]+$/, "");
}
function hues(text: string) {
  return (text.match(new RegExp("\\b(" + colors.join("|") + ")\\b", "g")) ?? []) as Color[];
}
function keyCode(word: string) {
  if (/^space( ?bar)?$/.test(word)) return "Space";
  if (/^[a-z0-9]$/.test(word)) return (/\d/.test(word) ? "Digit" : "Key") + word.toUpperCase();
  const d = word.replace(/arrow| /g, "");
  return direction.safeParse(d).success ? "Arrow" + d[0]!.toUpperCase() + d.slice(1) : null;
}
export function keyName(key: string) {
  return key.replace(/^(Key|Digit)/, "").replace("Arrow", "Arrow ");
}
function axis(sentence: string) {
  return sentence.match(/\b(left|right|up|down)\b/)?.[1] as Direction | undefined;
}

export function readLesson(raw: string, currentDuration: number): Lesson {
  const text = normalize(raw).replace(/^please /, "");
  const ban = text.match(/^(never (?:use |press )?|dont (?:use |press )?|avoid |stop (?:using |pressing )|allow )(.+?)(?: again| anymore| key)?$/);
  if (ban) {
    const key = keyCode(ban[2]!.replace(/^the /, ""));
    if (key) return { kind: "ban", key, avoid: ban[1] !== "allow " };
    throw Error("Name one control to avoid, for example “Avoid Space”.");
  }
  if (/\b(instead of|not|dont|never|avoid|without|except)\b/.test(text)) {
    throw Error("Give one correction at a time. Try “Use the arrow keys instead” or “Avoid W”.");
  }
  if (/\barrow keys\b|\buse arrows\b/.test(text)) return { kind: "layout", value: "arrows" };
  if (/\bw ?a ?s ?d\b/.test(text)) return { kind: "layout", value: "wasd" };
  if (/^(try|test|use) (both|all) (controls|layouts)$/.test(text)) return { kind: "layout", value: "auto" };
  if (/\b(longer|bigger steps|further|farther|too short|underestimating)\b/.test(text))
    return { kind: "duration", value: Math.min(600, Math.round(currentDuration * 1.5)) };
  if (/\b(shorter|smaller steps|briefly|overshoot\w*|too far|less time|tap lightly)\b/.test(text))
    return { kind: "duration", value: Math.max(60, Math.round(currentDuration * .65)) };
  const color = hues(text);
  if (color.length === 1) {
    if (/\b(you|youre|i am|im|player|character|avatar|control|we are)\b/.test(text))
      return { kind: "color", role: "player", color: color[0]! };
    if (/\b(destination|goal|target|reach|towards?|collect|exit|go to)\b/.test(text))
      return { kind: "color", role: "target", color: color[0]! };
  }
  const token = "(space(?: ?bar)?|(?:left|up|right|down) arrow|arrow ?(?:left|up|right|down)|[a-z0-9])";
  // Distinguish the speaker "I" from the inventory key "I" and articles
  // from the movement key "A". A binding must name exactly one control.
  const explicit = text.match(new RegExp("\\b(?:use|press|hold|tap|with|is|using) (?:the )?" + token + "\\b"));
  const leading = text.match(new RegExp("^" + token + " (?:to |is |moves? |opens? |activates? |jumps?|interacts?|for )"));
  const key = explicit?.[1] ?? leading?.[1];
  if (/\+|\b(and|or|together|while|ctrl|shift|alt)\b/.test(text))
    throw Error("Teach one key at a time. A paired press belongs in the objective.");
  const role = /\binteract\w*|activate\b/.test(text) ? "interact" : /\bjump\w*\b/.test(text) ? "jump" :
    /\binventory\b/.test(text) ? "inventory" : axis(text);
  if (key && role) return { kind: "bind", key: keyCode(key)!, role };
  throw Error("I couldn't map that correction. Try “W moves forward”, “The player is blue”, “Hold keys longer” or “Use the arrow keys instead”.");
}

export function explainLesson(l: Lesson) {
  switch (l.kind) {
    case "ban": return (l.avoid ? "Avoid " : "Allow ") + keyName(l.key);
    case "layout": return "Movement probes use " + ({ arrows: "arrow keys", wasd: "WASD", auto: "both layouts" })[l.value];
    case "duration": return "Hold controls for about " + l.value + " ms";
    case "bind": return "Try " + keyName(l.key) + " for " + l.role;
    case "color": return "Track the " + l.color + " " + l.role;
  }
}

function step(text: string): WindowStep | undefined {
  const color = hues(text);
  if (/\b(click\w*|select\w*)\b/.test(text)) {
    if (color.length !== 1 || !new RegExp("^(click|select) (on )?(the )?" + color[0] + "( button| square| circle| object| target| icon)?$").test(text))
      throw Error("Use a direct request such as “Click the yellow button”. I can't interpret click conditions.");
    return { kind: "click", target: color[0]! };
  }
  if (/^(press|hold|tap)( the)? /.test(text)) {
    const inputs = text.replace(/^(press|hold|tap)( the)? /, "").split(/ (?:to|for) /)[0]!
      .replace(/ (?:key|keys|together|at once)$/, "").split(/\s*\+\s*| and /);
    const keys = [...new Set(inputs.map(keyCode))];
    if (keys.length > 2 || keys.some(k => !k)) throw Error("Use one game key or a pair, e.g. “Press W and Space”.");
    return { kind: "press", keys: keys as string[] };
  }
  const dir = axis(text);
  if (dir && /\b(look|turn|camera|pan)\b/.test(text)) return { kind: "look", direction: dir };
  if (color.length && /\b(reach|move|walk|approach|go|guide|navigate|touch|collect|towards?|bring|get|find)\b/.test(text)) {
    if (color.length > 2 || color[0] === color[1]) throw Error("Give the player and destination two distinct colors.");
    return color.length === 1 ? { kind: "reach", target: color[0]! } :
      { kind: "reach", player: color[0]!, target: color[1]! };
  }
  if (dir && /\b(move|go|walk|step|run)\b/.test(text)) return { kind: "use", role: dir };
  if (/\b(jump|inventory|interact)\b/.test(text)) {
    return { kind: "use", role: text.includes("inventory") ? "inventory" : text.includes("jump") ? "jump" : "interact" };
  }
  if (/\b(reach|go to|move to)\b.*\b(target|destination|goal|exit)\b/.test(text)) return { kind: "reach" };
  if (/\b(learn|explore|discover|test|investigate|figure out|find out)\b/.test(text) && /\b(controls?|movement|game|keys?)\b/.test(text))
    return { kind: "discover", explicit: true };
}

export function windowGoal(raw: string): WindowStep[] {
  const text = normalize(raw).replace(/^please /, "");
  if (!text || /\b(no|stop|pause|halt|cant|cannot|shouldnt|wont|unless|until|if|only when|avoid|dont|not|never|without|instead|except|alt|ctrl|control key|escape|delete|purchase|pay|buy|trade|send|chat|password|login|sign in|script|run code|install)\b/.test(text)) {
    throw Error("Describe a positive in-game objective. Use the coaching box for restrictions such as “Avoid Space”.");
  }
  const parts = text.split(/[, ]+(?:and )?then /);
  const steps = parts.map(step);
  if (steps.length > 4 || (steps.length > 1 && steps.some(s => !s))) throw Error("Use up to four recognizable steps separated by “then”.");
  // Preserve an open-ended objective but limit behavior to investigating inputs.
  // Visual activity is insufficient evidence of satisfying an unknown request.
  return steps.map(s => s ?? { kind: "discover", explicit: false });
}
