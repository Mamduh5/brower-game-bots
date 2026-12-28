import { z } from "zod";
import { screenKinds, type ScreenKind } from "./protocol.js";
import { cutPatch, findPatch, Patch, type Gray, type Rect } from "./recognize.js";
import { ReflexPlan } from "./reflex.js";

/**
 * A skill is what the bot can do on one kind of screen without the model: how to
 * recognise the screen and what to do there. The model describes a screen while
 * it plays; the pictures are cut from the bot's own screenshots and every use is
 * scored, so a skill has to earn its place.
 */
const rect = z.object({ x1: z.number(), y1: z.number(), x2: z.number(), y2: z.number() });
/** One way of handling live play: a reflex, or leaving the controls alone. */
const Policy = z.object({ reflex: ReflexPlan.nullable(), wins: z.number(), losses: z.number() });
export type Policy = z.infer<typeof Policy>;
export const Skill = z.object({
  id: z.string(), name: z.string().max(60), kind: z.enum(screenKinds),
  anchors: z.array(Patch).min(1).max(3),
  /** The button that continues playing from a menu or result screen. */
  advance: Patch.nullable(),
  /** Where the choices are on a choice screen. */
  slots: z.array(rect).max(6),
  plays: z.array(Policy).max(6),
  uses: z.number(), ok: z.number(), fail: z.number(),
  status: z.enum(["unverified", "validated", "failed"]),
  learnedAt: z.string()
});
export type Skill = z.infer<typeof Skill>;
/** A choice seen on a choice screen, and how much it is wanted. */
export const Card = z.object({ patch: Patch, label: z.string().max(80), value: z.number(), seen: z.number() });
export type Card = z.infer<typeof Card>;

/** What the model says about the screen it is looking at. */
export interface ScreenReport {
  name: string;
  kind: ScreenKind;
  anchors: Rect[];
  advance: { x: number; y: number };
  options: (Rect & { label: string; value: number })[];
}
export interface Library { skills: Skill[]; cards: Card[] }
export interface Seen { kind: ScreenKind; image: Gray }

const enough = 0.82, cardEnough = 0.85;
const overlay: ScreenKind[] = ["choice", "win", "loss"];
const priority: Record<ScreenKind, number> = { choice: 5, win: 4, loss: 4, menu: 3, play: 1, other: 0 };

export interface Hit { skill: Skill; score: number; dx: number; dy: number }

/** All anchors must be found, and have moved together. */
export function matchSkill(skill: Skill, image: Gray): Hit | null {
  let dx = 0, dy = 0, score = 1;
  for (const [i, anchor] of skill.anchors.entries()) {
    const found = i ? findPatch(image, anchor, 5, 5, { dx, dy }) : findPatch(image, anchor);
    if (found.score < enough) return null;
    if (!i) ({ dx, dy } = found);
    score = Math.min(score, found.score);
  }
  return { skill, score, dx, dy };
}

/** The skill for this screen. A dialog drawn over the game wins over the game behind it. */
export function recognize(library: Library, image: Gray): Hit | null {
  let best: Hit | null = null;
  for (const skill of library.skills) {
    if (skill.status === "failed") continue;
    if (best && priority[skill.kind] < priority[best.skill.kind]) continue;
    const hit = matchSkill(skill, image);
    if (!hit) continue;
    if (!best || priority[skill.kind] > priority[best.skill.kind] || hit.score > best.score) best = hit;
  }
  return best;
}

export interface Pick { x: number; y: number; label: string; value: number; known: boolean }
/** Value every choice on screen from what was learned about it; unknown ones are middling. */
export function choose(library: Library, hit: Hit, image: Gray): Pick[] {
  return hit.skill.slots.map(slot => {
    const x = (slot.x1 + slot.x2) / 2 + hit.dx / image.width * 1000, y = (slot.y1 + slot.y2) / 2 + hit.dy / image.height * 1000;
    let best: { card: Card; score: number; x: number; y: number } | undefined;
    for (const card of library.cards) {
      // Search for the card inside this slot, wherever in the list it was first seen.
      const moved = { ...card.patch, x, y };
      const found = findPatch(image, moved, 8, 14);
      if (found.score >= cardEnough && (!best || found.score > best.score))
        best = { card, score: found.score, x: x + found.dx / image.width * 1000, y: y + found.dy / image.height * 1000 };
    }
    return best ? { x: best.x, y: best.y, label: best.card.label, value: best.card.value, known: true }
      : { x, y, label: "", value: 5, known: false };
  });
}

export interface Learned { skill: Skill | null; problem: string }
const cut = (image: Gray, x: number, y: number) => cutPatch(image, { x1: x - 40, y1: y - 18, x2: x + 40, y2: y + 18 });

/**
 * Turn the model's description of `image` into a skill, or refresh the one that
 * already recognises it. Anchors that also appear on a screen of another kind
 * are dropped, because they would not tell the two apart.
 */
