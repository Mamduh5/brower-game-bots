import type { DesktopAction } from "@game-bots/environment-sdk";
import { z } from "zod";
import { compareScenes, findMark, type Color, type Mark, type Scene } from "./scene.js";
import { keyName, Lesson, ProbeKey, windowGoal, type Direction, type WindowStep } from "./window-language.js";

const layouts = {
  wasd: { right: "KeyD", left: "KeyA", up: "KeyW", down: "KeyS" },
  arrows: { right: "ArrowRight", left: "ArrowLeft", up: "ArrowUp", down: "ArrowDown" }
};
type Rules = {
  layout: "arrows" | "wasd" | "auto";
  duration: number;
  avoid: Set<string>;
  keys: Map<string, string>;
  player?: Color;
  target?: Color;
};
export function rulesFor(lessons: Lesson[]) {
  const rules: Rules = { layout: "auto", duration: 155, avoid: new Set(), keys: new Map() };
  for (const lesson of lessons) {
    switch (lesson.kind) {
      case "layout":
        rules.layout = lesson.value;
        for (const direction of Object.keys(layouts.wasd)) rules.keys.delete(direction);
        break;
      case "duration": rules.duration = lesson.value; break;
      case "bind": rules.keys.set(lesson.role, lesson.key); break;
      case "ban": if (lesson.avoid) rules.avoid.add(lesson.key); else rules.avoid.delete(lesson.key); break;
      case "color": rules[lesson.role] = lesson.color; break;
    }
  }
  return rules;
}

// Every sample describes a single completed experiment. A changed scene is a
// weaker signal than displacement of the requested object in two observations.
export const Effect = z.object({
  key: ProbeKey, duration: z.number().int().min(60).max(600),
  dx: z.number().min(-1).max(1), dy: z.number().min(-1).max(1),
  response: z.boolean(), tracked: z.string().max(12), change: z.number().min(0).max(1)
});
export type Effect = z.infer<typeof Effect>;
function model(samples: Effect[], key: string, player?: Color) {
  const all = samples.filter(s => s.key === key && (player ? !s.tracked || s.tracked === player : true));
  const specific = all.filter(s => s.tracked === player);
  const recent = (specific.length ? specific : all).slice(-5);
  const count = recent.length;
  const motion = recent.filter(s => s.response && (s.dx || s.dy));
  const average = (axis: "dx" | "dy") => motion.reduce((acc, s) => acc + s[axis], 0) / (motion.length || 1);
  const dx = average("dx"), dy = average("dy");
  const matches = motion.filter(s => dx * s.dx + dy * s.dy > 0).length;
  const consistency = matches > count / 2 ? matches : 0;
  return { count, dx, dy, responses: recent.filter(s => s.response).length, consistency };
}
export function learnedControls(history: Effect[]) {
  return [...new Set(history.map(s => s.key))].map(key => {
    const m = model(history, key);
    const motion = m.consistency ? " · motion " + (Math.abs(m.dx) >= Math.abs(m.dy)
      ? m.dx > 0 ? "right" : "left" : m.dy > 0 ? "down" : "up") : "";
    return { id: "effect-" + key, source: "observation", status: m.consistency >= 2 ? "repeated motion" : "testing",
      detail: keyName(key) + " · visible response in " + m.responses + "/" + m.count + " recent probes" + motion };
  });
}

// Associate a candidate player with the input only after two controls have
// repeatedly displaced the same visual feature in opposing directions.
export function inferPlayer(history: Effect[]): Color | undefined {
  const recent = history.slice(-32).filter(s => s.tracked);
  const possible = new Set<Color>();
  for (const c of new Set(recent.map(s => s.tracked as Color))) {
    const ofColor = recent.filter(s => s.tracked === c);
    const repeated = [...new Set(ofColor.map(s => s.key))].map(k => model(ofColor, k, c)).filter(m => m.consistency >= 2);
    if (repeated.some(a => repeated.some(b => a.dx * b.dx + a.dy * b.dy < -.00001))) possible.add(c);
  }
  return possible.size === 1 ? [...possible][0] : undefined;
}

