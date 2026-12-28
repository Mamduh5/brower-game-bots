import { z } from "zod";
import { resemblance, signature, around, type Frame } from "./frames.js";
import type { ModelAction } from "./protocol.js";
import { PilotProfile } from "./pilot/profile.js";
import { ReflexPlan } from "./reflex.js";
import { Card, Skill } from "./skills.js";

/** Everything the agent keeps about one game between sessions. */
const Note = z.object({ id: z.string(), text: z.string().max(300), source: z.enum(["user", "agent"]), at: z.string() });
export const Knowledge = z.object({
  notes: z.array(Note).max(80).default([]),
  messages: z.array(z.object({ text: z.string().max(1000), at: z.string() })).max(40).default([]),
  reflex: ReflexPlan.nullable().default(null),
  /** Screens the bot can handle by itself. */
  skills: z.array(Skill).max(30).default([]),
  cards: z.array(Card).max(60).default([]),
  /** How live play is steered, when this game needs it. */
  pilot: PilotProfile.nullable().default(null),
  /** Objectives the model has read, with the stage clears each asks for (0: none). */
  goals: z.array(z.object({ objective: z.string().max(500), wins: z.number().int().min(0).max(100) })).max(20).default([])
});
export type Knowledge = z.infer<typeof Knowledge>;
export const emptyKnowledge = (): Knowledge => ({ notes: [], messages: [], reflex: null, skills: [], cards: [], pilot: null, goals: [] });

const simplify = (text: string) => text.toLowerCase().replace(/[^\p{L}\p{M}\p{N}]+/gu, " ").trim();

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

const goalKey = (objective: string) => simplify(objective).slice(0, 500);
/** Undefined for an objective the model has not read yet. */
export const goalFor = (knowledge: Knowledge, objective: string) => knowledge.goals.find(g => g.objective === goalKey(objective))?.wins;

export function setGoal(knowledge: Knowledge, objective: string, wins: number) {
  const key = goalKey(objective);
  // A later step may not mention the count again; that does not erase it.
  const count = Math.max(0, Math.min(100, Math.round(wins))) || (goalFor(knowledge, objective) ?? 0);
  knowledge.goals = [...knowledge.goals.filter(g => g.objective !== key), { objective: key, wins: count }].slice(-20);
}

const spotPixels = (frame: Frame, x: number, y: number) => signature(frame, around(x, y, 0.09, 0.06), 8, 6);

/** True while the point the model wants to press still looks as it did. */
export function stillThere(before: Frame, now: Frame, action: ModelAction) {
  if (action.kind !== "click" && action.kind !== "double_click") return true;
  return resemblance(spotPixels(before, action.x / 1000, action.y / 1000), spotPixels(now, action.x / 1000, action.y / 1000)) >= 0.6;
}
