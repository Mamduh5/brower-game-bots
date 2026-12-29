import { z } from "zod";
import type { Frame } from "../frames.js";
import { alike, segment, type Blob } from "./vision.js";

/**
 * What the bot has learned about playing one game in real time: how it is
 * controlled and what each kind of thing means. The model teaches it from
 * screenshots and the bot corrects it from its own deaths and contacts.
 */
/** "enemy" is attacked: aimed at and kept at a distance. "threat" is only kept away from. */
export const roles = ["food", "enemy", "threat", "by_size", "obstacle", "ignore"] as const;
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
  deaths: z.number().default(0), eaten: z.number().default(0),
  /** How often one of these was watched long enough to see it move by itself, or stay put. */
  moved: z.number().default(0), still: z.number().default(0),
  /** Times one touched the player and the attempt went on. */
  harmless: z.number().default(0),
  /** What recently came of going to touch one: "+" it was taken, "-" nothing happened. */
  recent: z.string().max(8).default(""),
  /** Seconds spent going after these since one was last taken. */
  chased: z.number().default(0)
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
  kinds: z.array(Kind).max(40).default([]),
  /** How to treat things not learned yet, smaller or not smaller than the player. */
  small: z.enum(["seek", "avoid", "ignore"]).default("seek"),
  large: z.enum(["avoid", "ignore"]).default("avoid"),
  explore: z.enum(explorations).default("wander"),
  caution: z.number().min(0).max(10).default(5),
  greed: z.number().min(0).max(10).default(5),
  abilities: z.array(z.object({ key: z.string(), when: z.enum(triggers) })).max(6).default([]),
  ignore: z.array(z.object({ x1: fraction, y1: fraction, x2: fraction, y2: fraction })).max(12).default([]),
  /** Living things are prey when smaller than the player and danger when bigger. */
  sizeRule: z.boolean().default(false),
  /** Ways of playing that were suggested or tried, and how long the attempts using each one lasted. */
  stances: z.array(z.object({
    small: z.enum(["seek", "avoid", "ignore"]), large: z.enum(["avoid", "ignore"]), explore: z.enum(explorations),
    caution: z.number(), greed: z.number(), source: z.enum(["model", "default"]),
    results: z.array(z.number()).max(8).default([])
  })).max(6).default([]),
  /** Looks that were beside the player at one defeat. A second defeat makes it a known danger. */
  suspects: z.array(z.object({ colours: z.array(z.number()).length(64), size: z.number() })).max(10).default([]),
  attempts: z.array(z.object({ at: z.string(), seconds: z.number(), eaten: z.number(), nearest: z.string().max(40) })).max(60).default([])
});
export type PilotProfile = z.infer<typeof PilotProfile>;
export const newProfile = (): PilotProfile => PilotProfile.parse({});

const sizeOf = (blob: Blob, width: number) => Math.sqrt(blob.area) / width;

/** Seen many times over and hardly ever moving by itself: part of the place, not a creature. */
export const fixture = (kind: Kind) => kind.still >= 4 && kind.moved * 4 < kind.still;

/**
 * Going after these has repeatedly led to nothing: reached without effect, or
 * pursued at length without one ever being taken. One success reconsiders it.
 */
export const barren = (kind: Kind) => kind.recent.length >= 4 && [...kind.recent].filter(c => c === "+").length * 5 < kind.recent.length
  || kind.chased >= 45 && !kind.recent.includes("+");

/**
 * A danger the bot inferred from its own defeats needs more than one of them,
 * and is dropped again when touching it keeps turning out to be harmless.
 */
export const unproven = (kind: Kind) => kind.source === "experience"
  && (kind.deaths < 2 || kind.harmless >= Math.max(5, kind.deaths));

export function noteOutcome(kind: Kind, taken: boolean) {
  kind.recent = (kind.recent + (taken ? "+" : "-")).slice(-8);
  if (taken) { kind.eaten++; kind.chased = 0; }
}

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
    for (const other of others) { first.deaths += other.deaths; first.eaten += other.eaten; first.moved += other.moved; first.still += other.still; }
    profile.kinds = profile.kinds.filter(k => !others.includes(k));
    return first;
  }
  const kind: Kind = { name: label, role, colours, size, source, deaths: 0, eaten: 0, moved: 0, still: 0, harmless: 0, recent: "", chased: 0 };
  // Room is made by dropping what has had the least to show for itself, never what was just learned.
  if (profile.kinds.length >= 40) {
    const weight = (k: Kind) => k.eaten + k.deaths * 3 + k.moved + k.still / 4;
    profile.kinds.splice(profile.kinds.indexOf([...profile.kinds].sort((a, b) => weight(a) - weight(b))[0]!), 1);
  }
  profile.kinds.push(kind);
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

