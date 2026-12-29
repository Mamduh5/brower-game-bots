import { z } from "zod";
import { screenKinds, type ScreenKind } from "./protocol.js";
import type { Frame } from "./frames.js";
import { cutPatch, locate, matchWidth, Patch, View, type Gray, type Rect } from "./recognize.js";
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
  /** Size of the picture this was learned on. Older records did not keep it. */
  size: z.object({ width: z.number(), height: z.number() }).optional(),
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

export const enough = 0.82;
const cardEnough = 0.85;
const overlay: ScreenKind[] = ["choice", "win", "loss"];
const priority: Record<ScreenKind, number> = { choice: 5, win: 4, loss: 4, menu: 3, play: 1, other: 0 };

/** `spots` are where the anchors were found, in pixels of `image`. */
export interface Hit { skill: Skill; score: number; scale: number; image: Gray; spots: { x: number; y: number }[] }

/**
 * All anchors must be found, and be where a page would put them: something fixed
 * to the left edge, the centre or the right edge stays there when the window
 * changes width, and what was above stays above.
 */
export function matchSkill(skill: Skill, image: Gray, scale = 1): Hit | null {
  const width = skill.size?.width ?? matchWidth, extra = image.width - width, spots: { x: number; y: number }[] = [];
  let score = 1;
  for (const [i, anchor] of skill.anchors.entries()) {
    const found = locate(image, anchor);
    if (found.score < enough) return null;
    const moved = found.x - anchor.x / 1000 * width;
    if (Math.min(Math.abs(moved), Math.abs(moved - extra / 2), Math.abs(moved - extra)) > 24) return null;
    if (i) {
      const first = skill.anchors[0]!, learned = anchor.y - first.y;
      if (Math.abs(learned) > 80 && Math.sign(found.y - spots[0]!.y) !== Math.sign(learned)) return null;
    }
    spots.push({ x: found.x, y: found.y });
    score = Math.min(score, found.score);
  }
  return { skill, score, scale, image, spots };
}

const better = (a: Hit, b: Hit | null) => !b || priority[a.skill.kind] > priority[b.skill.kind] ||
  (priority[a.skill.kind] === priority[b.skill.kind] && a.score > b.score);

/** The skill for this screen at one size. A dialog drawn over the game wins over the game behind it. */
function recognizeAt(library: Library, view: View, scale: number): Hit | null {
  const image = view.at(scale);
  let best: Hit | null = null;
  for (const skill of library.skills) {
    if (skill.status === "failed" || (best && priority[skill.kind] < priority[best.skill.kind])) continue;
    const hit = matchSkill(skill, image, scale);
    if (hit && better(hit, best)) best = hit;
  }
  return best;
}

/** Sizes to try when a screen is not found at a usual one, nearest first. */
const sizes = Array.from({ length: 14 }, (_, k) => k + 1).flatMap(k => [1.04 ** k, 1.04 ** -k]);

/** The skill for this screen at one of the sizes that worked recently. */
export function recognize(library: Library, view: View, usual: readonly number[] = [1]): Hit | null {
  if (!library.skills.length) return null;
  for (const scale of usual) {
    const hit = recognizeAt(library, view, scale);
    if (hit) return hit;
  }
  return null;
}

/**
 * A panel of small text that appears in the middle of play. Its lettering is a
 * few pixels high, so where it happens to fall between the pixels of the reduced
 * picture can spoil the match; the picture is also tried nudged by a pixel or two.
 */
export function recognizePanel(library: Library, frame: Frame, usual: readonly number[] = [1]): Hit | null {
  const hit = recognize(library, new View(frame), usual);
  if (hit) return hit;
  const panels = { ...library, skills: library.skills.filter(s => s.kind === "choice") };
  if (!panels.skills.length) return null;
  for (const [dx, dy] of [[1, 2], [1, 1], [0, 2]] as const) {
    const found = recognize(panels, new View(nudged(frame, dx, dy)), usual.slice(0, 1));
    if (found) return found;
  }
  return null;
}

