# Optional AI reviews

The coach learns locally by default. Starting a game, observing frames, giving a correction, saving or reusing learning, and opening this panel send **zero AI requests**. No API key or Colab session is required. Existing desktop Teach Bot settings and spending are separate.

## Enable one provider

1. Copy [`.env.example`](../.env.example) to `.env.coach` in the repository root. Keep that local file private. Git ignores it.
2. Fill the chosen provider's `API_KEY` field, select a listed model, set its `ENABLED` field to `true`, review the limits, then restart the GUI. The server reads only this file for coach settings. It does not import desktop or shell credentials.
3. After an attempt, open **Optional AI review**. Check the provider, model, reservation and remaining budget. Choose **Request one paid review** and confirm. Each approval permits one request. Changing models or keys requires a restart.
4. **Pause AI** blocks further requests and interrupts an outstanding review. The provider can still bill an interrupted request. **Resume AI** permits the next explicit review. Neither control requires stopping local play.

The server sends the numeric score objective and up to 32 recent attempt summaries, capped at 8 KiB. These can include results, action counts, speed, dimensions, timing, and latency. A strict schema rejects arbitrary properties and text values. No screenshots, chat history, local paths or recordings are included. Check provider data handling before enabling this option.

An answer can select only `earlier`, `later`, `velocity`, `small`, `landing`, `latency`, `explore` or `abstain`. Treat it as an experimental recommendation. Only local observations can establish improvement. No tool calls, raw model text, input events or executable code are accepted from a provider. A missing key, rejected credential, timeout or malformed reply leaves local gameplay available. Check the error, correct the configuration if needed, and request another review only when ready. There is no automatic retry or fallback to another paid provider.

## Model choices

The job is a short classification over measurements. Small models that support structured output fit this task and allow repeated trials within a modest budget. Both providers also offer multimodal input for future investigations. Reading every frame remotely would introduce network latency and paid traffic into a time-sensitive control loop. Local visual tracking already produces the measurements for this experiment. There is no offline training workload here to justify Colab.

The defaults are [GPT-6 Luna](https://developers.openai.com/api/docs/models/gpt-6-luna) and [Gemini 3.5 Flash-Lite](https://aistudio.google.com/docs/models/gemini-3.5-flash-lite). The larger alternatives let the user compare review quality on difficult failure histories. Account access, latency and usefulness need live verification.

Standard short text pricing in USD per million tokens was checked on 2026-12-27 against [OpenAI pricing](https://developers.openai.com/api/docs/pricing) and [Google pricing](https://aistudio.google.com/docs/pricing). The last column gives the higher input rate used locally to allow for potential cache writes. Output uses the listed rate.

| Provider | Selectable ID | Input | Output | Estimated input rate |
| --- | --- | ---: | ---: | ---: |
| OpenAI | `gpt-6-luna` | 0.10 | 0.50 | 0.25 |
| OpenAI | `gpt-6.1-terra` | 1.00 | 5.00 | 2.50 |
| Google | `gemini-3.5-flash-lite` | 0.30 | 2.50 | 0.375 |
| Google | `gemini-3.6-flash` | 1.50 | 7.50 | 1.875 |

The [Gemini 3.6 Flash rates](https://aistudio.google.com/docs/pricing#gemini-3-6-flash) already use the higher prices scheduled for January 1, 2027. Rates are a versioned application assumption. Check prices before enabling payment. New model IDs need a reviewed price entry and compatible adapter.

The adapters use [OpenAI Responses](https://developers.openai.com/api/reference/resources/responses/methods/create) with `store: false` and [structured output](https://developers.openai.com/api/docs/guides/structured-outputs), and [Google generateContent](https://aistudio.google.com/api-reference/generate-content/generate-content) with a [JSON response schema](https://aistudio.google.com/api-reference/generate-content). Both use fixed HTTPS destinations, header authentication, redirect rejection, bounded responses and local output validation. See [coach-advisor-provider.ts](../apps/bot-gui/src/coach-advisor-provider.ts) to extend the transport.

## How limits work

- Each provider has independent `MONTH_USD`, `SESSION_USD` and `SESSION_CALLS` settings. The template gives OpenAI $24 and Google $20 a month. Both start at $0.10 and three reviews per session. USD amounts accept up to four integer digits and six decimal places. Call limits are 0–999. Zero blocks requests. `COACH_TIMEOUT_MS` accepts 1000–60000 and defaults to 15000 in the template.
- A gameplay session resets its local session allowance on a new start. Restarting the server also clears session totals. The dispatch month's usage persists under `data/coach-usage/` in this checkout across restarts, model changes and learning resets. The month changes at midnight UTC on the host clock.
- Before dispatch the server checks both budgets and reserves 16,384 input tokens and 512 output tokens, rounded up to whole microdollars. This allows headroom for the prompt and schema. A completed, validated reply replaces the reservation with estimated cost from returned usage, including reported thinking tokens. No free tier or cache discount is assumed. Calls with missing usage, failures, timeouts or cancellation keep the reservation and count as unconfirmed. Reported token counts exclude unconfirmed requests. The panel also shows request latency.
- A locked or malformed usage file prevents paid requests. If an interrupted write leaves a `.lock` directory, stop all GUI processes using this checkout and reconcile the corresponding monthly file and any `.tmp` file with provider records before removing the empty lock. Preserve the larger estimate when uncertain. Never delete monthly usage to repair learning data.

**Treat these estimates as local spending controls.** Compare them with provider billing and configure available provider-side quotas or alerts. Provider prices, taxes, routing, account settings, other applications, other checkouts and damaged or deleted usage records can cause differences. The application cannot guarantee a provider billing ceiling.

## Validation

`pnpm exec vitest run apps/bot-gui/test/coach-advisor.test.ts` uses an isolated mock transport and temporary settings. It checks configuration, privacy, request shape, response restrictions, cancellation, failure accounting, budget enforcement, cross-instance reservations, restart and month boundaries. Real model access, actual request latency, provider billing and the effect of live recommendations on gameplay remain unverified until a user supplies credentials and approves reviews.
