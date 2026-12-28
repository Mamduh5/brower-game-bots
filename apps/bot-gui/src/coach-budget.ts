import { mkdirSync, readFileSync, renameSync, rmdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { parseEnv } from "node:util";
import { z } from "zod";

/** Spending records shared by one-off reviews and the window agent. */
export const usd = 1_000_000; // Account in integer microdollars, rounding charges up.

const counter = z.number().int().safe().nonnegative();
const ledger = z.object({
  version: z.literal(1), micros: counter, calls: counter, unconfirmed: counter,
  inputTokens: counter, outputTokens: counter, lastLatencyMs: counter
}).strict().refine(v => v.unconfirmed <= v.calls && v.micros >= v.calls);
export type Ledger = z.infer<typeof ledger>;
export const emptyLedger: Ledger = {
  version: 1, micros: 0, calls: 0, unconfirmed: 0, inputTokens: 0, outputTokens: 0, lastLatencyMs: 0
};

export const currentMonth = () => new Date().toISOString().slice(0, 7);
export const ledgerFile = (root: string, provider: "openai" | "google", month = currentMonth()) =>
  path.join(root, "data", "coach-usage", `${month}-${provider}.json`);

export function readLedger(file: string): Ledger {
  try { return ledger.parse(JSON.parse(readFileSync(file, "utf8"))); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { ...emptyLedger };
    throw new Error("Unreadable AI usage record. Repair it before requesting paid reviews.");
  }
}

// Serialize read/check/write across GUI processes. Release the lock before awaiting the network.
export function updateLedger(file: string, change: (current: Ledger) => void) {
  const lock = file + ".lock";
  try {
    mkdirSync(path.dirname(file), { recursive: true });
    mkdirSync(lock);
  } catch { throw new Error("AI usage file is locked or unavailable. Check data/coach-usage."); }
  try {
    const value = readLedger(file);
    change(value);
    writeFileSync(file + ".tmp", JSON.stringify(ledger.parse(value)), { flush: true });
    renameSync(file + ".tmp", file);
  } finally { rmdirSync(lock); }
}

/** Parse only this file. Do not inherit unrelated provider keys or export keys to children. */
export function coachEnv(root: string): NodeJS.Dict<string> {
  try { return parseEnv(readFileSync(path.join(root, ".env.coach"), "utf8")); }
  catch { return {}; }
}