const dist = (a: Mark, b: Mark) => Math.hypot(b.x - a.x, b.y - a.y);
const close = (a: Mark, b: Mark) => Math.hypot(Math.max(0, Math.abs(a.x - b.x) - (a.width + b.width) / 2),
  Math.max(0, Math.abs(a.y - b.y) - (a.height + b.height) / 2)) <= .018;
const orientation = (dx: number, dy: number): Direction => Math.abs(dx) >= Math.abs(dy)
  ? dx > 0 ? "right" : "left" : dy > 0 ? "down" : "up";
const help = (reason: string) => ({ kind: "help" as const, reason });
const pct = (value: number) => Math.round(value * 100) + "%";
function stable(before: Scene, now: Scene, color: Color) {
  const mark = findMark(now, color);
  if (!mark) return;
  const previous = findMark(before, color, mark);
  if (!previous || dist(previous, mark) > .025) return;
  if (before.marks.some(m => m !== previous && m.color === color && m.area > previous.area * .65)) return;
  if (now.marks.some(m => m !== mark && m.color === color && m.area > mark.area * .65)) return;
  return mark;
}
function candidates(rules: Rules, direction?: Direction) {
  const keys: string[] = [];
  const order: Direction[] = ["right", "left", "up", "down"];
  for (const layout of (rules.layout === "auto" ? ["wasd", "arrows"] as const : [rules.layout])) {
    for (const d of direction ? [direction] : order) keys.push(rules.keys.get(d) ?? layouts[layout][d]);
  }
  return [...new Set(keys)].filter(k => !rules.avoid.has(k));
}
export interface TrialAction {
  kind: "act";
  action: DesktopAction;
  reason: string;
  actor?: Mark;
  destination?: Mark;
}
type Decision = TrialAction | ReturnType<typeof help> |
  { kind: "done" | "observe"; reason: string };

function press(keys: string[], rules: Rules, reason: string, duration = rules.duration): Decision {
  if (!keys.length || keys.some(k => rules.avoid.has(k))) return help("A correction rules out that control. Teach another key.");
  return { kind: "act", action: { kind: "hold", keys, buttons: [], durationMs: duration },
    reason: reason + " · " + keys.map(keyName).join(" + ") + " for " + duration + " ms" };
}

/** Only visible consequences drive the model. A session can have multiple
 * trials, each retaining the active step and the preceding observations. */