export type Stance = PilotProfile["stances"][number];
type Tactics = Pick<Stance, "small" | "large" | "explore" | "caution" | "greed">;
const tactics = (t: Tactics): Tactics => ({ small: t.small, large: t.large, explore: t.explore, caution: t.caution, greed: t.greed });
const near = (a: Tactics, b: Tactics) => a.small === b.small && a.large === b.large && a.explore === b.explore
  && Math.abs(a.caution - b.caution) <= 1 && Math.abs(a.greed - b.greed) <= 1;
const plain: Tactics = { small: "seek", large: "avoid", explore: "wander", caution: 5, greed: 5 };
export const worth = (stance: Stance) => stance.results.length ? stance.results.reduce((a, b) => a + b, 0) / stance.results.length : 0;

/** The record of this way of playing, started if it is new. */
export function stanceFor(profile: PilotProfile, wanted: Tactics, source: Stance["source"]): Stance {
  let found = profile.stances.find(s => near(s, wanted));
  if (!found) {
    found = { ...tactics(wanted), source, results: [] };
    if (profile.stances.length >= 6) {
      // The worst of those already tried makes room; untried ones keep their chance.
      const tried = profile.stances.filter(s => s.results.length).sort((a, b) => worth(a) - worth(b));
      profile.stances.splice(profile.stances.indexOf(tried[0] ?? profile.stances[0]!), 1);
    }
    profile.stances.push(found);
  }
  return found;
}

/** Play this way now. */
export function adopt(profile: PilotProfile, stance: Tactics) { Object.assign(profile, tactics(stance)); }

/**
 * Which way to play the next attempt, from how earlier ones went and nothing
 * else: each candidate is tried twice, then the one whose attempts lasted
 * longest is used, with every fourth attempt given to the least tried.
 */
export function chooseStance(profile: PilotProfile, attempts = profile.attempts.length): Stance {
  stanceFor(profile, profile, "model");
  stanceFor(profile, plain, "default");
  const fewest = [...profile.stances].sort((a, b) => a.results.length - b.results.length)[0]!;
  const chosen = fewest.results.length < 2 || attempts % 4 === 3 ? fewest : [...profile.stances].sort((a, b) => worth(b) - worth(a))[0]!;
  adopt(profile, chosen);
  return chosen;
}

export function scoreStance(stance: Stance, value: number) {
  stance.results.push(Math.round(value * 10) / 10);
  if (stance.results.length > 8) stance.results.shift();
}

/** What playing has shown, in words. Only conclusions the bot itself acts on. */
export function conclusions(profile: PilotProfile): string[] {
  const lines: string[] = [];
  for (const kind of profile.kinds) {
    if (kind.role === "food" && barren(kind)) lines.push(`reaching "${kind.name}" keeps leading to nothing, so I no longer chase it`);
    if ((kind.role === "threat" || kind.role === "enemy") && fixture(kind)) lines.push(`"${kind.name}" never moves by itself, so I keep clear of it but do not shoot at it`);
    if (kind.source === "experience" && !unproven(kind)) lines.push(`"${kind.name}" has been beside me at more than one defeat, so I keep away from it`);
    if (kind.source === "experience" && kind.deaths >= 2 && unproven(kind)) lines.push(`"${kind.name}" keeps turning out harmless, so I no longer avoid it`);
  }
  const best = [...profile.stances].filter(s => s.results.length >= 2).sort((a, b) => worth(b) - worth(a))[0];
  if (best && profile.stances.filter(s => s.results.length >= 2).length >= 2)
    lines.push(`attempts last longest when I ${best.small === "seek" ? "go for" : best.small === "avoid" ? "avoid" : "leave"} small unfamiliar things, explore ${best.explore} and use caution ${best.caution}/10 (about ${Math.round(worth(best))}s over ${best.results.length} attempts)`);
  return [...new Set(lines)];
}
