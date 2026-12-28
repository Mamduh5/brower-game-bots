import { z } from "zod";
import type { Frame } from "../frames.js";
import { alike, segment, type Blob } from "./vision.js";

/**
 * What the bot has learned about playing one game in real time: how it is
 * controlled and what each kind of thing means. The model teaches it from
 * screenshots and the bot corrects it from its own deaths and contacts.
 */
export const roles = ["food", "threat", "by_size", "obstacle", "ignore"] as const;
export type Role = typeof roles[number];
export const explorations = ["wander", "up", "down", "left", "right", "stay"] as const;
export const triggers = ["threat_near", "food_near", "often"] as const;

export const Kind = z.object({
  name: z.string().max(40), role: z.enum(roles),
  colours: z.array(z.number()).length(64),
  /** Square root of its pixels over the view width. */
  size: z.number(),
  /** Who said so: the model, the user's words through it, or the bot's own experience. */
  source: z.enum(["model", "experience"]),
  deaths: z.number().default(0), eaten: z.number().default(0)
});
export type Kind = z.infer<typeof Kind>;

const fraction = z.number().min(0).max(1);
export const PilotProfile = z.object({
  /** Off for games that do not need steering. */
  enabled: z.boolean().default(true),
  control: z.enum(["keys", "pointer"]).default("keys"),
  keys: z.object({ up: z.string(), down: z.string(), left: z.string(), right: z.string() })
    .default({ up: "KeyW", down: "KeyS", left: "KeyA", right: "KeyD" }),
  /** Keep the pointer on the nearest threat, for games that shoot where it points. */
  aim: z.boolean().default(false),
  /** Where the controlled character is, as fractions of the view. */
  player: z.object({ x: fraction, y: fraction }).default({ x: 0.5, y: 0.5 }),
  kinds: z.array(Kind).max(30).default([]),
  /** How to treat things not learned yet, smaller or not smaller than the player. */
  small: z.enum(["seek", "avoid", "ignore"]).default("seek"),
  large: z.enum(["avoid", "ignore"]).default("avoid"),
  explore: z.enum(explorations).default("wander"),
  caution: z.number().min(0).max(10).default(5),
  greed: z.number().min(0).max(10).default(5),
  abilities: z.array(z.object({ key: z.string(), when: z.enum(triggers) })).max(6).default([]),
  ignore: z.array(z.object({ x1: fraction, y1: fraction, x2: fraction, y2: fraction })).max(12).default([]),
  attempts: z.array(z.object({ at: z.string(), seconds: z.number(), eaten: z.number(), nearest: z.string().max(40) })).max(60).default([])
});
export type PilotProfile = z.infer<typeof PilotProfile>;
export const newProfile = (): PilotProfile => PilotProfile.parse({});

const sizeOf = (blob: Blob, width: number) => Math.sqrt(blob.area) / width;

/** The learned kind a thing looks like, if any. */
export function kindOf(profile: PilotProfile, blob: Blob, width: number): Kind | undefined {
  const size = sizeOf(blob, width);
  let best: Kind | undefined, score = 0.55;
  for (const kind of profile.kinds) {
    // Things judged by size come in all sizes; the rest keep roughly one.
    const ratio = size / kind.size;
    if (kind.role !== "by_size" && (ratio > 2.2 || ratio < 0.45)) continue;
    const found = alike(kind.colours, blob.colours);
    if (found > score) { score = found; best = kind; }
  }
  return best;
}

/**
 * Remember what a thing looks like under a name. The latest teaching wins:
 * anything known that looks the same is one kind with the new meaning.
 */
export function learnKind(profile: PilotProfile, name: string, role: Role, blob: Blob, width: number, source: Kind["source"]) {
  const label = name.trim().slice(0, 40) || role;
  const size = sizeOf(blob, width), colours = [...blob.colours].map(v => Math.round(v * 1000) / 1000);
  const looks = (k: Kind) => alike(k.colours, colours);
  // Specks differ in size mostly by their glow, so their colour decides.
  const sized = (k: Kind) => k.size < 0.012 && size < 0.012 || k.size / size < 1.6 && size / k.size < 1.6;
  const same = profile.kinds.filter(k => looks(k) > 0.72 && sized(k)
    || k.name.toLowerCase() === label.toLowerCase() && looks(k) > 0.45).sort((a, b) => looks(b) - looks(a));
  const [first, ...others] = same;
  if (first) {
    first.name = label; first.role = role; first.source = source;
    first.colours = first.colours.map((v, i) => Math.round((v * 0.6 + colours[i]! * 0.4) * 1000) / 1000);
    first.size = first.size * 0.6 + size * 0.4;
    for (const other of others) { first.deaths += other.deaths; first.eaten += other.eaten; }
    profile.kinds = profile.kinds.filter(k => !others.includes(k));
    return first;
  }
  const kind: Kind = { name: label, role, colours, size, source, deaths: 0, eaten: 0 };
  profile.kinds.push(kind);
  // Keep the most useful: what has mattered in play.
  if (profile.kinds.length > 30) profile.kinds.splice(profile.kinds.indexOf(
    [...profile.kinds].sort((a, b) => a.eaten + a.deaths - b.eaten - b.deaths)[0]!), 1);
  return kind;
}

/** Rectangles are 0-1000 of the screenshot the model saw. */
export interface Example { x1: number; y1: number; x2: number; y2: number; name: string; role: Role }

/** Take the appearance of each pointed-at thing from that screenshot. */
export function learnExamples(profile: PilotProfile, frame: Frame, examples: readonly Example[]) {
  const { blobs } = segment(frame);
  const problems: string[] = [];
  for (const example of examples) {
    const left = Math.min(example.x1, example.x2) / 1000 * frame.width - 4, right = Math.max(example.x1, example.x2) / 1000 * frame.width + 4;
    const top = Math.min(example.y1, example.y2) / 1000 * frame.height - 4, bottom = Math.max(example.y1, example.y2) / 1000 * frame.height + 4;
    const cx = (left + right) / 2, cy = (top + bottom) / 2, limit = (right - left) * (bottom - top);
    // The player's own look must not be taught as something else in the world.
    const px = profile.player.x * frame.width, py = profile.player.y * frame.height;
    if (px > left && px < right && py > top && py < bottom) continue;
    // The thing inside the box, not scenery that happens to run through it.
    const inside = blobs.filter(b => b.x >= left && b.x <= right && b.y >= top && b.y <= bottom && b.area <= limit);
    const found = inside.sort((a, b) => b.area / (1 + Math.hypot(b.x - cx, b.y - cy)) - a.area / (1 + Math.hypot(a.x - cx, a.y - cy)))[0];
    if (found) learnKind(profile, example.name, example.role, found, frame.width, "model");
    else problems.push(example.name || example.role);
  }
  return problems.length ? `Nothing that stands out was found in the box for ${problems.join(", ")}.` : "";
}
