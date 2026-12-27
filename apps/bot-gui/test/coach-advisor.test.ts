import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CoachAdvisor } from "../src/coach-advisor.js";

const template = readFileSync(new URL("../../../.env.example", import.meta.url), "utf8");
const sentinel = "mock_transport_only";
const evidence = JSON.stringify({ target: 300, results: [{ score: 78, success: false, latencyMs: 11 }] });
const prefix = path.join(os.tmpdir(), "bot-coach-test-");
let root: string;
beforeEach(() => { root = mkdtempSync(prefix); });
afterEach(() => {
  vi.useRealTimers();
  if (!path.resolve(root).startsWith(prefix)) throw new Error("Unsafe cleanup");
  rmSync(root, { recursive: true, force: true });
});

function configure(overrides: Record<string, string> = {}) {
  let env = template.replaceAll("ENABLED=false", "ENABLED=true").replaceAll("API_KEY=", "API_KEY=" + sentinel);
  for (const [key, value] of Object.entries(overrides)) {
    env = env.replace(new RegExp(`^COACH_${key}=.*$`, "m"), `COACH_${key}=${value}`);
  }
  writeFileSync(path.join(root, ".env.coach"), env);
}

const choice = JSON.stringify({ suggestion: "landing" });
function openai(text = choice) {
  return Response.json({
    status: "completed", usage: { input_tokens: 500, output_tokens: 20 },
    output: [{ type: "message", content: [{ type: "output_text", text }] }]
  });
}

