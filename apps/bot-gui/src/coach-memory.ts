import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { z } from "zod";
import { Arc, Change, Strategy, adjust, describe, predict } from "@game-bots/agent-player";
import type { Attempt } from "./coach-attempt.js";

const Tip = z.object({
  id: z.string().uuid(), source: z.enum(["user", "openai", "google"]),
  text: z.string().max(500), changes: z.array(Change).max(10),
  status: z.enum(["testing", "used in success", "contradicted", "superseded"])
});
const Result = z.object({
  id: z.string().uuid(), score: z.number().nullable(), outcome: z.string(), reason: z.string(),
  actions: z.number(), seconds: z.number(), metrics: z.record(z.union([z.number(), z.string()])),
  strategy: Strategy, cleared: z.number(), last: z.record(z.number().nullable()).nullable()
});
const Book = z.object({
  version: z.literal(1).default(1),
  objective: z.string().max(500).default("Play this game and reach 300 points."),
  target: z.number().int().min(1).max(99999).default(300),
  tips: z.array(Tip).max(40).default([]), results: z.array(Result).max(100).default([]),
  champion: z.object({ strategy: Strategy, score: z.number(), id: z.string() }).nullable().default(null),
  candidate: Strategy.nullable().default(null), arcs: z.array(Arc).max(100).default([])
});

/** No raw model text or executable behavior is ever loaded as a skill. */
export class CoachMemory {
  private readonly file: string;
  book = Book.parse({});
  problem = "";

  constructor(root: string) {
    this.file = path.join(root, "data", "coach", "dino.json");
    if (existsSync(this.file)) {
      try { this.book = Book.parse(JSON.parse(readFileSync(this.file, "utf8"))); }
      catch { this.problem = "Saved knowledge is unreadable. Repair data/coach/dino.json or reset learning."; }
    }
  }

  save() {
    if (this.problem) throw Error(this.problem);
    mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = this.file + "." + randomUUID() + ".tmp";
    writeFileSync(tmp, JSON.stringify(Book.parse(this.book), null, 2), { flush: true });
    renameSync(tmp, this.file);
  }

  reset() { this.book = Book.parse({}); this.problem = ""; this.save(); }
  get strategy(): Strategy { return this.book.candidate ?? this.book.champion?.strategy ?? Strategy.parse({}); }

  teach(text: string, changes: Change[], source: "user" | "google" | "openai" = "user") {
    const book = this.book;
    const timing = changes.some(c => c === "earlier" || c === "later");
    if (timing) {
      for (const tip of book.tips) {
        if (tip.status === "testing" && tip.changes.some(c => c === "earlier" || c === "later")) tip.status = "superseded";
      }
    }
    book.candidate = changes.reduce(adjust, this.strategy);
    book.tips.unshift({ id: randomUUID(), text, changes, source, status: "testing" });
    book.tips.splice(40);
    this.save();
  }

  record(result: Attempt) {
    const b = this.book;
    const { id, score, outcome, reason, actions, seconds, metrics, cleared, strategy } = result;
    const last = result.trace.filter(t => t.launch).at(-1)?.launch;
    b.results.unshift({ id, score, outcome, reason, actions, seconds, metrics, cleared, strategy,
      last: last ? { ...last } : null });
    b.results.splice(100);
    // Only fully observed flight samples reach this point. A failed trial can
    // bootstrap an empty model but cannot displace a successful checkpoint.
    const won = outcome === "goal" && score !== null;
    const exercised = result.trace.some(t => t.launch && JSON.stringify(t.strategy) === JSON.stringify(strategy));
    const accepted = won && exercised && score >= (b.champion?.score ?? 0);
    if (accepted || (!b.champion && (outcome === "collision" || (outcome === "uncertain" && cleared > 0)))) {
      b.arcs = [...b.arcs, ...result.learned].slice(-100);
    }
    if (won || outcome === "collision") {
      if (accepted) b.champion = { strategy, score, id };
      // A correction may have arrived while the browser was shutting down.
      if (this.strategy === strategy || JSON.stringify(strategy) === JSON.stringify(this.strategy)) {
        if (exercised) for (const item of b.tips) {
          if (item.status === "testing") item.status = won ? "used in success" : "contradicted";
        }
        const wasTrial = b.candidate !== null;
        if (exercised || !wasTrial) {
          if (won || (wasTrial && b.champion)) b.candidate = null;
          else if (outcome === "collision") {
            const repeated = b.results.slice(0, 3).filter(r => r.outcome === "collision");
            b.candidate = repeated.length === 3 ? adjust(result.candidate ?? strategy, "explore") : result.candidate;
          }
        }
      }
    }
    this.save();
  }

  get knowledge() {
    const b = this.book;
    const facts: { id: string; source: string; status: string; detail: string }[] = [];
    const model = predict(b.arcs, b.arcs.at(-1)?.speed ?? 0);
    if (model) facts.push({ id: "trajectory", source: "observation", status: "measured",
      detail: b.arcs.length + " flights · Space lifts about " + model.lift + " px over " + model.flight + " ms near " + Math.round(model.speed * 1000) + " px/s." });
    if (b.champion) facts.push({ id: "champion", source: "experiment", status: "validated",
      detail: b.champion.score + " pts · " + describe(b.champion.strategy) });
    if (b.candidate) facts.push({ id: "candidate", source: "inference", status: "hypothesis", detail: "Next trial · " + describe(b.candidate) });
    for (const t of b.tips) facts.push({ id: t.id, source: t.source, status: t.status, detail: t.text + " → " + t.changes.join(", ") });
    return facts;
  }

  forget(id: string) {
    const b = this.book;
    if (id === "trajectory") b.arcs = [];
    else if (id === "champion") b.champion = null;
    else if (id === "candidate") {
      b.candidate = null;
      for (const t of b.tips) if (t.status === "testing") t.status = "superseded";
    } else {
      const tip = b.tips.find(t => t.id === id);
      if (!tip) throw Error("Knowledge item not found.");
      b.tips = b.tips.filter(t => t.id !== id);
      // Remove only the affected dimensions and replay remaining corrections.
      const keys = new Set<keyof Strategy>();
      for (const change of tip.changes) {
        if (change === "earlier" || change === "later" || change === "explore") keys.add("biasMs");
        if (change === "explore") keys.add("landing");
        else if (change !== "earlier" && change !== "later") keys.add(change);
      }
      const clean = (base: Strategy, trial: boolean) => {
        const remaining = b.tips.filter(t => t.status === "used in success" || (trial && t.status === "testing")).reverse();
        const restored = remaining.flatMap(t => t.changes).reduce(adjust, Strategy.parse({}));
        return Strategy.parse({ ...base, ...Object.fromEntries([...keys].map(k => [k, restored[k]])) });
      };
      if (b.candidate) b.candidate = clean(b.candidate, true);
      if (b.champion && tip.status === "used in success") {
        // Edited parameters must earn validation again.
        b.candidate ??= clean(b.champion.strategy, false);
        b.champion = null;
      }
    }
    this.save();
  }

  review() {
    return JSON.stringify({ target: this.book.target, results: this.book.results.slice(0, 12).map(r => ({
      score: r.score, success: r.outcome === "goal", actions: r.actions, seconds: r.seconds,
      stale: r.metrics.stale, latencyMs: r.metrics.observationToActionP95Ms, ...r.last
    })) });
  }
}