function nudged(frame: Frame, dx: number, dy: number): Frame {
  const data = Buffer.alloc(frame.data.length), row = frame.width * 4;
  for (let y = 0; y < frame.height; y++) {
    const from = Math.min(frame.height - 1, y + dy) * row;
    frame.data.copy(data, y * row, from + dx * 4, from + row);
  }
  return { width: frame.width, height: frame.height, data };
}

/**
 * Look for a learned screen at other sizes, then fine-tune the best one. It
 * pauses between sizes so that stopping the bot is not held up.
 */
export async function searchSizes(library: Library, view: View): Promise<Hit | null> {
  if (!library.skills.length) return null;
  let best: Hit | null = null;
  for (const scale of sizes) {
    const hit = recognizeAt(library, view, scale);
    if (hit && better(hit, best)) best = hit;
    if (best && best.score >= 0.92) break;
    await new Promise(resolve => setImmediate(resolve));
  }
  if (!best) return null;
  // The exact size lies between two of the steps.
  let tuned = best;
  for (const factor of [0.98, 1.02, 0.99, 1.01]) {
    const other = matchSkill(best.skill, view.at(best.scale * factor), best.scale * factor);
    if (other && other.score > tuned.score) tuned = other;
  }
  return tuned;
}

/** How near each skill came, for working out why a screen was not recognised. */
export const closest = (library: Library, image: Gray) => library.skills.filter(s => s.status !== "failed")
  .map(s => `${s.name}: ${s.anchors.map(a => locate(image, a).score.toFixed(2)).join("/")}`);

/** Where a patch is on the screen a skill was recognised on, in 0-1000 of the view. */
export function placeOf(hit: Hit, patch: Patch, least = 0.8) {
  const found = locate(hit.image, patch);
  return found.score < least ? null : { x: found.x / hit.image.width * 1000, y: found.y / hit.image.height * 1000 };
}

/**
 * Where a button is on the current screen. A button's lettering is a few pixels
 * high, so as with panels the picture is also tried nudged by a pixel or two.
 */
export function placeButton(hit: Hit, frame: Frame, patch: Patch, least: number) {
  const direct = placeOf(hit, patch, least);
  if (direct) return direct;
  for (const [dx, dy] of [[2, 1], [0, 1], [0, 2], [1, 1]] as const) {
    const found = placeOf({ ...hit, image: new View(nudged(frame, dx, dy)).at(hit.scale) }, patch, least);
    if (found) return found;
  }
  return null;
}

export interface Pick { x: number; y: number; label: string; value: number; known: boolean }
/**
 * Value every choice on screen from what was learned about it; unknown ones are
 * middling. Known cards are searched for below the heading, wherever they are.
 */
