import { createHash } from "node:crypto";
import type { DesktopAction, DesktopObservation, DesktopSession, DesktopWindow } from "@game-bots/environment-sdk";
import { PNG } from "pngjs";
import { describe, expect, it } from "vitest";
import { GameAgent, type Brain, type BrainRequest } from "../src/agent/game-agent.js";
import { emptyKnowledge, type Knowledge } from "../src/agent/knowledge.js";
import type { AgentMode } from "../src/agent/protocol.js";
import { addPolicy, bestPolicy, type Policy, type Skill } from "../src/agent/skills.js";

const window: DesktopWindow = {
  handle: "7", pid: 4321, processStartedAt: "1", processName: "chrome", title: "Stage Game - Google Chrome",
  dpi: 96, bounds: { x: 0, y: 0, width: 400, height: 400 }
};
const content = { x: 0, y: 0.2, width: 1, height: 0.8 };
const W = 400, H = 400;
type Screen = "menu" | "play" | "choice" | "win" | "loss";
type Rect = [number, number, number, number];

// Rectangles in the 0-1000 coordinates of the page, as the model sees it.
const menuHeading: Rect = [300, 150, 700, 250], startButton: Rect = [380, 600, 620, 700];
const hud: Rect = [20, 20, 160, 110];
const choiceHeading: Rect = [320, 80, 680, 180], cardPlaces: Rect[] = [[80, 350, 440, 450], [560, 350, 920, 450]];
const winHeading: Rect = [300, 220, 700, 320], nextButton: Rect = [380, 700, 620, 790];
const lossHeading: Rect = [250, 400, 750, 500], retryButton: Rect = [380, 650, 620, 740];
const centre = ([x1, y1, x2, y2]: Rect) => ({ x: (x1 + x2) / 2, y: (y1 + y2) / 2 });

/**
 * A small stage game: a menu, a stage with something moving, one upgrade choice
 * per stage with its cards in a changing order, and a result screen.
 */
class StageGame implements DesktopSession {
  screen: Screen = "menu";
  armed = false;
  stage = 1;
  ticks = 0;
  chosen: string[] = [];
  inputs: DesktopAction[] = [];
  cards = ["Damage", "Shield"];
  result: "win" | "loss" = "win";
  /** A button that has stopped doing anything. */
  broken = false;

  /**
   * The page keeps its parts at a fixed pixel size, centred and measured from the
   * top, like a web page: the window's shape moves them and zoom resizes them.
   */
  constructor(readonly width = W, readonly height = H, readonly zoom = 1) {}
  get window(): DesktopWindow { return { ...window, bounds: { x: 0, y: 0, width: this.width, height: this.height } }; }
  private across(x: number) { return this.width / 2 + (x * 0.4 - W / 2) * this.zoom; }
  private down(y: number) { return 80 + y * 0.32 * this.zoom; }

  async listWindows() { return [this.window]; }
  async bind() {}
  async focus() {}
  async resume() { this.armed = true; }
  async pause() { this.armed = false; }
  async health() { return { armed: this.armed, reason: null, heldKeys: [], heldButtons: [] }; }
  async contentArea() { return { x: 0, y: 80 / this.height, width: 1, height: 1 - 80 / this.height }; }
  async releaseAll() {}
  async close() {}

  private advance() {
    if (this.screen !== "play") return;
    this.ticks++;
    if (this.ticks === 3) {
      this.screen = "choice";
      this.cards = this.stage % 2 ? ["Damage", "Shield"] : ["Shield", "Damage"];
    } else if (this.ticks === 6) this.screen = this.result;
  }

