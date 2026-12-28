import { z } from "zod";
import { resemblance, signature, around, type Frame } from "./frames.js";
import { Turn, type ModelAction } from "./protocol.js";
import { ReflexPlan } from "./reflex.js";

/** Everything the agent keeps about one game between sessions. */
const Note = z.object({ id: z.string(), text: z.string().max(300), source: z.enum(["user", "agent"]), at: z.string() });
const Spot = z.object({ x: z.number(), y: z.number(), pixels: z.array(z.number()) });
const Step = z.object({
  id: z.string(), name: z.string().max(60), objective: z.string().max(500), screen: z.array(z.number()),
  spots: z.array(Spot).min(1).max(8), actions: Turn.shape.actions, uses: z.number(), misses: z.number()
});
export const Knowledge = z.object({
  notes: z.array(Note).max(80).default([]),
  messages: z.array(z.object({ text: z.string().max(1000), at: z.string() })).max(40).default([]),
  steps: z.array(Step).max(24).default([]),
  reflex: ReflexPlan.nullable().default(null)
});
export type Knowledge = z.infer<typeof Knowledge>;
export type Step = z.infer<typeof Step>;
export const emptyKnowledge = (): Knowledge => ({ notes: [], messages: [], steps: [], reflex: null });

const simplify = (text: string) => text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();

export function addNote(knowledge: Knowledge, text: string, source: "user" | "agent", now = new Date()) {
  const value = text.trim().slice(0, 300);
  if (!value || knowledge.notes.some(n => simplify(n.text) === simplify(value))) return false;
  knowledge.notes.push({ id: "note-" + now.getTime().toString(36) + "-" + knowledge.notes.length, text: value, source, at: now.toISOString() });
  while (knowledge.notes.length > 80) {
    const oldest = knowledge.notes.findIndex(n => n.source === "agent");
    knowledge.notes.splice(oldest < 0 ? 0 : oldest, 1);
  }
  return true;
}

export function addMessage(knowledge: Knowledge, text: string, now = new Date()) {
  knowledge.messages.push({ text: text.slice(0, 1000), at: now.toISOString() });
  if (knowledge.messages.length > 40) knowledge.messages.splice(0, knowledge.messages.length - 40);
}

const spotArea = (x: number, y: number) => around(x, y, 0.09, 0.06);
const spotPixels = (frame: Frame, x: number, y: number) => signature(frame, spotArea(x, y), 8, 6);
const pressed = (actions: ModelAction[]) => actions.filter(a => a.kind === "click" || a.kind === "double_click" || a.kind === "drag");

/** Remember a navigation step together with what the screen looked like before it. */
export function learnStep(knowledge: Knowledge, name: string, objective: string, frame: Frame, actions: ModelAction[], now = new Date()) {
  const clicks = pressed(actions);
  if (!name || !clicks.length || actions.some(a => a.kind === "key" && a.ms > 500)) return false;
  const step: Step = {
    id: "step-" + now.getTime().toString(36), name, objective: simplify(objective).slice(0, 500), screen: signature(frame),
    spots: clicks.slice(0, 8).map(a => ({ x: a.x / 1000, y: a.y / 1000, pixels: spotPixels(frame, a.x / 1000, a.y / 1000) })),
    actions, uses: 0, misses: 0
  };
  knowledge.steps = knowledge.steps.filter(s => !(s.objective === step.objective && s.name === name));
  knowledge.steps.push(step);
  if (knowledge.steps.length > 24) knowledge.steps.shift();
  return true;
}

export function stepMatches(step: Step, frame: Frame, clicksOnly = false) {
  return (clicksOnly || resemblance(step.screen, signature(frame)) >= 0.9) &&
    step.spots.every(s => resemblance(s.pixels, spotPixels(frame, s.x, s.y)) >= 0.85);
}

/** A remembered step for this screen and objective, usable without any model call. */
export function findStep(knowledge: Knowledge, objective: string, frame: Frame, skip: ReadonlySet<string>) {
  const goal = simplify(objective).slice(0, 500);
  return knowledge.steps.find(s => !skip.has(s.id) && s.objective === goal && stepMatches(s, frame));
}

/** True while the point the model wants to press still looks as it did. */
export function stillThere(before: Frame, now: Frame, action: ModelAction) {
  if (action.kind !== "click" && action.kind !== "double_click") return true;
  return resemblance(spotPixels(before, action.x / 1000, action.y / 1000), spotPixels(now, action.x / 1000, action.y / 1000)) >= 0.6;
}