export function choose(library: Library, hit: Hit): Pick[] {
  const { image, skill } = hit, heading = hit.spots[0]!;
  const found: (Pick & { score: number; px: number; py: number })[] = [];
  for (const card of library.cards) {
    const below = { x: heading.x, y: (heading.y + image.height) / 2, rx: 140 + card.patch.w / 2, ry: (image.height - heading.y) / 2 };
    const match = locate(image, card.patch, below);
    if (match.score < cardEnough || match.y <= heading.y) continue;
    const pick = { x: match.x / image.width * 1000, y: match.y / image.height * 1000, px: match.x, py: match.y,
      label: card.label, value: card.value, known: true, score: match.score };
    // Two learned cards matching one place: the closer picture is the card.
    const clash = found.findIndex(other => Math.abs(other.px - pick.px) < 40 && Math.abs(other.py - pick.py) < 10);
    if (clash < 0) found.push(pick);
    else if (found[clash]!.score < pick.score) found[clash] = pick;
  }
  const picks: Pick[] = found.sort((a, b) => a.py - b.py || a.px - b.px).map(({ x, y, label, value, known }) => ({ x, y, label, value, known }));
  // The rest of the places, measured from the heading, are choices not met before.
  const anchor = skill.anchors[0]!, width = skill.size?.width ?? matchWidth, height = skill.size?.height ?? image.height;
  for (const slot of skill.slots) {
    if (picks.length >= skill.slots.length) break;
    const x = heading.x + ((slot.x1 + slot.x2) / 2 - anchor.x) / 1000 * width;
    const y = heading.y + ((slot.y1 + slot.y2) / 2 - anchor.y) / 1000 * height;
    if (!found.some(card => Math.abs(card.px - x) < 40 && Math.abs(card.py - y) < 16))
      picks.push({ x: x / image.width * 1000, y: y / image.height * 1000, label: "", value: 5, known: false });
  }
  return picks;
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
  const scale = image.width / matchWidth;

  if (kind === "choice") for (const option of report.options) {
    const patch = cutPatch(image, option);
    if (!patch || !option.label) continue;
    const near = { x: patch.x / 1000 * image.width, y: patch.y / 1000 * image.height, rx: 4, ry: 4 };
    const known = library.cards.find(c => Math.abs(c.patch.w - patch.w) <= 6 && locate(image, c.patch, { ...near, rx: near.rx + 3, ry: near.ry + 3 }).score >= cardEnough);
    if (known) { known.value = option.value; known.label = option.label; known.seen++; }
    else library.cards.push({ patch, label: option.label, value: option.value, seen: 1 });
  }
  while (library.cards.length > 60) library.cards.splice(library.cards.indexOf([...library.cards].sort((a, b) => a.seen - b.seen)[0]!), 1);

  const slots = kind === "choice" ? report.options.map(({ x1, y1, x2, y2 }) => ({ x1, y1, x2, y2 })) : [];
  const point = report.advance.x || report.advance.y ? report.advance : clicked;
  const advance = point && (kind === "menu" || kind === "win" || kind === "loss") ? cut(image, point.x, point.y) : null;

  // A skill of another kind that also "recognises" this screen would act wrongly here.
  for (const other of library.skills) {
    if (other.kind === kind || other.status === "failed" || (other.kind === "play" && overlay.includes(kind)) || !matchSkill(other, image, scale)) continue;
    const telling = other.anchors.filter(a => locate(image, a).score < enough);
    if (telling.length) other.anchors = telling;
    else if (other.status !== "validated") other.status = "failed";
  }

  const current = library.skills.find(s => s.kind === kind && s.status !== "failed" && matchSkill(s, image, scale));
  if (current) {
    if (advance && (!current.ok || current.fail)) current.advance = advance;
    // Slots are measured on the picture the anchors came from.
    if (slots.length >= current.slots.length && slots.length && (current.size?.width ?? image.width) === image.width) {
      current.slots = slots;
      current.size = { width: image.width, height: image.height };
    }
    return { skill: current, problem: "" };
  }

  const distinct = report.anchors.flatMap(a => {
    const patch = cutPatch(image, a);
    if (!patch) return [];
    const elsewhere = others.some(o => o.kind !== kind && o.kind !== "other" && !(kind === "play" && overlay.includes(o.kind)) &&
      locate(o.image, patch).score >= enough);
    return elsewhere ? [] : [patch];
  }).slice(0, 3);
  // The button itself is a fair way to recognise a screen when nothing else was usable.
  if (!distinct.length && advance) distinct.push(advance);
  if (!distinct.length) return { skill: null, problem: `Nothing distinctive enough to recognise the "${name}" screen again.` };
  // A result screen is worth knowing even without its button.
  if (kind === "menu" && !advance) return { skill: null, problem: "" };
  if (kind === "choice" && !slots.length) return { skill: null, problem: "" };

  const skill: Skill = {
    id: "skill-" + now.getTime().toString(36) + "-" + library.skills.length, name, kind, anchors: distinct, advance, slots,
    size: { width: image.width, height: image.height }, plays: [], uses: 0, ok: 0, fail: 0, status: "unverified", learnedAt: now.toISOString()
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
