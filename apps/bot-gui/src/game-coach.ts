import { z } from "zod";
import { DesktopWindowSchema, type DesktopSession, type DesktopWindow } from "@game-bots/environment-sdk";
import { WindowsDesktopSession } from "@game-bots/environment-windows";
import { CoachManager } from "./coach-manager.js";
import { CoachAdvisor } from "./coach-advisor.js";
import { AgentCoach, sameProcess, type BrainFactory } from "./agent-coach.js";

const Select = z.object({
  action: z.literal("select"), window: DesktopWindowSchema.nullable(),
  profile: z.string().trim().max(64).optional()
}).strict();
const dino = { kind: "dino", key: "dino", name: "Chrome Dino", window: null } as const;

// A stable key selects stored observations. An independent selection nonce
// ties each command to the live window most recently chosen in this GUI.
export class GameCoach {
  private readonly browser: CoachManager;
  private readonly advisor: CoachAdvisor;
  private desktop: AgentCoach | undefined;
  private selecting = false;
  constructor(private readonly root: string,
    private readonly create: () => DesktopSession = () => new WindowsDesktopSession(),
    private readonly busy: () => boolean = () => false,
    private readonly brain?: BrainFactory) {
    this.advisor = new CoachAdvisor(root);
    this.browser = new CoachManager(root, this.advisor);
  }
  get windowActive() { return this.desktop?.active ?? false; }
  private get game() { return this.desktop?.game ?? dino; }
  async windows(): Promise<DesktopWindow[]> {
    let session: DesktopSession | undefined;
    try {
      session = this.create();
      return (await session.listWindows()).filter(w => w.title.trim() && w.pid !== process.pid);
    } catch { throw Error("Cannot list visible game windows. Use Windows and run the coach launcher to set up desktop support."); }
    finally { await session?.close().catch(() => undefined); }
  }
  state() {
    return this.desktop ? { ...this.desktop.state(), ai: this.advisor.status() } :
      { ...this.browser.state(), game: dino, progress: "" };
  }
  preview(key: string | null, selection: string | null) {
    const game = this.game;
    if (game.kind === "window") return key === game.key && selection === game.selection ? this.desktop?.frame : undefined;
    return key === null || key === dino.key ? this.browser.frame : undefined;
  }

  /** What the window bot sees and why it acts as it does, for the optional view. */
  inside(key: string | null, selection: string | null) {
    const game = this.game;
    if (game.kind !== "window" || key !== game.key || selection !== game.selection) return undefined;
    const inside = this.desktop?.inside();
    return inside && { ...inside, picture: inside.picture ? "data:image/png;base64," + inside.picture.toString("base64") : null };
  }

  async control(raw: Record<string, unknown>) {
    const { action, gameKey, selection, ...details } = raw;
    if (action === "stop") {
      await this.close();
      return this.state();
    }
    if (this.selecting) throw Error("Wait for window selection to finish.");
    if (action === "select") {
      if (this.browser.active || this.windowActive) throw Error("Stop the active session before changing games.");
      const parsed = Select.safeParse(raw);
      if (!parsed.success) throw Error("Choose a window from the current list.");
      this.selecting = true;
      try {
        const { window, profile } = parsed.data;
        if (!window) this.desktop = undefined;
        else {
          // Titles change while a game runs; the process and handle say which window it is.
          const target = (await this.windows()).find(w => sameProcess(w, window));
          if (!target) throw Error("That window changed or closed. Refresh and select it again.");
          await this.desktop?.close();
          this.desktop = new AgentCoach(this.root, target, profile, this.create, this.brain);
        }
      } finally { this.selecting = false; }
      return this.state();
    }
    const game = this.game;
    const stale = game.kind === "window" ? gameKey !== game.key || selection !== game.selection :
      gameKey !== undefined && gameKey !== game.key;
    if (stale) throw Error("Game selection changed. Check the window again.");
    if (action === "pauseAI") this.advisor.pause();
    else if (action === "resumeAI") this.advisor.resume();
    else if (!this.desktop) {
      await this.browser.control({ action, ...details });
    } else {
      if ((action === "start" || action === "resume") && this.busy())
        throw Error("Stop recording or disarm other desktop controls before starting.");
      await this.desktop.control({ action, ...details });
    }
    return this.state();
  }
  async close() {
    await Promise.all([this.desktop?.close(), this.browser.close()]);
  }
}
