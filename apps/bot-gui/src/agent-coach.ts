import { randomUUID } from "node:crypto";
import { z } from "zod";
import {
  addMessage, addNote, GameAgent, Reply, replyInstructions, replySchema, samePage,
  type AgentPhase, type Brain, type Line
} from "@game-bots/agent-player";
import type { DesktopSession, DesktopWindow } from "@game-bots/environment-sdk";
import { RunJournal } from "./agent-journal.js";
import { VisionBrain } from "./agent-model.js";
import { GameStore, type GameRecord } from "./game-store.js";

const Command = z.object({
  action: z.enum(["start", "instruct", "pause", "resume", "forget", "reset"]),
  permitted: z.boolean().optional(), id: z.string().max(80).optional(),
  text: z.string().trim().min(1).max(1000).optional(),
  minutes: z.number().int().min(1).max(60).optional()
}).strict();

// Only unmistakable commands are handled here, so they work without the model.
// Every other wording is the model's to understand.
const stopWords = /^(?:please\s+)?(?:stop|halt|quit|abort)(?:\s+(?:it|now|playing|the bot))?[\s.!]*$|^หยุด(?:เล่น)?(?:ก่อน)?(?:ครับ|ค่ะ|คะ)?[\s.!]*$/i;
const pauseWords = /^(?:please\s+)?(?:pause|wait|hold on)(?:\s+(?:a moment|a sec|please|it))?[\s.!]*$|^(?:พัก|รอก่อน|รอแป๊บ)(?:ครับ|ค่ะ|คะ)?[\s.!]*$/i;

export const sameProcess = (a: DesktopWindow, b: DesktopWindow) =>
  a.handle === b.handle && a.pid === b.pid && a.processStartedAt === b.processStartedAt && a.processName === b.processName;

export type BrainFactory = () => Brain & { description?: string };

/** The coach's side of one selected window: conversation, runs and saved learning. */
export class AgentCoach {
  readonly selection = randomUUID();
  private readonly record: GameRecord;
  private readonly store: GameStore;
  private readonly transcript: Line[] = [];
  private agent: GameAgent | undefined;
  private task: Promise<void> | undefined;
  private starting = false;
  private replying = false;
  private stopRequested = false;
  private runs = 0;
  private message = "";
  private report = "";
  private chat: Brain | undefined;

  constructor(private readonly root: string, private readonly window: DesktopWindow, name: string | undefined,
    private readonly create: () => DesktopSession, private readonly brain: BrainFactory = () => new VisionBrain(root)) {
    this.store = new GameStore(root);
    this.record = this.store.open(window, name);
  }

  get game() {
    return { kind: "window" as const, key: this.record.id, name: this.record.name, window: this.window, selection: this.selection };
  }
  private get phase(): AgentPhase | "idle" { return this.starting && !this.agent ? "starting" : this.agent?.phase ?? "idle"; }
  get active() { return this.starting || !!this.task; }
  get frame() { return this.agent?.frame; }

  state() {
    const agent = this.agent, { knowledge } = this.record;
    const brain = VisionBrain.status(this.root);
    const saved = [
      ...knowledge.notes.slice().reverse().map(n => ({ id: n.id, source: n.source === "user" ? "from you" : "learned", status: "note", detail: n.text })),
      ...knowledge.steps.map(s => ({ id: s.id, source: "learned", status: "repeatable step", detail: `${s.name} (replayed ${s.uses} times without an AI call)` })),
      ...(knowledge.reflex ? [{ id: "reflex", source: "learned", status: "reflex", detail: knowledge.reflex.description }] : [])
    ];
    return {
      game: this.game, phase: this.phase, objective: this.record.objective, target: null, score: null,
      activity: agent?.activity ?? "Ready. Describe what you want in your own words.",
      message: this.replying ? "Thinking about your message…" : this.message,
      strategy: agent?.plan ?? "", progress: agent?.scene ?? "",
      reflex: agent?.reflexStatus ?? "",
      attempt: this.runs, limit: 0,
      decisions: agent?.recent ?? [],
      conversation: this.transcript.slice(-30),
      knowledge: saved, results: this.record.results,
      metrics: agent ? { inputSteps: agent.actions, aiCalls: agent.calls, estimatedCost: "$" + agent.usd.toFixed(4) } : {},
      brain, report: this.report
    };
  }

  async control(raw: unknown): Promise<void> {
    const parsed = Command.safeParse(raw);
    if (!parsed.success) throw Error("Invalid window command or limits.");
    const { action, permitted, id, text, minutes } = parsed.data;
    if (action === "pause") { await this.agent?.pause("Paused."); return; }
    if (action === "forget" || action === "reset") {
      if (this.active) throw Error("Stop before editing saved learning.");
      if (action === "reset") {
        this.store.reset(this.record);
        this.transcript.length = 0; this.agent = undefined; this.report = ""; this.runs = 0;
        this.message = "Cleared this game's saved learning.";
        return;
      }
      const k = this.record.knowledge;
      k.notes = k.notes.filter(n => n.id !== id);
      k.steps = k.steps.filter(s => s.id !== id);
      if (id === "reflex") k.reflex = null;
      this.store.save(this.record);
      this.message = "Removed.";
      return;
    }
    if (action === "instruct") return this.hear(text, permitted);
    if (!permitted) throw Error("Confirm automation is allowed in this game before starting or resuming.");
    if (action === "resume") {
      if (this.agent?.phase !== "paused" || !this.task) throw Error("There is no paused run.");
      this.message = "";
      this.agent.resume();
      return;
    }
    if (!text) throw Error("Enter an objective.");
    await this.start(text, minutes);
  }