export class WindowStudy {
  readonly steps: WindowStep[];
  private index = 0;
  private missing = 0;
  private stalled = 0;
  private tested = new Map<string, number>();
  private opening: number;
  private unresolved = "";
  progress = "Measuring the scene at rest";
  constructor(objective: string, readonly history: Effect[]) {
    this.steps = windowGoal(objective);
    this.opening = history.length;
  }
  get discoveryOnly() {
    return this.steps.some(s => s.kind === "discover" && !s.explicit);
  }
  get stage() { return this.index + 1; }
  private advance(reason: string): Decision {
    this.index++;
    this.opening = this.history.length;
    this.tested.clear();
    this.stalled = this.missing = 0;
    this.progress = reason;
    return this.index === this.steps.length ? { kind: "done", reason } :
      { kind: "observe", reason: reason + ". Checking the next step." };
  }
  private lost(reason: string): Decision {
    return ++this.missing > 3 ? help(reason) : { kind: "observe", reason: "Checking again without sending input. " + reason };
  }
  decide(idle: Scene, current: Scene, rules: Rules): Decision {
    if (this.unresolved) return help(this.unresolved);
    const step = this.steps[this.index];
    if (!step) return { kind: "done", reason: this.progress };
    if (this.stalled >= 6) return help("No sustained progress in six probes. Check the scene or teach a different control.");
    if (step.kind === "discover") return this.discover(step, rules);
    if (step.kind === "reach") return this.reach(step, idle, current, rules);
    this.progress = "Step " + this.stage + " of " + this.steps.length;
    if (step.kind === "click") {
      const button = stable(idle, current, step.target);
      if (!button) return this.lost("I need one distinct, stable " + step.target + " object.");
      const { x, y } = button;
      if (x < .02 || x > .98 || y < .02 || y > .98) return help("The requested object is too close to the window edge.");
      return { kind: "act", action: { kind: "click", point: { x, y }, button: "left", durationMs: 55 },
        reason: "Click the visible " + step.target + " object once" };
    }
    if (step.kind === "look") {
      const { direction: d } = step;
      const x = d === "right" ? .63 : d === "left" ? .37 : .5;
      const y = d === "up" ? .37 : d === "down" ? .63 : .5;
      return { kind: "act", action: { kind: "move", point: { x, y } }, reason: "Test pointer movement " + d };
    }
    if (step.kind === "press") return press(step.keys, rules, "Try the requested input");
    const mapped = rules.keys.get(step.role);
    if (mapped) return press([mapped], rules, "Use taught control for " + step.role);
    if (step.role === "jump") return press(["Space"], rules, "Test a possible jump");
    if (step.role === "inventory" || step.role === "interact") return help("Teach this control, e.g. “Use E to interact” or “I opens inventory”.");
    const keys = candidates(rules, step.role);
    const observed = candidates(rules).find(key => {
      const m = model(this.history, key);
      return m.consistency >= 2 && orientation(m.dx, m.dy) === step.role;
    });
    return press(observed ? [observed] : keys.slice(0, 1), rules, "Test moving " + step.role);
  }

  private discover(step: Extract<WindowStep, { kind: "discover" }>, rules: Rules): Decision {
    const keys = candidates(rules);
    const samples = this.history.slice(this.opening);
    const reliable = keys.filter(key => model(this.history, key).consistency >= 2 &&
      samples.some(s => s.key === key && s.response && (s.dx || s.dy)));
    this.progress = this.tested.size + " controls tried · " + reliable.length + " repeatable movements";
    if (reliable.length >= 2) {
      const summary = "Repeated visual motion after " + reliable.map(keyName).join(", ");
      return step.explicit ? this.advance(summary) : help(summary + ". I need a visible goal to verify the requested outcome.");
    }
    if (!keys.length || samples.length >= 12) return help("Control tests inconclusive. Describe the player, target, or movement keys.");
    // Compare the most promising observations again before crediting them.
    const priority = (k: string) => {
      const m = model(this.history, k);
      const count = this.tested.get(k) ?? 0;
      return count >= 2 ? -100 : m.consistency >= 2 && count ? -10 : m.consistency ? 4 : count ? -2 : m.count ? 0 : 1;
    };
    const next = keys.sort((a, b) => priority(b) - priority(a))[0]!;
    if (priority(next) < -20) return help("No repeatable motion. Try a different control or tell me which object moves.");
    const retry = this.tested.has(next);
    return press([next], rules, retry ? "Retest the effect against idle motion" : "Probe movement",
      retry && !model(this.history, next).responses ? Math.min(600, rules.duration * 2) : rules.duration);
  }

