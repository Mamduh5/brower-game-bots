import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { AgentJournal } from "@game-bots/agent-player";

const maxImages = 300, maxBytes = 200 * 1024 * 1024;
const runName = /^\d{8}-\d{6}-[a-f0-9]{6}$/;
const fileName = /^(report\.html|journal\.jsonl|frames\/\d{4}\.png)$/;

const escape = (text: string) => text.replace(/[&<>"]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);

/**
 * Evidence for one run: every screenshot the model saw, what it answered, the
 * input sent and why the run ended. Stays on this computer under artifacts/.
 */
export class RunJournal implements AgentJournal {
  readonly run: string;
  private readonly directory: string;
  private images = 0;
  private bytes = 0;
  private entries: string[] = [];

  constructor(root: string, now = new Date()) {
    const stamp = now.toISOString().replace(/[-:]/g, "").replace("T", "-").slice(0, 15);
    this.run = stamp + "-" + Math.floor(Math.random() * 0xffffff).toString(16).padStart(6, "0");
    this.directory = path.join(root, "artifacts", "agent", this.run);
    mkdirSync(path.join(this.directory, "frames"), { recursive: true });
  }

  static file(root: string, run: string, file: string) {
    return runName.test(run) && fileName.test(file) ? path.join(root, "artifacts", "agent", run, ...file.split("/")) : undefined;
  }

  static read(root: string, run: string, file: string) {
    const target = this.file(root, run, file);
    if (!target) return undefined;
    try { return readFileSync(target); } catch { return undefined; }
  }

  record(event: Record<string, unknown>, image?: Buffer) {
    let frame: string | undefined;
    if (image && this.images < maxImages && this.bytes + image.length <= maxBytes) {
      frame = `frames/${String(this.images++).padStart(4, "0")}.png`;
      this.bytes += image.length;
      writeFileSync(path.join(this.directory, frame), image);
    }
    const entry: Record<string, unknown> = { ...event, ...(frame ? { frame } : {}) };
    appendFileSync(path.join(this.directory, "journal.jsonl"), JSON.stringify(entry) + "\n");
    this.entries.push(this.render(entry));
    if (this.entries.length > 1500) this.entries.shift();
    if (entry.type !== "action") this.write();
  }

  private render(entry: Record<string, unknown>) {
    const { at, type, frame, prompt, ...detail } = entry;
    const time = String(at ?? "").slice(11, 19);
    const body = Object.keys(detail).length ? `<pre>${escape(JSON.stringify(detail, null, 1))}</pre>` : "";
    const request = prompt ? `<details><summary>What the model was told</summary><pre>${escape(String(prompt))}</pre></details>` : "";
    const picture = frame ? `<img loading="lazy" src="${escape(String(frame))}" alt="Screenshot at ${time}">` : "";
    return `<section><h2>${escape(time)} UTC · ${escape(String(type))}</h2>${picture}${request}${body}</section>`;
  }

  private write() {
    writeFileSync(path.join(this.directory, "report.html"), `<!doctype html><meta charset="utf-8"><title>Run ${this.run}</title>
<style>body{font:14px system-ui;margin:24px;max-width:980px}img{max-width:100%;border:1px solid #999}pre{white-space:pre-wrap;background:#f3f3f3;padding:8px}h2{font-size:14px;margin:24px 0 8px}</style>
<h1>Run ${this.run}</h1>${this.entries.join("\n")}`);
  }
}
