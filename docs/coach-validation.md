# Chrome Dino gameplay record · 27 December 2026

**The 300-point milestone build reached 300 in five of five independent runs.** The requested minimum was three. Both batches used the same saved policy. This is evidence for one calibrated game on one machine. The [subsequent 1,000-point campaign](coach-1000.md) has a separate record.

## Final validation

Commit `33747fc`, Node 22.23.1, Windows, Intel UHD Graphics 620. The [summary](evidence/coach-2026-12-27/final/summary.json) includes strategy settings, prior observations, JS and evidence hashes, browser process counters and the complete run inventory. Each row links to its decision log and both confirming images.

| Run | First reading | Confirmed | Seconds | Presses | Frames/s | Stale | Observation to action p95, ms |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| [1](evidence/coach-2026-12-27/final/run-1/attempt.json) | [300](evidence/coach-2026-12-27/final/run-1/threshold.png) | [300](evidence/coach-2026-12-27/final/run-1/end.png) | 28.91 | 21 | 59.78 | 4 | 17.41 |
| [2](evidence/coach-2026-12-27/final/run-2/attempt.json) | [300](evidence/coach-2026-12-27/final/run-2/threshold.png) | [300](evidence/coach-2026-12-27/final/run-2/end.png) | 28.35 | 21 | 59.17 | 8 | 38.05 |
| [3](evidence/coach-2026-12-27/final/run-3/attempt.json) | [300](evidence/coach-2026-12-27/final/run-3/threshold.png) | [300](evidence/coach-2026-12-27/final/run-3/end.png) | 28.39 | 20 | 60.02 | 1 | 10.50 |
| [4](evidence/coach-2026-12-27/final/run-4/attempt.json) | [300](evidence/coach-2026-12-27/final/run-4/threshold.png) | [300](evidence/coach-2026-12-27/final/run-4/end.png) | 28.81 | 19 | 59.68 | 1 | 47.24 |
| [5](evidence/coach-2026-12-27/final/run-5/attempt.json) | [300](evidence/coach-2026-12-27/final/run-5/threshold.png) | [300](evidence/coach-2026-12-27/final/run-5/end.png) | 28.75 | 22 | 59.96 | 2 | 8.18 |

Per-run p95 ranges were 7.96–22.52 ms for frame delivery, 2.26–4.13 ms for decoding and perception, 0.07–0.10 ms for decisions and 2.21–28.09 ms for key-down dispatch. The gameplay metric starts at the browser's frame timestamp and ends at input acknowledgement. It cannot establish when the game consumed the key. Startup Space is recorded separately. Sixteen stale or out-of-order frames were skipped. No issued jump fell below its predicted minimum rise time after subtracting measured latency. This estimate cannot count an object the detector never saw.

Node CPU use was 35.08–57.03% of one logical core, sampled peak RSS 111.84–121.84 MiB. Sampled peak Chrome working sets were 441.83–450.51 MiB. They may double-count shared pages and omit processes launched after sampling began. The mean busiest GPU engine per run was 12.80–13.51% for the initial Chrome processes. The CPU time of Chrome's GPU process is a separate measure.

## Method

Started at `bbb5e02`. The previous handoff records human play and a failed classifier experiment. Neither contributes scores, examples or keyboard traces to these results.

The validator starts five fresh, isolated Chrome for Testing 147.0.7727.15 instances, each on the built-in offline game at `chrome://dino/`. Playwright runs the full browser headlessly. It sends ordinary Space down/up events and receives visible PNG frames. There is no game script evaluation, DOM inspection, emulator clock, obstacle seeding, collision change, speed adjustment or score injection. System and process counters are collected separately. The browser preview is sampled from the same frames as the controller.

Each attempt has a 90-second and 120-press ceiling. Each uses the same snapshot of 18 measured flights and the same accepted correction from a previous learning session. Live tracking starts empty on every run. The agent remeasures the opening flight and adapts to the scene. No state transfers between validation runs, no user or developer intervention, no demonstration playback and no AI calls. The harness stops at the first trusted score at or above 300, so scores are censored at the target. A goal requires two temporally plausible readings of the right-hand five-digit counter separated by at least 25 ms. Neither the left HI digits nor elapsed time can grant points.