  async observe(): Promise<DesktopObservation> {
    this.advance();
    const W = this.width, H = this.height;
    const image = new PNG({ width: W, height: H });
    const paint = (x: number, y: number, c: number) => {
      if (x < 0 || y < 0 || x >= W || y >= H) return;
      const i = (y * W + x) * 4;
      image.data[i] = image.data[i + 1] = image.data[i + 2] = c; image.data[i + 3] = 255;
    };
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) paint(x, y, y < 80 ? 200 : 30);
    // Something that looks like lettering: the same words always draw the same blocks.
    const words = (rect: Rect, text: string) => {
      const [x1, y1, x2, y2] = rect.map((v, i) => Math.round(i % 2 ? this.down(v) : this.across(v)));
      const block = 6 * this.zoom;
      for (let y = y1!; y < y2!; y++) for (let x = x1!; x < x2!; x++)
        paint(x, y, createHash("md5").update(`${text}:${Math.floor((x - x1!) / block)}:${Math.floor((y - y1!) / block)}`).digest()[0]! > 127 ? 230 : 60);
    };
    if (this.screen === "menu") { words(menuHeading, "title"); words(startButton, "start"); }
    if (this.screen === "play") {
      words(hud, "pause");
      words([200 + this.ticks * 90, 500, 320 + this.ticks * 90, 640], "enemy");
    }
    if (this.screen === "choice") { words(choiceHeading, "level up"); this.cards.forEach((name, i) => words(cardPlaces[i]!, name)); }
    if (this.screen === "win") { words(winHeading, "stage clear"); words(nextButton, "next"); }
    if (this.screen === "loss") { words(lossHeading, "defeated"); words(retryButton, "retry"); }
    const png = PNG.sync.write(image);
    return { window: this.window, geometry: "g", png, capturedAt: new Date().toISOString(), sha256: createHash("sha256").update(png).digest("hex") };
  }

  async execute(action: DesktopAction) {
    if (!this.armed) throw Error("Input is not armed");
    this.inputs.push(action);
    if (action.kind !== "click" || this.broken) return;
    const x = ((action.point.x * this.width - this.width / 2) / this.zoom + W / 2) / 0.4, y = (action.point.y * this.height - 80) / this.zoom / 0.32;
    const hit = ([x1, y1, x2, y2]: Rect) => x >= x1 && x <= x2 && y >= y1 && y <= y2;
    const begin = () => { this.screen = "play"; this.ticks = 0; };
    if (this.screen === "menu" && hit(startButton)) begin();
    else if (this.screen === "win" && hit(nextButton)) { this.stage++; begin(); }
    else if (this.screen === "loss" && hit(retryButton)) begin();
    else if (this.screen === "choice") {
      const index = cardPlaces.findIndex(hit);
      if (index >= 0) { this.chosen.push(this.cards[index]!); this.screen = "play"; this.ticks = 3; }
    }
  }
}

const box = ([x1, y1, x2, y2]: Rect) => ({ x1, y1, x2, y2 });
const still = { mode: "off", description: "", region: { x1: 0, y1: 0, x2: 0, y2: 0 }, player: { x: 0, y: 0 }, targets: [], control: "pointer", left_key: "", right_key: "", key: "", seconds: 0 };

/** Stands in for the model: it names what is on screen and what to do there. */
function teacher(game: StageGame, goal = 2) {
  const requests: BrainRequest[] = [];
  const brain: Brain & { requests: BrainRequest[] } = { requests, async ask(request) {
    requests.push(request);
    const screen = { name: "", kind: game.screen as string, anchors: [] as object[], advance: { x: 0, y: 0 }, options: [] as object[] };
    let click: { x: number; y: number } | undefined;
    if (game.screen === "menu") Object.assign(screen, { name: "main menu", anchors: [box(menuHeading)], advance: click = centre(startButton) });
    if (game.screen === "play") Object.assign(screen, { name: "in play", anchors: [box(hud)] });
    if (game.screen === "choice") {
      Object.assign(screen, { name: "level up", anchors: [box(choiceHeading)],
        options: game.cards.map((label, i) => ({ ...box(cardPlaces[i]!), label, value: label === "Damage" ? 9 : 2 })) });
      click = centre(cardPlaces[game.cards.indexOf("Damage")]!);
    }
    if (game.screen === "win") Object.assign(screen, { name: "stage clear", anchors: [box(winHeading)], advance: click = centre(nextButton) });
    if (game.screen === "loss") Object.assign(screen, { name: "defeat", anchors: [box(lossHeading)], advance: click = centre(retryButton) });
    return { usd: 0.001, ms: 1, value: {
      scene: screen.name, assessment: "none", assessment_note: "", plan: "", wait_ms: 0, status: "continue", say: "", remember: [], memo: "",
      reflex: still, screen, goal_wins: goal, choices: [], mode: "keep",
      actions: click ? [{ kind: "click", ...click, x2: 0, y2: 0, key: "", ms: 0, amount: 0, label: "go" }] : []
    } };
  } };
  return brain;
}
const forbidden: Brain = { ask: async () => { throw Error("No model call is allowed here"); } };

