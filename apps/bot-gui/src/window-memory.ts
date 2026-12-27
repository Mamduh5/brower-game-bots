import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { z } from "zod";
import { Effect, Lesson, explainLesson, inferPlayer, learnedControls, readLesson, rulesFor } from "@game-bots/agent-player";
import type { DesktopWindow } from "@game-bots/environment-sdk";

const Trial = z.object({
  id: z.string().uuid(), score: z.null(), outcome: z.string(), reason: z.string().max(500),
  actions: z.number().int().nonnegative(), seconds: z.number().nonnegative(),
  objective: z.string().max(500), startedAt: z.string(),
  evidence: z.array(z.object({
    action: z.string().max(240), before: z.string().length(64), after: z.string().length(64),
    note: z.string().max(240), response: z.boolean(), change: z.number(), baseline: z.number(),
    dx: z.number(), dy: z.number(), delta: z.number()
  })).max(32)
});
export type WindowTrial = z.infer<typeof Trial>;
const Book = z.object({
  version: z.literal(1).default(1),
  key: z.string().length(64),
  objective: z.string().max(500).default("Learn the controls"),
  results: z.array(Trial).max(20).default([]),
  lessons: z.array(z.object({ id: z.string().uuid(), source: z.literal("user"), text: z.string().max(500), rule: Lesson })).max(64).default([]),
  effects: z.array(Effect).max(240).default([])
});
const normalize = (name: string) => name.trim().replace(/\s+/g, " ").toLowerCase();
export function gameIdentity(window: DesktopWindow, profile?: string) {
  const name = profile?.trim() || window.title.trim();
  if (!name) throw Error("Choose a named game window.");
  const key = createHash("sha256").update(JSON.stringify([
    "window-v1", normalize(window.processName), normalize(window.title), normalize(name)
  ])).digest("hex");
  return { kind: "window" as const, key, name, window, selection: randomUUID() };
}

export class WindowMemory {
  readonly game: ReturnType<typeof gameIdentity>;
  private readonly file: string;
  book: z.infer<typeof Book>;
  constructor(root: string, window: DesktopWindow, profile?: string) {
    this.game = gameIdentity(window, profile);
    const key = this.game.key;
    this.file = path.join(root, "data", "coach", "windows", key + ".json");
    try {
      this.book = Book.parse(existsSync(this.file) ? JSON.parse(readFileSync(this.file, "utf8")) : { key });
      if (this.book.key !== key) throw Error();
    } catch { throw Error("Could not verify this game's saved learning. Choose a new game name or repair its local file."); }
  }

  get rules() { return rulesFor(this.book.lessons.map(t => t.rule)); }
  get knowledge() {
    const inferred = this.rules.player ? undefined : inferPlayer(this.book.effects);
    return [
      ...this.book.lessons.slice().reverse().map(t => ({
        id: t.id, source: t.source, status: "instruction", detail: t.text + " → " + explainLesson(t.rule)
      })),
      ...learnedControls(this.book.effects),
      ...(inferred ? [{ id: "inference", source: "inference", status: "candidate", mutable: false,
        detail: "The " + inferred + " object moved in opposite directions with different controls. I can try using it as the player. Correct its color if needed." }] : [])
    ];
  }
  save() {
    const data = Book.parse({ ...this.book, effects: this.book.effects.slice(-240) });
    mkdirSync(path.dirname(this.file), { recursive: true });
    const temp = this.file + "." + randomUUID() + ".tmp";
    writeFileSync(temp, JSON.stringify(data, null, 2), { flush: true });
    renameSync(temp, this.file);
  }
  teach(text: string) {
    const rule = readLesson(text, this.rules.duration);
    // Replacing a preference must never silently remove a prohibition on a
    // different key, even after a long series of lessons.
    const field = (l: Lesson) => l.kind + ("role" in l ? l.role : "key" in l ? l.key : "");
    this.book.lessons = this.book.lessons.filter(t => field(t.rule) !== field(rule) &&
      !(rule.kind === "layout" && t.rule.kind === "bind" && ["right","left","up","down"].includes(t.rule.role)));
    this.book.lessons.push({ id: randomUUID(), source: "user", text, rule });
    this.save();
    return explainLesson(rule);
  }
  forget(id: string) {
    const count = this.book.lessons.length + this.book.effects.length;
    this.book.lessons = this.book.lessons.filter(t => t.id !== id);
    this.book.effects = this.book.effects.filter(t => "effect-" + t.key !== id);
    if (this.book.lessons.length + this.book.effects.length === count) throw Error("No matching lesson for the selected game.");
    this.save();
  }
  reset() {
    this.book = Book.parse({ key: this.game.key });
    this.save();
  }
  record(trial: WindowTrial) {
    this.book.results.unshift(trial);
    this.book.results.splice(20);
    this.save();
  }
}