describe("opt-in coach advisor with isolated mock transport", () => {
  it("keeps both providers off by default and fails closed on invalid settings", async () => {
    const send = vi.fn<typeof fetch>();
    await expect(new CoachAdvisor(root, send).advise("google", evidence)).rejects.toThrow("Disabled");
    writeFileSync(path.join(root, ".env.coach"), template);
    await expect(new CoachAdvisor(root, send).advise("openai", evidence)).rejects.toThrow("Disabled");
    configure({ OPENAI_MODEL: sentinel, GOOGLE_API_KEY: "" });
    const advisor = new CoachAdvisor(root, send);
    await expect(advisor.advise("google", evidence)).rejects.toThrow("API key");
    await expect(advisor.advise("openai", evidence)).rejects.toThrow("Unsupported model");
    expect(JSON.stringify(advisor.status())).not.toContain(sentinel);
    configure({ OPENAI_MONTH_USD: "-1", GOOGLE_SESSION_USD: "NaN" });
    await expect(new CoachAdvisor(root, send).advise("openai", evidence)).rejects.toThrow("Invalid budget");
    await expect(new CoachAdvisor(root, send).advise("google", evidence)).rejects.toThrow("Invalid budget");
    expect(send).not.toHaveBeenCalled();
  });

  it("allows only bounded, server-generated gameplay metrics", async () => {
    configure();
    const send = vi.fn<typeof fetch>();
    const advisor = new CoachAdvisor(root, send);
    for (const payload of ["bad data", "1".repeat(8200), JSON.stringify({ target: 300, results: [{ note: sentinel }] })]) {
      await expect(advisor.advise("google", payload)).rejects.toThrow("measurements");
    }
    expect(advisor.status().providers.google.calls).toBe(0);
    expect(send).not.toHaveBeenCalled();
  });

  it("uses fixed HTTPS endpoints and accounts for both providers, including thought tokens", async () => {
    configure();
    const send = vi.fn<typeof fetch>().mockResolvedValueOnce(openai()).mockResolvedValueOnce(Response.json({
      candidates: [{ finishReason: "STOP", content: { parts: [{ text: choice }] } }],
      usageMetadata: { promptTokenCount: 300, candidatesTokenCount: 9, thoughtsTokenCount: 6, totalTokenCount: 315 }
    }));
    const advisor = new CoachAdvisor(root, send);
    expect(await advisor.advise("openai", evidence)).toBe("landing");
    expect(await advisor.advise("google", evidence)).toBe("landing");
    const [[url1, req1], [url2, req2]] = send.mock.calls as [[string, RequestInit], [string, RequestInit]];
    expect(url1).toBe("https://api.openai.com/v1/responses");
    expect(url2).toBe("https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent");
    expect(req1.headers).toHaveProperty("authorization", "Bearer " + sentinel);
    expect(req2.headers).toHaveProperty("x-goog-api-key", sentinel);
    for (const req of [req1, req2]) {
      expect(req.redirect).toBe("error");
      expect(req.body).not.toContain(sentinel);
    }
    expect(JSON.stringify(advisor)).not.toContain(sentinel);
    const status = new CoachAdvisor(root, send).status();
    expect(status.providers.openai).toMatchObject({
      inputTokens: 500, outputTokens: 20, unconfirmed: 0, monthUsd: 0.000135, sessionCalls: 0
    });
    expect(status.providers.google).toMatchObject({
      inputTokens: 300, outputTokens: 15, unconfirmed: 0, monthUsd: 0.00015, sessionCalls: 0
    });
    expect(JSON.stringify(status)).not.toContain(sentinel);
  });

  it("reserves before dispatch across instances and retains uncertain charges on cancellation", async () => {
    configure({ OPENAI_MONTH_USD: "0.004352" });
    const send = vi.fn<typeof fetch>().mockImplementation((_url, req) => new Promise((_resolve, reject) => {
      req!.signal!.addEventListener("abort", () => reject(new Error(sentinel)));
    }));
    const a = new CoachAdvisor(root, send);
    const b = new CoachAdvisor(root, send);
    const pending = a.advise("openai", evidence);
    expect(a.status().busy).toBe(true);
    await expect(a.advise("google", evidence)).rejects.toThrow("busy");
    await expect(b.advise("openai", evidence)).rejects.toThrow("monthly");
    a.pause();
    await expect(pending).rejects.toThrow("cancelled");
    await expect(a.advise("google", evidence)).rejects.toThrow("paused");
    a.beginSession();
    expect(a.status().paused).toBe(true);
    a.resume();
    expect(a.status().paused).toBe(false);
    expect(b.status().providers.openai).toMatchObject({ monthUsd: 0.004352, unconfirmed: 1, ready: false });
    expect(b.status().providers.google.ready).toBe(true);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("respects session cash and call caps independently, then starts a new session", async () => {
    configure({ GOOGLE_SESSION_USD: "0.001", OPENAI_SESSION_CALLS: "1" });
    const send = vi.fn<typeof fetch>().mockImplementation(async () => openai());
    const advisor = new CoachAdvisor(root, send);
    await expect(advisor.advise("google", evidence)).rejects.toThrow("session budget");
    expect(await advisor.advise("openai", evidence)).toBe("landing");
    await expect(advisor.advise("openai", evidence)).rejects.toThrow("request limit");
    advisor.beginSession();
    expect(await advisor.advise("openai", evidence)).toBe("landing");
    expect(advisor.status().providers.openai).toMatchObject({ sessionCalls: 1, calls: 2 });
    expect(send).toHaveBeenCalledTimes(2);
  });

  it("disables a rejected credential until restart without propagating provider errors", async () => {
    configure();
    const send = vi.fn<typeof fetch>().mockResolvedValueOnce(new Response(sentinel, { status: 401 }));
    const advisor = new CoachAdvisor(root, send);
    await expect(advisor.advise("openai", evidence)).rejects.toThrow("HTTP 401");
    expect(advisor.status().providers.openai.ready).toBe(false);
    expect(advisor.status().providers.google.ready).toBe(true);
    expect(JSON.stringify(advisor.status())).not.toContain(sentinel);
    await expect(advisor.advise("openai", evidence)).rejects.toThrow("HTTP 401");
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("rejects bad responses, hides errors, makes no retries and fails closed on ledger damage", async () => {
    configure({ OPENAI_SESSION_CALLS: "6" });
    const send = vi.fn<typeof fetch>().mockResolvedValueOnce(new Response(sentinel, { status: 429 }))
      .mockResolvedValueOnce(openai(JSON.stringify({ suggestion: "landing", execute: sentinel })))
      .mockResolvedValueOnce(new Response("x".repeat(66_000)))
      .mockRejectedValueOnce(new Error(sentinel))
      .mockResolvedValueOnce(Response.json({ status: "incomplete" }));
    const advisor = new CoachAdvisor(root, send);
    await expect(advisor.advise("openai", evidence)).rejects.toThrow("HTTP 429");
    for (let i = 0; i < 4; i++) await expect(advisor.advise("openai", evidence)).rejects.toThrow(/^Review failed/);
    const status = advisor.status();
    expect(status.providers.openai).toMatchObject({ unconfirmed: 5, calls: 5, inputTokens: 0 });
    const file = path.join(root, "data", "coach-usage", status.month + "-openai.json");
    expect(readFileSync(file, "utf8")).not.toContain(sentinel);
    writeFileSync(file, "bad data");
    expect(advisor.status().providers.openai.ready).toBe(false);
    await expect(advisor.advise("openai", evidence)).rejects.toThrow("Unreadable");
    expect(send).toHaveBeenCalledTimes(5);
  });

  it("charges to the UTC dispatch month across a rollover", async () => {
    vi.useFakeTimers().setSystemTime(new Date("2026-12-31T23:59:59Z"));
    configure();
    const send = vi.fn<typeof fetch>().mockImplementation(async () => {
      vi.setSystemTime(new Date("2027-01-01T00:00:01Z"));
      return openai();
    });
    const advisor = new CoachAdvisor(root, send);
    await advisor.advise("openai", evidence);
    expect(advisor.status().providers.openai).toMatchObject({ calls: 0, sessionCalls: 1 });
    vi.setSystemTime(new Date("2026-12-31T23:59:59Z"));
    expect(advisor.status().providers.openai).toMatchObject({ calls: 1, unconfirmed: 0 });
  });
});
