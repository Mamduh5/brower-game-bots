import { BrainError, type Brain, type BrainAnswer, type BrainRequest } from "@game-bots/agent-player";
import { coachEnv, ledgerFile, readLedger, updateLedger, usd } from "./coach-budget.js";

/** The vision model behind the window agent: configuration, request shape and spending limits. */
export type AgentProvider = "google" | "openai";

// USD per million tokens, rounded up from the providers' published prices. See docs/window-coach.md.
export const agentRates: Record<AgentProvider, Record<string, { input: number; output: number }>> = {
  google: {
    "gemini-3.8-flash": { input: 1.875, output: 7.5 },
    "gemini-3.6-flash": { input: 1.875, output: 7.5 },
    "gemini-3.5-flash-lite": { input: 0.375, output: 2.5 }
  },
  openai: {
    "gpt-6.1-terra": { input: 2.5, output: 5 },
    "gpt-6.2-sol": { input: 2.5, output: 10 },
    "gpt-6-luna": { input: 0.25, output: 0.5 }
  }
};
const defaults = { google: "gemini-3.8-flash", openai: "gpt-6.1-terra" };
const names = { google: "Google AI", openai: "OpenAI" };
const maxOutput = 4000;

export interface AgentSettings {
  provider: AgentProvider;
  model: string;
  problem: string;
  sessionUsd: number;
  sessionCalls: number;
  monthUsd: number;
}

/**
 * Read on every use, so a key added to .env.coach works without a restart.
 * `overrides` replaces individual COACH_ settings for one caller, such as a test run.
 */
export function agentSettings(root: string, overrides: NodeJS.Dict<string> = {}): AgentSettings & { key: string } {
  const env = { ...coachEnv(root), ...overrides };
  const read = (name: string) => (env["COACH_" + name] ?? "").trim();
  const usable = (p: AgentProvider) => /^[!-~]{8,1024}$/.test(read(p.toUpperCase() + "_API_KEY")) && read(p.toUpperCase() + "_ENABLED") !== "false";
  const wanted = read("AGENT_PROVIDER") || "auto";
  const provider: AgentProvider = wanted === "openai" || wanted === "google" ? wanted : usable("google") || !usable("openai") ? "google" : "openai";
  const upper = provider.toUpperCase();
  const model = read(`AGENT_${upper}_MODEL`) || defaults[provider];
  const limit = (value: string, fallback: number) => /^\d{1,4}(\.\d{1,6})?$/.test(value) ? Number(value) : value ? NaN : fallback;
  const sessionUsd = limit(read("AGENT_SESSION_USD"), 0.5), sessionCalls = limit(read("AGENT_SESSION_CALLS"), 100);
  const monthUsd = limit(read(upper + "_MONTH_USD"), provider === "google" ? 20 : 24);
  const problem = !["auto", "google", "openai"].includes(wanted) ? "COACH_AGENT_PROVIDER must be auto, google or openai."
    : !usable(provider) ? (/^[!-~]{8,1024}$/.test(read(provider.toUpperCase() + "_API_KEY"))
      ? `Set COACH_${provider.toUpperCase()}_ENABLED=true in .env.coach to use that key.`
      : "Add a Google or OpenAI API key to .env.coach to use the window agent.")
    : !agentRates[provider][model] ? `Unsupported agent model ${model}. Choose one of: ${Object.keys(agentRates[provider]).join(", ")}.`
    : [sessionUsd, sessionCalls, monthUsd].some(Number.isNaN) ? "Invalid spending limit in .env.coach."
    : "";
  return { provider, model, problem, sessionUsd, sessionCalls, monthUsd, key: problem ? "" : read(upper + "_API_KEY") };
}

export function buildRequest(provider: AgentProvider, model: string, key: string, request: BrainRequest) {
  const parts = request.images.map(i => ({ label: i.label, data: i.png.toString("base64") }));
  if (provider === "openai") return {
    url: "https://api.openai.com/v1/responses",
    headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
    body: {
      model, instructions: request.instructions, store: false, service_tier: "default",
      input: [{ role: "user", content: [
        { type: "input_text", text: request.prompt },
        ...parts.flatMap(p => [{ type: "input_text", text: p.label },
          { type: "input_image", image_url: "data:image/png;base64," + p.data, detail: "high" }])
      ] }],
      reasoning: { effort: "low" }, max_output_tokens: maxOutput,
      text: { format: { type: "json_schema", name: request.name, strict: true, schema: request.schema } }
    }
  };
  return {
    url: `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`,
    headers: { "content-type": "application/json", "x-goog-api-key": key },
    body: {
      systemInstruction: { parts: [{ text: request.instructions }] },
      contents: [{ role: "user", parts: [
        { text: request.prompt },
        ...parts.flatMap(p => [{ text: p.label }, { inlineData: { mimeType: "image/png", data: p.data } }])
      ] }],
      generationConfig: {
        thinkingConfig: { thinkingLevel: model.includes("lite") ? "MINIMAL" : "LOW" }, maxOutputTokens: maxOutput,
        responseMimeType: "application/json", responseJsonSchema: unbounded(request.schema),
        ...(parts.length ? { mediaResolution: "MEDIA_RESOLUTION_HIGH" } : {})
      }
    }
  };
}