function play(game: StageGame, brain: Brain, knowledge: Knowledge, mode: AgentMode, journal: Record<string, unknown>[] = [], wins?: number) {
  return new GameAgent({ session: game, window: game.window, objective: "Clear two stages", knowledge, brain, mode, patienceMs: 0,
    save: () => {}, journal: { record: e => { journal.push(e); } }, ...(wins ? { wins } : {}) });
}

describe("acquiring skills and playing without the model", { timeout: 60_000 }, () => {
  it("learns every screen with the model, then clears the stages again with no calls at all", async () => {
    const knowledge = emptyKnowledge(), first = new StageGame(), model = teacher(first);
    const learning = play(first, model, knowledge, "learn");
    expect((await learning.run()).outcome).toBe("complete");
    expect(learning.wins).toBe(2);
    expect(model.requests.length).toBeGreaterThan(4);
    expect([...new Set(knowledge.skills.map(k => k.kind))].sort()).toEqual(["choice", "menu", "play", "win"]);
    expect(knowledge.cards.map(c => c.label).sort()).toEqual(["Damage", "Shield"]);

    // A later session: only what was saved, and a model that must not be touched.
    const saved = emptyKnowledge();
    Object.assign(saved, JSON.parse(JSON.stringify(knowledge)));
    const again = new StageGame();
    const alone = play(again, forbidden, saved, "independent");
    const result = await alone.run();
    expect(result).toMatchObject({ outcome: "complete" });
    expect(alone.calls).toBe(0);
    expect(alone.wins).toBe(2);
    expect(again.stage).toBeGreaterThanOrEqual(2);
    // The cards swapped places on the second stage and the same one was still chosen.
    expect(again.chosen).toEqual(["Damage", "Damage"]);
    expect(alone.localActions).toBeGreaterThan(3);
    // Used twice with the intended effect: validated. Used once: still unverified.
    expect(saved.skills.find(k => k.kind === "choice")!.status).toBe("validated");
    expect(saved.skills.find(k => k.kind === "menu")!.status).toBe("unverified");
    expect(saved.skills.find(k => k.kind === "play")!.plays[0]!.wins).toBeGreaterThan(0);
  });

  it("uses what it learned in a window of another shape or zoom", async () => {
    const knowledge = emptyKnowledge(), first = new StageGame(), model = teacher(first);
    expect((await play(first, model, knowledge, "learn").run()).outcome).toBe("complete");

    // Taller, wider, zoomed in, and zoomed out; nothing is learned again.
    for (const [width, height, zoom] of [[400, 470, 1], [520, 400, 1], [520, 500, 1.25], [400, 400, 0.85]] as const) {
      const game = new StageGame(width, height, zoom), saved = emptyKnowledge();
      Object.assign(saved, JSON.parse(JSON.stringify(knowledge)));
      const alone = play(game, forbidden, saved, "independent");
      expect(await alone.run(), `${width}x${height} at ${zoom}`).toMatchObject({ outcome: "complete" });
      expect(alone.calls).toBe(0);
      expect(game.chosen, `${width}x${height} at ${zoom}`).toEqual(["Damage", "Damage"]);
      expect(saved.skills.length).toBe(knowledge.skills.length);
    }
  }, 240_000);

  it("asks the model only for what it has not seen, and less the next time", async () => {
    const knowledge = emptyKnowledge(), first = new StageGame(), model = teacher(first, 1);
    const learning = play(first, model, knowledge, "adaptive");
    expect((await learning.run()).outcome).toBe("complete");
    const taught = model.requests.length;
    expect(taught).toBeGreaterThan(0);

    // The next game is lost, a screen the bot has not met.
    const second = new StageGame();
    second.result = "loss";
    const tutor = teacher(second, 1);
    const journal: Record<string, unknown>[] = [];
    const next = play(second, tutor, knowledge, "adaptive", journal);
    const run = next.run();
    for (let i = 0; i < 600 && !(next.losses && second.screen === "play"); i++) await new Promise(r => setTimeout(r, 50));
    await next.stop();
    await run;
    expect(next.losses).toBe(1);
    expect(tutor.requests.length).toBeLessThan(taught);
    expect(Object.keys(next.asked)).toEqual(["this is a screen I have not learned"]);
    expect(knowledge.skills.map(k => k.kind)).toContain("loss");
  });

  it("after repeated defeats asks for help from the result screen until play resumes", async () => {
    const knowledge = emptyKnowledge(), first = new StageGame();
    await play(first, teacher(first, 1), knowledge, "learn").run();
    const hard = new StageGame();
    hard.result = "loss";
    const screens: string[] = [];
    const tutor = teacher(hard, 1);
    const watching: Brain = { ask: (request, signal) => { screens.push(hard.screen); return tutor.ask(request, signal); } };
    const agent = play(hard, watching, knowledge, "adaptive");
    const run = agent.run();
    for (let i = 0; i < 900 && agent.asked["working out repeated defeats"] !== 2; i++) await new Promise(r => setTimeout(r, 50));
    await agent.stop();
    await run;
    expect(agent.losses).toBeGreaterThanOrEqual(2);
    expect(agent.asked["working out repeated defeats"]).toBe(2);
    // The loss screen is learned once. After the second defeat the model sees it again, then the stage.
    expect(screens).toEqual(["loss", "loss", "play"]);
  });

  it("keeps a way of playing that has won, and tries another one after a defeat", () => {
    const skill = { plays: [] } as unknown as Skill;
    const reflex = (name: string) => ({ type: "steer", description: name, control: "pointer" }) as unknown as Policy["reflex"];
    const winner = addPolicy(skill, reflex("winner"));
    winner.wins = 1;
    winner.losses = 40;
    for (let i = 0; i < 10; i++) addPolicy(skill, reflex("try " + i)).losses = 1;
    expect(skill.plays).toHaveLength(6);
    expect(skill.plays).toContain(winner);
    const fresh = addPolicy(skill, reflex("fresh"));
    expect(bestPolicy(skill)).toBe(fresh);
    expect(bestPolicy(skill, new Map([[fresh, 1]]))).not.toBe(fresh);
  });

  it("says what it is missing instead of calling the model", async () => {
    const game = new StageGame();
    const alone = play(game, forbidden, emptyKnowledge(), "independent");
    const result = await alone.run();
    expect(result.outcome).toBe("assistance");
    expect(result.reason).toContain("a screen I have not learned");
    expect(alone.calls).toBe(0);
    expect(game.inputs).toEqual([]);
  });

  it("notices when a learned button stops working, and stops rather than pressing for ever", async () => {
    const knowledge = emptyKnowledge(), first = new StageGame();
    await play(first, teacher(first, 1), knowledge, "learn").run();
    const broken = new StageGame();
    broken.broken = true;
    const alone = play(broken, forbidden, knowledge, "independent");
    const result = await alone.run();
    expect(result.outcome).toBe("assistance");
    expect(result.reason).toContain("had no effect");
    expect(broken.inputs.length).toBe(3);
  });
});