  private reach(step: Extract<WindowStep, { kind: "reach" }>, idle: Scene, current: Scene, rules: Rules): Decision {
    const player = rules.player ?? step.player ?? inferPlayer(this.history), target = rules.target ?? step.target;
    if (!player || !target || player === target) return help("Name two colors. Try “The player is blue” and “The goal is green”, then retry.");
    const actor = stable(idle, current, player), destination = stable(idle, current, target);
    if (!actor || !destination) return this.lost("I need a distinct " + player + " player and " + target + " target in view.");
    this.missing = 0;
    const dx = destination.x - actor.x, dy = destination.y - actor.y;
    const gap = dist(actor, destination);
    this.progress = player + " → " + target + " · center gap " + pct(gap);
    if (close(actor, destination) && close(findMark(idle, player, actor)!, findMark(idle, target, destination)!)) {
      return this.advance("Verified " + player + " beside " + target + " in two observations");
    }
    const dir = orientation(dx, dy);
    const suggested = candidates(rules, dir);
    const preferred = rules.keys.get(dir);
    const keys = preferred ? suggested : candidates(rules);
    if (!keys.length) return help("No available movement controls. Teach another key.");
    // Rank the observed vector by how much it would close the gap. Unknown
    // controls start with a weak movement prior, so wrong assumptions can lose.
    const utility = (key: string) => {
      const m = model(this.history, key, player);
      if (m.consistency) return gap - Math.hypot(dx - m.dx, dy - m.dy);
      return (suggested.includes(key) ? .009 : .001) - .015 * m.count;
    };
    const key = keys.sort((a, b) => utility(b) - utility(a))[0]!;
    const m = model(this.history, key, player);
    const duration = m.count && !m.responses ? Math.min(600, 2 * rules.duration) : rules.duration;
    const move = press([key], rules, m.consistency ? "Follow measured motion toward " + target : "Test moving " + dir, duration);
    return move.kind === "act" ? { ...move, actor, destination } : move;
  }

  record(plan: TrialAction, idle: Scene, before: Scene, after: Scene, elapsedRatio = 1) {
    const baseline = compareScenes(idle, before);
    const observed = compareScenes(before, after);
    const { action, actor, destination } = plan;
    let { dx, dy, change } = observed;
    // Idle and action frames can span different durations. A uniform scroll
    // across a longer interval is not evidence that an input did anything.
    const noiseScale = 1.4 * Math.max(1, elapsedRatio);
    let response = change > baseline.change * noiseScale + .00015;
    if (observed.confidence < .5 || !response) dx = dy = 0;
    let delta = 0;
    if (actor && destination) {
      const moved = findMark(after, actor.color, actor);
      const goal = findMark(after, destination.color, destination);
      response = !!moved && !!goal && dist(moved, actor) > .004 && dist(moved, actor) < .45 &&
        dist(goal, destination) < .035 && dist(moved, actor) > dist(findMark(idle, actor.color, actor)!, actor) * noiseScale;
      dx = response ? moved!.x - actor.x : 0;
      dy = response ? moved!.y - actor.y : 0;
      if (response) delta = dist(actor, destination) - dist(moved!, goal!);
      this.stalled = delta > .003 ? 0 : this.stalled + 1;
    }
    if (action.kind === "hold" && action.keys.length === 1) {
      const key = action.keys[0]!;
      this.tested.set(key, (this.tested.get(key) ?? 0) + 1);
      let tracked = actor?.color ?? "";
      if (!actor && response && (dx || dy) && this.steps[this.index]?.kind === "discover") {
        const matching = before.marks.filter(m => {
          if (stable(idle, before, m.color) !== m) return false;
          const moved = findMark(after, m.color, m);
          return moved && Math.hypot(moved.x - m.x - dx, moved.y - m.y - dy) < .008;
        });
        if (matching.length === 1) tracked = matching[0]!.color;
      }
      this.history.push(Effect.parse({ key, duration: action.durationMs, dx, dy, change, response, tracked }));
    }
    const step = this.steps[this.index]!;
    const note = !response ? "No distinct response above idle motion" :
      actor ? "Target gap " + (delta > 0 ? "decreased " : "increased ") + pct(Math.abs(delta)) :
      dx || dy ? "Observed motion " + orientation(dx, dy) : "Visible change, direction uncertain";
    if (step.kind !== "reach" && step.kind !== "discover") {
      // Do not silently repeat a click or a discrete command. An action
      // request can be checked for a response, not for semantic game success.
      if (response) this.advance("Input followed by visible change. In-game meaning unverified.");
      else this.unresolved = "No clear response to that input. I stopped before repeating it.";
    }
    return { note, response, change, baseline: baseline.change, dx, dy, delta };
  }
}