export function learnScreen(library: Library, report: ScreenReport, image: Gray, others: readonly Seen[],
  clicked?: { x: number; y: number }, now = new Date()): Learned {
  const { kind } = report, name = report.name.trim().slice(0, 60);
  if (kind === "other" || !name) return { skill: null, problem: "" };

  if (kind === "choice") for (const option of report.options) {
    const patch = cutPatch(image, option);
    if (!patch || !option.label) continue;
    const known = library.cards.find(c => Math.abs(c.patch.w - patch.w) <= 6 &&
      findPatch(image, { ...c.patch, x: patch.x, y: patch.y }, 4, 4).score >= cardEnough);
    if (known) { known.value = option.value; known.label = option.label; known.seen++; }
    else library.cards.push({ patch, label: option.label, value: option.value, seen: 1 });
  }
  while (library.cards.length > 60) library.cards.splice(library.cards.indexOf([...library.cards].sort((a, b) => a.seen - b.seen)[0]!), 1);

  const slots = kind === "choice" ? report.options.map(({ x1, y1, x2, y2 }) => ({ x1, y1, x2, y2 })) : [];
  const point = report.advance.x || report.advance.y ? report.advance : clicked;
  const advance = point && (kind === "menu" || kind === "win" || kind === "loss") ? cut(image, point.x, point.y) : null;

  // A skill of another kind that also "recognises" this screen would act wrongly here.
  for (const other of library.skills) {
    if (other.kind === kind || other.status === "failed" || (other.kind === "play" && overlay.includes(kind)) || !matchSkill(other, image)) continue;
    const telling = other.anchors.filter(a => findPatch(image, a).score < enough);
    if (telling.length) other.anchors = telling;
    else if (other.status !== "validated") other.status = "failed";
  }

  const current = library.skills.find(s => s.kind === kind && s.status !== "failed" && matchSkill(s, image));
  if (current) {
    if (advance && (!current.ok || current.fail)) current.advance = advance;
    if (slots.length >= current.slots.length && slots.length) current.slots = slots;
    return { skill: current, problem: "" };
  }

  const distinct = report.anchors.flatMap(a => {
    const patch = cutPatch(image, a);
    if (!patch) return [];
    const elsewhere = others.some(o => o.kind !== kind && o.kind !== "other" && !(kind === "play" && overlay.includes(o.kind)) &&
      findPatch(o.image, patch, 6, 12).score >= enough);
    return elsewhere ? [] : [patch];
  }).slice(0, 3);
  // The button itself is a fair way to recognise a screen when nothing else was usable.
  if (!distinct.length && advance) distinct.push(advance);
  if (!distinct.length) return { skill: null, problem: `Nothing distinctive enough to recognise the "${name}" screen again.` };
  // A result screen is worth knowing even without its button.
  if (kind === "menu" && !advance) return { skill: null, problem: "" };
  if (kind === "choice" && !slots.length) return { skill: null, problem: "" };

  const skill: Skill = {
    id: "skill-" + now.getTime().toString(36) + "-" + library.skills.length, name, kind, anchors: distinct, advance, slots, plays: [],
    uses: 0, ok: 0, fail: 0, status: "unverified", learnedAt: now.toISOString()
  };
  // Keep a few looks of the same screen; drop failed ones first, then the least proven.
  const same = library.skills.filter(s => s.name === name && s.kind === kind)
    .sort((a, b) => Number(a.status !== "failed") - Number(b.status !== "failed") || a.ok - b.ok);
  if (same.length >= 3) library.skills.splice(library.skills.indexOf(same[0]!), 1);
  library.skills.push(skill);
  while (library.skills.length > 30) {
    const worst = [...library.skills].sort((a, b) => Number(a.status === "validated") - Number(b.status === "validated") || a.uses - b.uses)[0]!;
    library.skills.splice(library.skills.indexOf(worst), 1);
  }
  return { skill, problem: "" };
}

/** Score a use. A skill that keeps failing is kept for the record but no longer run. */
export function scoreSkill(skill: Skill, worked: boolean) {
  if (worked) { skill.ok++; if (skill.ok >= 2) skill.status = "validated"; }
  else { skill.fail++; if (skill.fail >= 2 && skill.fail > skill.ok) skill.status = "failed"; }
}

const same = (a: Policy["reflex"], b: Policy["reflex"]) =>
  a === null || b === null ? a === b : a.type === b.type && a.control === b.control && a.description === b.description;

/** Remember a way of playing that was actually in use. One that has ever won is kept over any that has not. */
export function addPolicy(skill: Skill, reflex: Policy["reflex"]) {
  const known = skill.plays.find(p => same(p.reflex, reflex));
  if (known) { if (!known.wins) known.reflex = reflex; return known; }
  const policy: Policy = { reflex, wins: 0, losses: 0 };
  if (skill.plays.length >= 6) {
    const worst = [...skill.plays].sort((a, b) => Number(a.wins > 0) - Number(b.wins > 0) || score(a) - score(b))[0]!;
    skill.plays.splice(skill.plays.indexOf(worst), 1);
  }
  skill.plays.push(policy);
  return policy;
}

/** Laplace-smoothed win rate, so an untried way of playing gets its chance. */
export const score = (p: Policy) => (p.wins + 1) / (p.wins + p.losses + 2);
/**
 * The way to play next. After a defeat, ways that have not just failed come
 * first; among equals, the best record, then the one set up last.
 */
export const bestPolicy = (skill: Skill, justLost: ReadonlyMap<Policy, number> = new Map()): Policy | undefined =>
  [...skill.plays].reverse().sort((a, b) => (justLost.get(a) ?? 0) - (justLost.get(b) ?? 0) || score(b) - score(a) || b.wins - a.wins)[0];
