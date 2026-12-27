import { z } from "zod";

export const Change = z.enum(["earlier", "later", "velocity", "small", "landing", "latency", "explore", "visual"]);
export type Change = z.infer<typeof Change>;
export const Strategy = z.object({
  biasMs: z.number().min(-60).max(60).default(0),
  wideMs: z.number().min(-60).max(60).default(0),
  velocity: z.boolean().default(false),
  small: z.boolean().default(false),
  landing: z.boolean().default(false),
  latency: z.boolean().default(false),
  visual: z.boolean().default(false)
});
export type Strategy = z.infer<typeof Strategy>;

export function adjust(old: Strategy, change: Change): Strategy {
  const next = { ...old };
  if (change === "earlier" || change === "later") {
    next.biasMs = Math.max(-60, Math.min(60, old.biasMs + (change === "earlier" ? 20 : -20)));
  } else if (change === "explore") {
    next.landing = !old.landing;
    next.biasMs = old.biasMs >= 0 ? -15 : 15;
  } else next[change] = true;
  return next;
}

export function describe(strategy: Strategy) {
  return [
    strategy.visual ? "Confirm approach before jumping" : "Predict crossings",
    strategy.velocity ? "short motion window" : "smoothed speed",
    strategy.landing ? "protect landing margin" : "center clearance",
    strategy.small ? "sensitive to small objects" : "",
    strategy.latency ? "prioritize fresh frames" : "",
    "lead " + (strategy.biasMs > 0 ? "+" : "") + strategy.biasMs + " ms",
    strategy.wideMs ? "wide adjustment " + strategy.wideMs + " ms" : ""
  ].filter(Boolean).join(" · ");
}

/** Local, deliberately bounded grammar. Never turn unknown prose into actions. */
export function interpret(text: string) {
  const s = text.trim().toLowerCase().replace(/[’']/g, "");
  const changes: Change[] = [];
  const command =
    /\b(stop|quit|cancel|halt)\b/.test(s) ? "stop" :
    /\bpause\b/.test(s) ? "pause" :
    /\b(why|explain|what happened|how did)\b/.test(s) ? "explain" :
    /\b(resume|continue|try again|play|start|retry|reach|score|beat|go for|get to|aim for|points?)\b/.test(s) ? "play" :
    /\b(remember|save|keep what)\b/.test(s) ? "remember" : null;
  const digits = s.match(/\b\d[\d,]*\b/)?.[0];
  const target = command === "play" && digits ? Number(digits.replaceAll(",", "")) : null;
  if (target !== null && (!Number.isInteger(target) || target < 1 || target > 99999)) throw Error("Choose a score from 1 to 99,999.");
  if (/\b(later|too early|wait longer|delay the jump|closer)\b/.test(s)) changes.push("later");
  if (/\b(earlier|too late|sooner|more lead)\b/.test(s)) changes.push("earlier");
  if (/\b(react\w*|decid\w*|decision\w*|response|latency|quicker|more quickly)\b/.test(s) && /slow|fast|quick|latency|lag/.test(s)) changes.push("latency");
  if (/speed|accelerat|velocit|speeding up|mov\w* faster|get\w* faster|faster.*(obstacle|survive)|increas.*pace/.test(s)) changes.push("velocity");
  if (/small|tiny|short obstacle|little cact/.test(s)) changes.push("small");
  if (/size|hitbox|landing|where (you|we|i) land|wide|width|cluster|clearance/.test(s)) changes.push("landing");
  if (/different (strategy|approach|tactic)|another (strategy|approach)|switch.*strategy|change.*tactic/.test(s)) changes.push("explore");
  if (/look|watch|approach|based.*timing|pay attention|only when|when necessary|see the/.test(s)) changes.push("visual");
  if (!command && !changes.length) throw Error("I couldn't map that instruction to a skill. Try “jump later”, “track increasing speed”, “watch small obstacles” or “explain why you failed”.");
  return { command, changes, target };
}
