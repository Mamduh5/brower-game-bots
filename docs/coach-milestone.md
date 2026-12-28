# Game coach milestone · 27–28 December 2026

**Chrome Dino reached 1,300 on the first attempt at the new objective.** The Windows coach also learned an unfamiliar control mapping in a controlled test window and reused it after restart. [Windows quick start and limitations](window-coach.md) covers the planned user-operated experiment. Roblox was neither opened nor tested.

## Dino results

The [1,300-point attempt log](evidence/coach-2026-12-27/learning/1300/attempt.json) records a normal-speed isolated Chrome for Testing 147.0.7727.15 game. The right-hand counter reads `01300` in the [first frame](evidence/coach-2026-12-27/learning/1300/threshold.png) and [confirmation](evidence/coach-2026-12-27/learning/1300/end.png) 31.01 ms later. The coach used 77 Space presses in 85.64 seconds and stopped at the goal. Five attempts, 115 seconds and 155 actions per attempt were available. No attempts remained in progress. One goal does not establish repeatability at 1,300.

The existing manager received “Reach 1,300 points.” The active book supplied 79 measured flights and the previously accepted short motion window. At the first crossing, including memory produced a 595 ms estimate versus 536 ms from the opening flight alone. The learner continued to measure movement and recorded 75 flights. There was no failure to diagnose at this target, no between-attempt correction and no new Dino tactic. The result preceded the UI and desktop changes. As designed, the local book kept the newest 100 observations and promoted the 1,300 checkpoint. Earlier measurements are also preserved in the [79-flight snapshot](evidence/coach-2026-12-27/thousand-final/summary.json).

| Session | All scores in run order | Interpretation |
| --- | --- | --- |
| [Development and window calibration](coach-validation.md) | 46 observed at game over, 300 prototype, 500 integrated, 300 GUI | Early capture and trajectory probes had no scored objective. The pause and stop checks had no confirmed scores. |
| [Initial 300 validation](evidence/coach-2026-12-27/initial/summary.json) | 300, 300, 300, 300, 300 | 5/5 |
| [Final 300 validation](evidence/coach-2026-12-27/final/summary.json) | 300, 300, 300, 300, 300 | 5/5 |
| [Development at 1,000](coach-validation.md) | 600, 600, 712, 705, 721, 734 | First two readings stalled at a flashing counter. The next four ended in collisions. |
| [First learned goal](evidence/coach-2026-12-27/learning/1000/attempt.json) | 1,000 | Confirmed |
| [First 1,000 validation](evidence/coach-2026-12-27/thousand/summary.json) | 201, 30, 532, 90, 56 | 0/5. No fresh observation after 30 confirmed. |
| [Recovery validation](evidence/coach-2026-12-27/thousand-recovery/summary.json) | 727, 654, unscored, 965, 900 | 0/5. Run 3 stopped before input. Last frame of run 5 looked like 936 but only 900 was corroborated. |
| [Final 1,000 validation](evidence/coach-2026-12-27/thousand-final/summary.json) | 967, 704, 1,000, 1,000, 1,000 | 3/5. All earlier campaigns were complete before raising the target. |
| [Final planned score](evidence/coach-2026-12-27/learning/1300/end.png) | 1,300 | First autonomous attempt. No further score campaign. |
| [Restart control](evidence/coach-2026-12-28/reload/attempt.json) | [100](evidence/coach-2026-12-28/reload/end.png) | Deliberately lower target on an isolated copy to verify continued play and retention of the stronger checkpoint. |

Earlier provider-free experiments changed timing hypotheses after failures. The [failure investigation](coach-1000.md) distinguishes those trials from developer repairs to score validation, low contrast handling, timing and reacquisition. Scores are capped by the requested target. The right-hand score must be credible on two frames, and stale frames cannot authorize new presses. Neither elapsed time nor the historical high score supplies points.

## Windows verification

The [test harness](../scripts/coach-window-smoke.mjs) starts clean instances of the built app on loopback ports. It drives the same dashboard in a headless browser and selects only its own visible [Windows test program](../scripts/fixtures/CoachWindow.cs). The native helper observes rendered pixels, sends ordinary inputs and reports held state. The program's key log, alternate movement mapping and geometry are unavailable to the policy. The harness uses those logs and a separate pixel measurement for verification. No profile, demonstration, button map, region or game-specific configuration is loaded into a new learner.