/** Gemini refuses a schema of this size when it also carries list limits; replies are trimmed on arrival instead. */
function unbounded(schema: unknown): unknown {
  if (Array.isArray(schema)) return schema.map(unbounded);
  if (!schema || typeof schema !== "object") return schema;
  return Object.fromEntries(Object.entries(schema).filter(([key]) => key !== "maxItems").map(([key, value]) => [key, unbounded(value)]));
}

interface Decoded { value: unknown; input: number; output: number }
const count = (v: unknown) => Number.isSafeInteger(v) && (v as number) >= 0 ? v as number : 0;

export function decodeResponse(provider: AgentProvider, raw: any): Decoded {
  let text = "", complete = "", input = 0, output = 0;
  if (provider === "openai") {
    complete = raw?.status === "completed" ? "" : String(raw?.incomplete_details?.reason ?? raw?.status ?? "no status");
    text = (raw?.output ?? []).filter((o: any) => o?.type === "message").flatMap((o: any) => o.content ?? [])
      .filter((c: any) => c?.type === "output_text").map((c: any) => c.text).join("");
    input = count(raw?.usage?.input_tokens); output = count(raw?.usage?.output_tokens);
  } else {
    const candidate = raw?.candidates?.[0];
    complete = candidate?.finishReason === "STOP" ? "" : String(candidate?.finishReason ?? raw?.promptFeedback?.blockReason ?? "no candidate");
    text = (candidate?.content?.parts ?? []).filter((p: any) => !p?.thought && typeof p?.text === "string").map((p: any) => p.text).join("");
    const usage = raw?.usageMetadata;
    input = count(usage?.promptTokenCount);
    output = Math.max(count(usage?.totalTokenCount) - input, count(usage?.candidatesTokenCount) + count(usage?.thoughtsTokenCount));
  }
  let value: unknown;
  try { value = complete ? undefined : JSON.parse(text); } catch { complete = "not JSON"; }
  if (complete) throw Object.assign(new BrainError(`The AI reply was incomplete (${complete.replace(/[^\w ]/g, "").slice(0, 40)}).`, true), { input, output });
  return { value, input, output };
}

async function readBounded(response: Response): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) return "";
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      size += chunk.value.length;
      if (size > 512 * 1024) throw new BrainError("The AI reply was too large.", true);
      chunks.push(chunk.value);
    }
  } finally { await reader.cancel().catch(() => undefined); }
  return Buffer.concat(chunks).toString("utf8");
}

/** Images dominate the input. Estimate high; the real usage replaces the estimate. */
export function estimateTokens(provider: AgentProvider, request: BrainRequest) {
  const words = Math.ceil((request.instructions.length + request.prompt.length + JSON.stringify(request.schema).length) / 3);
  return words + request.images.reduce((sum, i) =>
    sum + (provider === "google" ? 1200 : Math.ceil(Math.ceil(i.width / 32) * Math.ceil(i.height / 32) * 1.5)), 0);
}

/** One run's model access. Both the run limit and the monthly limit are reserved before a call. */
export class VisionBrain implements Brain {
  spentUsd = 0;
  calls = 0;
  private readonly settings: AgentSettings;
  readonly #key: string;

  constructor(private readonly root: string, private readonly fetcher: typeof fetch = fetch, private readonly timeoutMs = 60_000,
    overrides: NodeJS.Dict<string> = {}) {
    const { key, ...settings } = agentSettings(root, overrides);
    if (settings.problem) throw new BrainError(settings.problem);
    this.settings = settings;
    this.#key = key;
  }

  get description() { return `${names[this.settings.provider]} ${this.settings.model}`; }

