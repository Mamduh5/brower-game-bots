import { randomUUID } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { z } from "zod";
import { emptyKnowledge, Knowledge, pageName, samePage } from "@game-bots/agent-player";
import type { DesktopWindow } from "@game-bots/environment-sdk";

const Result = z.object({
  id: z.string(), startedAt: z.string(), objective: z.string(), outcome: z.string(), reason: z.string().max(1500),
  actions: z.number(), calls: z.number(), usd: z.number(), seconds: z.number(), evidence: z.string().optional(),
  mode: z.string().max(20).optional(), wins: z.number().optional(), losses: z.number().optional(), localActions: z.number().optional()
});
export type RunResult = z.infer<typeof Result>;
const GameRecord = z.object({
  version: z.literal(2), id: z.string().regex(/^[a-f0-9-]{36}$/), name: z.string(), named: z.boolean(),
  processName: z.string(), titles: z.array(z.string()).min(1).max(12), objective: z.string().max(500),
  knowledge: Knowledge, results: z.array(Result).max(30), updatedAt: z.string()
});
export type GameRecord = z.infer<typeof GameRecord>;

/**
 * One file per game. A game is recognised by the name the user gave it, or by
 * its app and page title, ignoring counters and browser suffixes. Window
 * handles and process ids only ever identify the live selection.
 */
export class GameStore {
  private readonly directory: string;
  constructor(root: string) { this.directory = path.join(root, "data", "coach", "games"); }

  private file(id: string) { return path.join(this.directory, id + ".json"); }

  private all(): GameRecord[] {
    let names: string[] = [];
    try { names = readdirSync(this.directory).filter(n => n.endsWith(".json")); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    return names.flatMap(name => {
      // One damaged file must not hide the other games, and is left in place for repair.
      try { return [GameRecord.parse(JSON.parse(readFileSync(path.join(this.directory, name), "utf8")))]; }
      catch { return []; }
    }).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  open(window: DesktopWindow, name?: string): GameRecord {
    const given = name?.trim();
    const sameApp = this.all().filter(g => g.processName === window.processName);
    const found = given
      ? sameApp.find(g => g.name.toLowerCase() === given.toLowerCase())
      : sameApp.find(g => g.titles.some(t => samePage(t, window.title)));
    const record: GameRecord = found ?? {
      version: 2, id: randomUUID(), name: (given || window.title || window.processName).slice(0, 100), named: !!given,
      processName: window.processName, titles: [window.title.slice(0, 200)], objective: "",
      knowledge: emptyKnowledge(), results: [], updatedAt: new Date().toISOString()
    };
    this.addTitle(record, window.title);
    return record;
  }

  addTitle(record: GameRecord, title: string) {
    const value = title.slice(0, 200);
    if (!pageName(value) || record.titles.some(t => pageName(t) === pageName(value))) return;
    record.titles.push(value);
    if (record.titles.length > 12) record.titles.splice(1, 1);
  }

  save(record: GameRecord) {
    record.updatedAt = new Date().toISOString();
    record.results.splice(30);
    mkdirSync(this.directory, { recursive: true });
    const file = this.file(record.id);
    writeFileSync(file + ".tmp", JSON.stringify(GameRecord.parse(record), null, 1), { flush: true });
    renameSync(file + ".tmp", file);
  }

  reset(record: GameRecord) {
    record.knowledge = emptyKnowledge();
    record.results = [];
    record.objective = "";
    rmSync(this.file(record.id), { force: true });
  }
}
