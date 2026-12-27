import { z } from "zod";

export type Provider = "openai" | "google";

// USD per million tokens, with a margin for input caching. See docs/coach-providers.md.
export const rates = {
  openai: [
    { model: "gpt-6-luna", input: 0.25, output: 0.50 },
    { model: "gpt-6.1-terra", input: 2.50, output: 5 }
  ],
  google: [
    { model: "gemini-3.5-flash-lite", input: 0.375, output: 2.50 },
    { model: "gemini-3.6-flash", input: 1.875, output: 7.50 }
  ]
} as const;
export const maxOutputTokens = 512;
const suggestion = z.enum(["earlier", "later", "velocity", "small", "landing", "latency", "explore", "abstain"]);
export type Suggestion = z.infer<typeof suggestion>;
const recommendation = z.object({ suggestion }).strict();
const schema = {
  type: "object", additionalProperties: false, required: ["suggestion"],
  properties: { suggestion: { type: "string", enum: suggestion.options } }
};
const instructions = [
  "Review recent visual obstacle-jumping attempts against a score target. Propose one bounded experiment in JSON.",
  "Consider earlier or later takeoff, velocity changes, small obstacles, landing clearance, latency, or exploring a different strategy.",
  "leadMs estimates time to contact at launch. Positive biasMs means an earlier jump.",
  "When available, riseMs and latestMs bound estimated clearance. Launching below rise risks takeoff, above latest risks landing.",
  "The trajectory model may be wrong. Missing metrics are unknown.",
  "Choose abstain if the agent is succeeding or the measurements cannot support a change."
].join(" ");

// Only the server constructs the evidence. Reject free text, file names, images and arbitrary fields.
const metric = z.number().finite().nullable().optional();
const result = z.object({
  score: metric, success: z.boolean().nullable().optional(), actions: metric, seconds: metric,
  stale: metric, latencyMs: metric, leadMs: metric, width: metric, height: metric,
  pxPerSecond: metric, flightMs: metric, biasMs: metric, gap: metric, desiredMs: metric,
  riseMs: metric, latestMs: metric, observations: metric, nextGap: metric
}).strict();
const metrics = z.object({ target: z.number().finite(), results: z.array(result).min(1).max(32) }).strict();

export function validateMetrics(evidence: string): string {
  try {
    if (Buffer.byteLength(evidence) <= 8192) return JSON.stringify(metrics.parse(JSON.parse(evidence)));
  } catch { /* Never propagate untrusted text in parser errors. */ }
  throw new Error("Review needs a bounded summary of recent gameplay measurements.");
}

const count = z.number().int().min(0).max(10_000_000);
const responses = z.object({
  status: z.literal("completed"),
  output: z.array(z.discriminatedUnion("type", [
    z.object({ type: z.literal("reasoning") }),
    z.object({ type: z.literal("message"), content: z.tuple([z.object({
      type: z.literal("output_text"), text: z.string()
    })]) })
  ])),
  usage: z.object({ input_tokens: count.positive(), output_tokens: count.positive() })
});
const generateContent = z.object({
  candidates: z.tuple([z.object({
    finishReason: z.literal("STOP"),
    content: z.object({ parts: z.tuple([z.object({ text: z.string(), thought: z.literal(false).optional() })]) })
  })]),
  usageMetadata: z.object({
    promptTokenCount: count.positive(), candidatesTokenCount: count.positive(),
    thoughtsTokenCount: count.optional(), totalTokenCount: count.positive()
  })
});

export interface Review {
  suggestion: Suggestion;
  inputTokens: number;
  outputTokens: number;
}

export class ProviderConfigurationError extends Error {}

function decode(provider: Provider, raw: unknown): Review {
  if (provider === "openai") {
    const { output, usage } = responses.parse(raw);
    const messages = output.filter(item => item.type === "message");
    if (messages.length !== 1) throw new Error();
    return {
      ...recommendation.parse(JSON.parse(messages[0]!.content[0].text)),
      inputTokens: usage.input_tokens, outputTokens: usage.output_tokens
    };
  }
  const { candidates, usageMetadata: usage } = generateContent.parse(raw);
  return {
    ...recommendation.parse(JSON.parse(candidates[0].content.parts[0].text)),
    inputTokens: usage.promptTokenCount,
    outputTokens: Math.max(usage.totalTokenCount - usage.promptTokenCount,
      usage.candidatesTokenCount + (usage.thoughtsTokenCount ?? 0))
  };
}

async function readBounded(response: Response): Promise<unknown> {
  const reader = response.body?.getReader();
  if (!reader) throw new Error();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      size += chunk.value.length;
      if (size > 64 * 1024) throw new Error();
      chunks.push(chunk.value);
    }
  } finally { await reader.cancel().catch(() => undefined); }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

export async function review(
  provider: Provider, model: string, key: string, data: string, signal: AbortSignal, request: typeof fetch
): Promise<Review> {
  const openai = provider === "openai";
  const url = openai ? "https://api.openai.com/v1/responses"
    : `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`;
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (openai) headers.authorization = `Bearer ${key}`;
  else headers["x-goog-api-key"] = key;
  const body = openai ? {
    model, instructions, input: data, store: false, service_tier: "default",
    reasoning: { effort: "none" }, max_output_tokens: maxOutputTokens,
    text: { format: { type: "json_schema", name: "review", strict: true, schema } }
  } : {
    systemInstruction: { parts: [{ text: instructions }] },
    contents: [{ role: "user", parts: [{ text: data }] }],
    generationConfig: {
      thinkingConfig: { thinkingLevel: "MINIMAL" }, maxOutputTokens,
      responseMimeType: "application/json", responseJsonSchema: schema
    }
  };
  let status = 0;
  try {
    const response = await request(url, {
      method: "POST", headers, body: JSON.stringify(body), redirect: "error", signal
    });
    if (!response.ok) {
      status = response.status;
      await response.body?.cancel();
      throw new Error();
    }
    const output = decode(provider, await readBounded(response));
    signal.throwIfAborted();
    return output;
  } catch {
    // Never propagate response bodies, request data, keys or network/validation errors.
    if (signal.aborted) throw new Error("Review cancelled or timed out. The cost estimate retains the reservation.");
    if ([400, 401, 403, 404].includes(status)) {
      throw new ProviderConfigurationError(`Provider HTTP ${status}. Check credentials and model access, then restart the GUI.`);
    }
    if (status) throw new Error(`Provider HTTP ${status}. Check provider status and quota before retrying.`);
    throw new Error("Review failed or returned an incomplete response. Check connectivity and provider settings.");
  }
}