Use `pnpm coach:validate` with Node 22.13+ to repeat using the current local memory, including an empty book on a new checkout. Stored validation snapshots are for auditing and are never imported automatically. The command writes a summary and all attempts under `data/coach/validation/<ID>`. After building, `node scripts/coach-check.mjs` checks the archived reports and PNG digests and rereads the screenshots with the full PNG decoder. It uses the same digit recognizer. View the images directly to review the digits independently. Archived build digests describe the JS executed on the test machine. Line endings can differ on another build.

## What was learned

The Space control, single-lane geometry, foreground and digit detectors and hypothesis that a leap can clear moving silhouettes are developer-supplied. The initial duration, height, apex, observed velocities, action lead and evidence about failures come from play. The controller has no preselected jump distance and cannot plan a crossing until it observes a flight or loads one from memory.

* The [first prototype](evidence/coach-2026-12-27/learning/prototype.png) reached 300 after measuring a 582 ms flight, then revising it during play. A separate integrated trial [reached 500](evidence/coach-2026-12-27/learning/500.png). Neither is counted in validation.
* From an empty book, the actual GUI accepted “Play this game and reach a score of 300.” Space produced a [visible ascent](evidence/coach-2026-12-27/learning/apex-1.png) of 89 px with a 294 ms apex and a 590 ms landing. The agent used this measurement at the [first crossing](evidence/coach-2026-12-27/learning/jump-2.png).
* After 70 points the UI test sent the example from the assignment, “The obstacles move faster the longer you survive. Keep that in mind.” This was a scripted coaching interaction outside validation. The [trace](evidence/coach-2026-12-27/learning/attempt.json) shows three jumps using 16, 21 and 20 recent positions, followed by 15 jumps using 8–12 positions. The motion fit shortened from 350 to 185 ms. The [live dashboard](evidence/coach-2026-12-27/learning/dashboard.png) and [end frame](evidence/coach-2026-12-27/learning/end.png) show the session. The correction changed estimates and behavior. A causal gain in win rate from this correction alone has not been established.
* Restarting the GUI process restored the 18 measured flights and the accepted velocity policy. A control check deliberately retired one attempt via pause and another via F8 after resume. Both recorded no verified score. In the first subsequent validation run, the first crossing used 595 ms from the combined model. The fresh flight alone would have given 509 ms. Each trace includes a same-observation estimate without memory, not a claim about how a separate run would have scored.

## Development failures and retries

Before the learner, two capture probes and one trajectory probe started the game and allowed the first obstacle to pass unchallenged. No obstacle-clearing result was claimed. The detector was also checked on the visible GAME OVER screen at 46.

Two later attempts targeting 1,000 stopped at the last trusted score of 600 when the HUD appeared unchanged for 5.5 seconds ([first](evidence/coach-2026-12-27/learning/uncertain-1aa7eff9-f550-46e9-81f5-f43390d1bc66.png), [second](evidence/coach-2026-12-27/learning/uncertain-6760603d-5b2c-44c1-a41b-186d82366e27.png)). Repeated displays of a flashing milestone could make the subsequent score look impossible. The corrected check bounds growth from the first confirmation of that score. It still requires two credible readings after a blank.

A separate, uninterrupted three-attempt experiment used the corrected counter and a 1,000-point objective. It started with an empty book and no coaching. The output demonstrates autonomous experimentation and unsuccessful hypotheses.