| Test | Observed result |
| --- | --- |
| New game | “Move the blue player to the green target” resulted in three D presses. The measured horizontal gap went from 20.625% to 5.625% of the window width. |
| App and game restart | “Use the arrow keys instead” survived restart. The [same objective](evidence/coach-2026-12-28/coach-2.png) used three Right presses. No WASD input was recorded. |
| Separate profile, same title, reversed controls | The new book started empty. “Learn the controls” discovered that D moved the blue square left and A moved it right. [Pausing](evidence/coach-2026-12-28/paused-coach.png) released the key. “Hold keys longer” changed 155 ms to 233 ms. Resume kept the same trial. [Observed movement and budget display](evidence/coach-2026-12-28/coach-3.png). |
| Retry and stop | [Dashboard F8](evidence/coach-2026-12-28/stopped-coach.png) interrupted the retry. The fixture recorded key up and confirmed physical release. Switching to Dino cleared the preview and selected a separate empty test book. |
| Another full restart | “Reach the green target” omitted the player color. The bot [inferred blue from opposite displacements](evidence/coach-2026-12-28/coach-4.png) and used three A presses to move right. Compare [before](evidence/coach-2026-12-28/before-4.png) with [after](evidence/coach-2026-12-28/after-4.png). |

The [four-run record](evidence/coach-2026-12-28/summary.json) includes physical cleanup, displacement and correction evidence. The dashboard rejected startup without permission and a cross-origin request. The [lower-level native safety suite](evidence/coach-2026-12-28/native-safety.json) separately verified global F8, mouse input, held combinations, focus loss, stale geometry, minimization, controller death, deadline and watchdog cleanup. All tests used owned fixtures. This establishes limited screen-space learning on a controlled environment. It cannot establish general 3D gameplay or compatibility with an untested application.

## Architecture and boundaries

* [Game selection](../apps/bot-gui/src/game-coach.ts) shares the coach interface, budget display and session bounds. Game learning and execution use separate adapters. The selected window is revalidated by handle, PID, process start, executable name and title. A fresh selection token protects commands and previews from stale tabs. Native input requires a foreground target with matching geometry and the desktop lease.
* The [window learner](../packages/agent-player/src/coach/window-study.ts) requires no Dino score, timing, Space-only vocabulary, browser session, jump model, template, fixed layout or restart mechanic. The developer supplied candidate controls, [English patterns](../packages/agent-player/src/coach/window-language.ts), [image features](../packages/agent-player/src/coach/scene.ts), evidence thresholds and bounded strategies. The program measures key responses relative to natural motion, repeats promising tests, changes its ranking after failed movements and uses observations to infer possible player identity. It can decline ambiguous goals.
* Developer fixes included compensating for different idle and action observation durations, rejecting ambiguous click instructions, disambiguating first-person pronouns from keys, and retaining input limits through pauses. Those are software changes. The reversed control mapping and observable control responses came from play.
* The [Dino manager](../apps/bot-gui/src/coach-manager.ts) is still the built-in default. Its Chrome adapter, 800×500 detector, HUD, jump model, instruction vocabulary, failure proposals, score gate, strategy checkpoint and optional AI review format remain specific to Dino. The Windows learner does not call the paid advisor. No credentials or provider settings were changed. No provider calls were made.
* The [restarted dashboard](evidence/coach-2026-12-28/dino-restart.png) read the original book after all window changes. A separate app copy played a normal-speed 100-point control game with 100 prior flights. The stronger checkpoint and flight list were identical before and after that game. The actual local Dino file also matched its post-1,300 SHA-256 digest.

## Checks on Windows

Use Node 22.13+ and pnpm 10. The run used Node 22.23.1. The Windows script successfully started from the machine's older Node default in a separate shell. The temporary launcher test server was stopped by process ID after the terminal did not deliver Ctrl+C. The PowerShell wrapper reported the forced exit. The desktop helper was idle. The automatic launch of a personal browser via Explorer was not exercised.

* `pnpm typecheck` and `pnpm test --maxWorkers=2 --minWorkers=1` passed. The latter ran 313 tests across 44 files. Tests include synthetic dynamic frames, explicit and paired controls, unsupported instructions, ambiguous clicks, navigation, inventory key associations, multiple steps, profile isolation, interrupted inputs and time or action bounds.
* `pnpm exec playwright test --workers=1` passed five existing dashboard and CLI tests with `NO_COLOR` unset for the test shell. The new native coach workflow has its own harness.
* `node scripts/coach-check.mjs` after build checks archived scores, digests, recorded policies and the window measurements. It verifies agreement of the records, including the two failed batches.
* `pnpm desktop:setup` builds the Windows helper. The native checks were run with `node scripts/desktop-smoke.mjs` and `node scripts/coach-window-smoke.mjs --allow-fixture-input` (since removed with the old movement-probe window coach). These last two commands send real input to visible, locally owned fixtures. Use an unlocked desktop and let the fixture keep focus until completion. They are unnecessary for normal use.
