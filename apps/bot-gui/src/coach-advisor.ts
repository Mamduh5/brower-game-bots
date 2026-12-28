import { z } from "zod";
import {
  coachEnv, emptyLedger as empty, ledgerFile, readLedger, updateLedger as update, usd, type Ledger
} from "./coach-budget.js";
import {
  maxOutputTokens, ProviderConfigurationError, rates, review, validateMetrics, type Provider, type Suggestion
} from "./coach-advisor-provider.js";

const amount = z.string().regex(/^\d{1,4}(?:\.\d{1,6})?$/).transform(n => Math.round(Number(n) * usd));
const limits = z.object({
  monthly: amount, session: amount,
  calls: z.string().regex(/^\d{1,3}$/).transform(Number),
  timeout: z.string().regex(/^\d{4,5}$/).transform(Number).pipe(z.number().min(1000).max(60000))
});

function config(provider: Provider, env: NodeJS.Dict<string>) {
  const get = (name: string) => env[`COACH_${provider.toUpperCase()}_${name}`];
  const key = get("API_KEY") ?? "";
  const choices = rates[provider];
  const rate = choices.find(r => r.model === get("MODEL"));
  const parsed = limits.safeParse({
    monthly: get("MONTH_USD"), session: get("SESSION_USD"),
    calls: get("SESSION_CALLS"), timeout: env.COACH_TIMEOUT_MS
  });
  const error = get("ENABLED") !== "true" ? "Disabled. Configure .env.coach and restart the GUI."
    : !/^[!-~]{8,1024}$/.test(key) ? "Missing or invalid API key. Check .env.coach and restart the GUI."
    : !rate ? "Unsupported model. Check the priced choices in .env.example."
    : !parsed.success ? "Invalid budget, request limit or timeout. Check .env.coach."
    : "";
  return {
    key, error, rate: rate ?? choices[0],
    ...(parsed.success ? parsed.data : { monthly: 0, session: 0, calls: 0, timeout: 0 })
  };
}

function settings(root: string) {
  const env = coachEnv(root);
  return { openai: config("openai", env), google: config("google", env) };
}

type Config = ReturnType<typeof config>;
function cost({ rate }: Config, input = 16_384, output = maxOutputTokens): number {
  return Math.ceil(input * rate.input + output * rate.output);
}

function newSession() {
  return { openai: { calls: 0, micros: 0 }, google: { calls: 0, micros: 0 } };
}
type Session = ReturnType<typeof newSession>[Provider];
function unavailable(conf: Config, session: Session, month: Ledger) {
  if (conf.error) return conf.error;
  if (session.calls >= conf.calls) return "Session request limit reached.";
  if (session.micros + cost(conf) > conf.session) return "Insufficient remaining session budget.";
  if (month.micros + cost(conf) > conf.monthly) return "Insufficient remaining monthly budget.";
  return "";
}

/** One explicit review can propose a single experiment. The real-time input loop never waits for AI. */
export class CoachAdvisor {
  readonly #config: ReturnType<typeof settings>;
  private session = newSession();
  private paused = false;
  private pending: AbortController | undefined;

  constructor(private readonly repoRoot: string, private readonly request: typeof fetch = fetch) {
    this.#config = settings(repoRoot);
  }

  beginSession() {
    this.pending?.abort();
    this.session = newSession();
  }
  pause() { this.paused = true; this.pending?.abort(); }
  resume() { this.paused = false; }

  status() {
    const month = new Date().toISOString().slice(0, 7);
    const describe = (provider: Provider) => {
      const c = this.#config[provider], s = this.session[provider];
      let usage = empty, error = "";
      try { usage = readLedger(ledgerFile(this.repoRoot, provider, month)); error = unavailable(c, s, usage); }
      catch { error = "AI usage unavailable. Repair data/coach-usage before requesting a review."; }
      return {
        ready: !error, message: error || "Configured. Access is checked on request.", model: c.rate.model,
        monthUsd: usage.micros / usd, monthLimitUsd: c.monthly / usd, calls: usage.calls,
        sessionUsd: s.micros / usd, sessionLimitUsd: c.session / usd, sessionCalls: s.calls,
        sessionLimitCalls: c.calls, inputTokens: usage.inputTokens, outputTokens: usage.outputTokens,
        lastLatencyMs: usage.lastLatencyMs, requestMaxUsd: cost(c) / usd, unconfirmed: usage.unconfirmed
      };
    };
    return { paused: this.paused, busy: Boolean(this.pending), month,
      providers: { openai: describe("openai"), google: describe("google") } };
  }

  async advise(provider: Provider, evidence: string): Promise<Suggestion> {
    if (provider !== "openai" && provider !== "google") throw new Error("Unknown advisor.");
    if (this.paused || this.pending) throw new Error("AI review is paused or busy.");
    const conf = this.#config[provider], session = this.session[provider];
    if (conf.error) throw new Error(conf.error);
    const data = validateMetrics(evidence);
    const file = ledgerFile(this.repoRoot, provider);
    const reserve = cost(conf);
    update(file, usage => {
      const error = unavailable(conf, session, usage);
      if (error) throw new Error(error);
      usage.micros += reserve;
      usage.calls++;
      usage.unconfirmed++;
    });
    session.micros += reserve;
    session.calls++;
    const controller = this.pending = new AbortController();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(conf.timeout)]);
    const started = performance.now();
    let response: Awaited<ReturnType<typeof review>> | undefined;
    try {
      const result = await review(provider, conf.rate.model, conf.key, data, signal, this.request);
      signal.throwIfAborted();
      response = result;
      return response.suggestion;
    } catch (error) {
      if (error instanceof ProviderConfigurationError) conf.error = error.message;
      throw error;
    } finally {
      this.pending = undefined;
      // On cancellation, HTTP failures, missing usage or invalid replies retain the full reservation.
      const delta = response ? cost(conf, response.inputTokens, response.outputTokens) - reserve : 0;
      update(file, usage => {
        usage.lastLatencyMs = Math.round(performance.now() - started);
        if (response) {
          usage.micros += delta;
          usage.inputTokens += response.inputTokens;
          usage.outputTokens += response.outputTokens;
          usage.unconfirmed--;
        }
      });
      session.micros += delta;
    }
  }
}