  private async hear(text: string | undefined, permitted?: boolean) {
    if (!text) throw Error("Enter a message.");
    if (stopWords.test(text)) return this.close();
    if (pauseWords.test(text)) { await this.agent?.pause("Paused. Send a message or press Resume to continue."); return; }
    if (this.agent && this.task) {
      this.agent.hear(text);
      this.message = "";
      // Sending a message means "carry on with this" when the run is waiting.
      if (this.agent.phase === "paused") {
        if (permitted) this.agent.resume();
        else this.message = "Saved. Tick the permission box and press Resume to continue.";
      }
      return;
    }
    if (this.replying) throw Error("Wait for the reply to your previous message.");
    this.transcript.push({ at: new Date().toISOString(), from: "you", text });
    addMessage(this.record.knowledge, text);
    this.store.save(this.record);
    this.message = "";
    this.replying = true;
    void this.reply(text).finally(() => { this.replying = false; });
  }

  /** Between runs the model can still answer and take notes. It cannot act. */
  private async reply(text: string) {
    try {
      this.chat ??= this.brain();
      const { knowledge, objective, results } = this.record;
      const prompt = [
        `Game: ${this.record.name}`, objective ? `Last objective: ${objective}` : "No run yet.",
        "Saved notes:", ...knowledge.notes.slice(-30).map(n => "- " + n.text),
        "Recent runs, newest first:", ...results.slice(0, 4).map(r => `- ${r.outcome} after ${r.actions} inputs: ${r.reason}`),
        "Conversation:", ...this.transcript.slice(-10).map(l => `${l.from === "you" ? "User" : "You"}: ${l.text}`),
        "", "New message from the user: " + text
      ].join("\n");
      const answer = await this.chat.ask({ name: "reply", instructions: replyInstructions, prompt, images: [], schema: replySchema }, AbortSignal.timeout(65_000));
      const reply = Reply.parse(answer.value);
      for (const note of reply.remember) addNote(this.record.knowledge, note, "user");
      if (reply.say) this.transcript.push({ at: new Date().toISOString(), from: "bot", text: reply.say });
      this.store.save(this.record);
    } catch (error) {
      this.message = "Saved your message for the next run. " + String((error as Error).message).slice(0, 300);
    }
  }

  private async start(objective: string, minutes?: number) {
    if (this.active) throw Error("Stop the current run first.");
    // Fails here, before touching the game, when no key or limit is configured.
    const brain = this.brain();
    this.starting = true;
    this.stopRequested = false;
    this.agent = undefined;
    this.message = "";
    let session: DesktopSession | undefined;
    try {
      session = this.create();
      const live = (await session.listWindows()).find(w => sameProcess(w, this.window));
      if (!live) throw Error("That window closed or changed. Select it again.");
      if (!this.record.titles.some(t => samePage(t, live.title)))
        throw Error(`That window now shows "${live.title.slice(0, 100)}". Return to the game, or select it again.`);
      if (this.stopRequested) throw Error("Stopped.");
      this.record.objective = objective.slice(0, 500);
      this.store.save(this.record);
      const journal = new RunJournal(this.root);
      this.report = journal.run;
      this.transcript.push({ at: new Date().toISOString(), from: "you", text: objective });
      const agent = new GameAgent({
        session, window: live, objective, knowledge: this.record.knowledge, brain, journal,
        transcript: this.transcript, save: () => this.store.save(this.record), ...(minutes ? { minutes } : {})
      });
      this.agent = agent;
      this.runs++;
      const startedAt = new Date(), began = performance.now();
      this.task = agent.run().then(({ outcome, reason }) => {
        this.message = reason;
        this.record.results.unshift({
          id: randomUUID(), startedAt: startedAt.toISOString(), objective: objective.slice(0, 500), outcome,
          reason: reason.slice(0, 1500), actions: agent.actions, calls: agent.calls, usd: agent.usd,
          seconds: Math.round((performance.now() - began) / 100) / 10, evidence: journal.run
        });
        this.store.save(this.record);
      }).catch(error => { this.message = "The run ended unexpectedly: " + String(error?.message ?? error).slice(0, 300); })
        .finally(() => { this.task = undefined; });
      session = undefined; // The agent owns it now.
    } finally {
      this.starting = false;
      await session?.close().catch(() => undefined);
    }
  }

  async close(): Promise<void> {
    this.stopRequested = true;
    await this.agent?.stop();
    await this.task;
  }
}
