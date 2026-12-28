import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { z } from "zod";

/** Lessons that hold across games, kept apart from what is known about any one game. */
export function lessonBook(file: string) {
  const list = (): string[] => {
    try { return z.array(z.string().max(300)).parse(JSON.parse(readFileSync(file, "utf8"))); }
    catch { return []; }
  };
  return {
    list,
    add(text: string) {
      const value = text.trim().slice(0, 300), all = list();
      if (!value || all.some(l => l.toLowerCase() === value.toLowerCase())) return;
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file + ".tmp", JSON.stringify([...all, value].slice(-40), null, 1));
      renameSync(file + ".tmp", file);
    },
    remove(index: number) {
      const all = list();
      if (index < 0 || index >= all.length) return;
      all.splice(index, 1);
      writeFileSync(file, JSON.stringify(all, null, 1));
    }
  };
}