  async ask(request: BrainRequest, signal: AbortSignal): Promise<BrainAnswer> {
    const { provider, model, sessionUsd, sessionCalls, monthUsd } = this.settings;
    const rate = agentRates[provider][model]!;
    const price = (input: number, output: number) => Math.ceil(input * rate.input + output * rate.output);
    const reserve = price(estimateTokens(provider, request), maxOutput);
    if (this.calls >= sessionCalls) throw new BrainError(`This run reached its limit of ${sessionCalls} AI calls.`, false, true);
    if (this.spentUsd * usd + reserve > sessionUsd * usd)
      throw new BrainError(`This run reached its AI spending limit of $${sessionUsd}. Raise COACH_AGENT_SESSION_USD or press Start again.`, false, true);
    const file = ledgerFile(this.root, provider);
    updateLedger(file, month => {
      if (month.micros + reserve > monthUsd * usd)
        throw new BrainError(`The monthly ${names[provider]} limit of $${monthUsd} is reached.`, false, true);
      month.micros += reserve; month.calls++; month.unconfirmed++;
    });
    this.calls++;
    this.spentUsd += reserve / usd;

    const started = performance.now();
    let settled: { micros: number; input: number; output: number } | undefined;
    const limit = AbortSignal.any([signal, AbortSignal.timeout(this.timeoutMs)]);
    try {
      const { url, headers, body } = buildRequest(provider, model, this.#key, request);
      const response = await this.fetcher(url, { method: "POST", headers, body: JSON.stringify(body), redirect: "error", signal: limit });
      const text = await readBounded(response);
      if (!response.ok) {
        // A rejected request is not billed; keep a token charge so the call still counts.
        if (response.status >= 400 && response.status < 500) settled = { micros: 1, input: 0, output: 0 };
        throw this.httpError(response.status, text);
      }
      let decoded: Decoded;
      try { decoded = decodeResponse(provider, JSON.parse(text)); }
      catch (error) {
        const used = error as Partial<Decoded>;
        if (used.input && used.output) settled = { micros: price(used.input, used.output), input: used.input, output: used.output };
        throw error instanceof BrainError ? error : new BrainError("The AI reply could not be read.", true);
      }
      if (decoded.input && decoded.output) settled = { micros: price(decoded.input, decoded.output), input: decoded.input, output: decoded.output };
      return { value: decoded.value, usd: (settled?.micros ?? reserve) / usd, ms: Math.round(performance.now() - started) };
    } catch (error) {
      if (error instanceof BrainError) throw error;
      if (signal.aborted) throw new BrainError("The AI request was cancelled.");
      throw new BrainError(limit.aborted ? "The AI did not answer in time." : "Could not reach the AI provider.", true);
    } finally {
      const delta = (settled?.micros ?? reserve) - reserve;
      this.spentUsd += delta / usd;
      updateLedger(file, month => {
        month.lastLatencyMs = Math.round(performance.now() - started);
        if (settled) {
          month.micros = Math.max(month.calls, month.micros + delta);
          month.inputTokens += settled.input; month.outputTokens += settled.output;
          month.unconfirmed = Math.max(0, month.unconfirmed - 1);
        }
      });
    }
  }

  /** Keep the provider's own explanation for diagnosis, without ever echoing the key. */
  private httpError(status: number, body: string) {
    let detail = "";
    try {
      const error = JSON.parse(body)?.error;
      detail = [error?.status ?? error?.code ?? error?.type, error?.message].filter(Boolean).join(": ");
    } catch { /* A non-JSON error page adds nothing useful. */ }
    detail = detail.split(this.#key).join("[key]").replace(/\s+/g, " ").slice(0, 240);
    const retry = status === 429 || status >= 500;
    const advice = [401, 403].includes(status) ? "Check the API key in .env.coach."
      : status === 404 ? "Check that your account has access to this model."
      : status === 429 ? "The provider's rate or quota limit was hit." : "";
    return new BrainError([`${names[this.settings.provider]} returned HTTP ${status}.`, advice, detail].filter(Boolean).join(" "),
      retry && !/insufficient_quota|billing/i.test(detail));
  }

  /** For display: what is configured and what this month has used. */
  static status(root: string) {
    const { key: _key, ...settings } = agentSettings(root);
    let month = { micros: 0, calls: 0 };
    let problem = settings.problem;
    try { month = readLedger(ledgerFile(root, settings.provider)); }
    catch { problem = "AI usage record is unreadable. Repair data/coach-usage."; }
    return { ...settings, problem, name: names[settings.provider], monthSpentUsd: month.micros / usd, monthCalls: month.calls };
  }
}
