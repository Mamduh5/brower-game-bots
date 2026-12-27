# Teaching the Chrome Dino agent

Use Node 22.13 or later and pnpm 10. Install dependencies with `pnpm install --frozen-lockfile`, then install the pinned full browser with `pnpm exec playwright install chromium`. This uses Playwright's Chrome for Testing build. The dedicated headless shell alone is insufficient.

Run `pnpm gui` from the repository root. On a Windows machine with an older default Node, `.\scripts\start-coach.ps1` builds just the GUI and its dependencies using the installed NVM Node 22 when needed. Open the printed loopback URL. An older running server must be stopped or assigned a different port before it can serve the new UI.

## Using the coach

For a separate Windows game, see [learning from a selected window](window-coach.md). For the built-in Chrome Dino session, enter “Play this game and reach a score of 300” and choose **Start bot**. Watch the live preview and send corrections under **Coach the bot**. The browser runs at normal speed. The preview refreshes more slowly than the controller. Score confirmation lags by at least one credible observation and can hold during a milestone flash.

The local English interpreter maps familiar phrasing to a bounded vocabulary. Unknown requests outside that vocabulary can require rephrasing. It cannot reason over arbitrary instructions or teach itself a new action primitive.

| Example | Practical effect |
| --- | --- |
| Play this game / Reach 300 points | Start with the saved goal or replace the score target |
| Try again / Continue from what you learned yesterday | Reuse saved knowledge for the next bounded session |
| Watch the approaching cactus | Require more observations of approach |
| Jump later / Jump earlier | Shift the candidate lead in bounded steps |
| The obstacles get faster | Fit velocity to the most recent 185 ms instead of 350 ms |
| Pay attention to the smaller obstacles | Admit smaller silhouettes and reserve extra lead for low ones |
| Consider sizes and where you land | Change the clearance margin using the following gap |
| You're reacting too slowly | Compare measured latency tails, reject older frames and account for recent high input delays |
| Try a different strategy | Switch landing treatment and lead |
| Explain why you failed | Report visible evidence separately from the proposed cause |
| Remember what you learned | Flush current learning to disk |
| Pause / Resume / Stop playing | Retire the current attempt, continue within the budget or stop the session |

Pause closes the owned game and spends that attempt. Resume starts another if one remains. Pausing never slows or freezes a running game. F8 works with focus on the coach page. The existing native desktop emergency stop remains separate. Closing the tab leaves gameplay running. To stop without reopening the GUI, shut down the server with Ctrl+C.

Attempts are limited to 1–20, each with 10–300 seconds and 1–500 key presses including start. Releases are always allowed for cleanup. Defaults are 5 attempts of 90 seconds and 120 presses each. Play stops at the first confirmed goal, repeated observation failure, exhaustion or user stop. Waiting between attempts is also bounded. No paid calls occur during play unless you explicitly request [a single advisor review](coach-providers.md).

## Saved learning and evidence

The local versioned record lives at `data/coach/dino.json`. It holds the goal, up to 100 recent measured flights, 40 corrections, a tested checkpoint, a proposed challenger and 100 recent outcomes. The dashboard displays the 20 latest results. Only completed takeoff and landing observations supply flight parameters. A failed challenger cannot overwrite a successful checkpoint. A lower target can be achieved without replacing a stronger checkpoint. A strategy used on a successful crossing has supporting evidence, which does not establish that every correction caused the win.

Give a new correction to test a change. **Forget** removes an individual knowledge item. Editing an instruction that contributed to a saved strategy requires the modified strategy to earn validation again. **Reset** clears the active game knowledge and result list. Neither deletes historical evidence nor monthly accounting. The audit folders under `data/coach/evidence/<attempt ID>` contain sampled screenshots and decision records. They are ignored by Git, retained for inspection and never replayed. Delete unwanted audit folders locally when idle. Temporary observations, held input, in-flight motion tracks and the live preview are session-only.

## Architecture and migration

The [earlier timing study](../DINO_VISUAL_TIMING_HANDOFF_2026-12-27.md) failed on independent examples. It associated inputs with snapshots, and the previous visual policy required reviewed demonstrations. Both remain useful optional desktop workflows. No legacy data is converted. Macro, desktop control, local retrieval, existing AI Vision settings and game-specific CLI plugins are unchanged. The former default page moved to `/index.html`.

* `packages/environment-playwright/src/visual-session.ts` reuses the existing browser lifecycle. It owns an isolated page and an allowlisted keyboard control. It obtains rendered PNGs with timestamps and keeps at most one pending frame. Any unexpected navigation, popup or page loss invalidates input. The desktop controller is unnecessary for this browser-only skill. CPU and renderer counters are isolated from gameplay decisions.
* `games/chrome-dino` supplies a calibrated 800×500, 1× layout, the Space control, foreground segmentation and score/overlay recognition. The full-page offline document can report an expected navigation error. A visible start silhouette is required before play. The visual detector is specific to the supported layout. A changed font, browser build, theme or contrast can interrupt tracking.
* `packages/agent-player/src/coach` contains the interpreter and the reusable one-dimensional obstacle-crossing model. The developer supplies the concept of jumping over an approaching silhouette. There is no default jump timing. The initial Space press is a physical experiment. The learner measures lift relative to the observed grounded position, apex and landing, then estimates a response curve from nearby measured speeds. It fits approach velocity from timestamped motion, estimates the overlap of both silhouettes and chooses a feasible part of the measured flight. It releases after ascent and verifies landing. Different speed, width, height, latency, user corrections and prior flight samples all change decisions. These are visual approximations of collision risk.
* `apps/bot-gui/src/coach-attempt.ts` owns the safety limits, time checks, evidence and score gate. The manager accepts corrections during play. The memory store retains successful checkpoints, experimental proposals, observations and unsuccessful outcomes separately. Collision analysis proposes bounded changes based on ascent or descent and timing. Repeated failures prompt a different experiment. AI can select only a known correction. It gets no filesystem, browser, code execution or input handle.
* A second side-scroller could supply another detector, controls, completion gate and isolated game record while reusing trajectory estimation. Other genres need appropriate observation and action models and a corresponding bounded learner. Extending the target allowlist requires reviewing ownership and permitted inputs. The existing desktop runner already handles held, overlapping and mouse input for compatible workflows. Those actions are outside the Dino policy. No cross-game performance has been established.

## Repeating the 1,000-point challenge

Enter “Reach 1,000 points” to play with the current book. The coach measures each new approach. After a brief gap it keeps the old track only if a fresh sighting matches the expected motion. Recent delays can move a jump earlier by up to one sampling interval within the estimated clearance window. A sparse flight can confirm a landing without contributing an unreliable duration to memory.

For five independent games, run `pnpm coach:validate --target=1000`. Add `--no-counters` to skip the optional Windows working set and GPU sampler. Both modes keep the coach's own timings and start each game with the same snapshot of local learning. The validator leaves that book unchanged. A clean checkout starts without local experience. After building, `node scripts/coach-check.mjs` verifies the archived results including failed attempts.

See the [300-point validation](coach-validation.md), [1,000-point results](coach-1000.md) and [1,300-point milestone](coach-milestone.md).