| Score | Prior flights | Policy used | Outcome |
| --- | ---: | --- | --- |
| [712](evidence/coach-2026-12-27/learning/collision-712.png) | 0 | Initial measurement and smoothed speed | [No active crossing at game over](evidence/coach-2026-12-27/learning/collision-712.json). Proposed earlier jumps, fresher frames and recent speed. |
| [705](evidence/coach-2026-12-27/learning/collision-705.png) | 40 | Short window, latency compensation, +20 ms | [13 ms lead at the last jump](evidence/coach-2026-12-27/learning/collision-705.json). The change underperformed. Proposed another 20 ms for wide objects. |
| [721](evidence/coach-2026-12-27/learning/collision-721.png) | 81 | Prior changes plus wide-object adjustment | [37 ms lead at the last jump](evidence/coach-2026-12-27/learning/collision-721.json). Higher score, still a collision. No strategy promoted. |

The three games missed the player silhouette in 35, 0 and 35 frames respectively. The timing changes alone did not resolve the transition near 700. A synthetic contrast test reproduced the tracking failure. A subsequent software change made the foreground threshold relative to the player band, independently of score verification. It also corrected the recovery path after two unverified Space inputs. These engineering fixes are separate from the learner's changes between attempts.

An additional [fresh attempt](evidence/coach-2026-12-27/learning/contrast.json) encountered 35 [low-contrast frames](evidence/coach-2026-12-27/learning/transition.png) and lost the player in one frame. It [collided at 734](evidence/coach-2026-12-27/learning/contrast-end.png) with 52 ms estimated lead. Different obstacle sequences prevent attributing that score difference to the detector alone. The coach later [reached 1,000 with the saved 300-point experience](coach-1000.md).

## Test and provider coverage

* `pnpm typecheck` passed. `pnpm test --maxWorkers=2 --minWorkers=1` passed 272 tests in 41 files, including measurement, persistence, rollback, recovery, safety, HUD, contrast and provider contracts. The first default-parallel run passed 269/271 before adding the contrast test. The desktop worker training and runtime-memory tests exceeded five seconds. Both passed at the original timeout with two workers.
* `pnpm exec playwright test --workers=1` passed all five existing browser tests. The first run passed two. The desktop fixture lacked the teaching endpoint and current draft handling. It was corrected with the existing assertions retained. Two CLI smoke checks rejected an environment warning on stderr. The successful run removed `NO_COLOR` for that shell so it did not conflict with Playwright's `FORCE_COLOR`.
* Separately, a live GUI exercise drove the natural-language start, correction, restart, pause/resume and focused F8 controls. The Windows launcher selected an installed Node 22 with Node 10 as the system default, built the GUI and exercised the existing-instance exit against a local identity fixture. The original Node selection was preserved. No new native input or physical desktop tests were required for the browser adapter.
* The [AI review tests](../apps/bot-gui/test/coach-advisor.test.ts) used local mock transports. No live model, paid request or Colab job was used. Credentials remain empty. Model availability, provider billing, latency, quality and learning benefit still need separate authorized live checks. See [provider settings and sources](coach-providers.md). No other game has been tested with this learner.

## First validation batch

[Complete summary and build digests](evidence/coach-2026-12-27/initial/summary.json) for commit `9f04a03`, before the recovery and contrast changes. All five reached the objective.

| Attempt | Score | Seconds | Observations/s | Capture to input acknowledgement p95, ms |
| --- | ---: | ---: | ---: | ---: |
| [1](evidence/coach-2026-12-27/initial/run-1/attempt.json) | [300](evidence/coach-2026-12-27/initial/run-1/end.png) | 29.28 | 59.65 | 29.65 |
| [2](evidence/coach-2026-12-27/initial/run-2/attempt.json) | [300](evidence/coach-2026-12-27/initial/run-2/end.png) | 29.11 | 59.68 | 17.93 |
| [3](evidence/coach-2026-12-27/initial/run-3/attempt.json) | [300](evidence/coach-2026-12-27/initial/run-3/end.png) | 28.75 | 58.09 | 38.45 |
| [4](evidence/coach-2026-12-27/initial/run-4/attempt.json) | [300](evidence/coach-2026-12-27/initial/run-4/end.png) | 28.58 | 59.32 | 9.90 |
| [5](evidence/coach-2026-12-27/initial/run-5/attempt.json) | [300](evidence/coach-2026-12-27/initial/run-5/end.png) | 28.53 | 59.38 | 34.43 |
