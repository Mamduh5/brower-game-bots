# Chrome Dino · 1,000 points · 27 December 2026

**The coach reached 1,000 during a learning session and in three of five independent games on the final build.** Two intervening batches each scored 0/5. All attempts used normal-speed Chrome Dino, visible pixels and ordinary Space inputs. No person played, coached between games or supplied demonstrations. No external AI was called.

The first success came from “Reach 1,000 points.” The [first reading](evidence/coach-2026-12-27/learning/1000/threshold.png) and [confirming frame](evidence/coach-2026-12-27/learning/1000/end.png) both show `01000` on the right. The [attempt log](evidence/coach-2026-12-27/learning/1000/attempt.json) records three readings spanning 31.46 ms, 62 Space presses and 69.44 seconds. Play stopped on confirmation.

## What carried forward

The coach started with 18 measured flights and the velocity correction from the [300-point session](evidence/coach-2026-12-27/learning/attempt.json). At 44 points it estimated a 595 ms flight using memory. Its estimate using only the opening flight was 573 ms. This shows how prior play influenced the calculation. It cannot establish whether memory caused the win.

The controller tracked approaching objects, revised its timing and measured 61 more flights during play. The strategy settings stayed unchanged. Each follow-up attempt started with the same 79 flights and settings in a fresh browser. The [validator](../scripts/coach-validate.mjs) allowed 90 seconds and 120 presses per attempt. It kept all five outcomes per batch and applied no proposed corrections between attempts. The repeatability criterion was three confirmed goals in five attempts.

## First two batches

Scores below are the last confirmed readings. Each linked summary includes the build hashes, per-attempt metrics and evidence digests.

| Run | [First batch · 0/5](evidence/coach-2026-12-27/thousand/summary.json) | [Recovery batch · 0/5](evidence/coach-2026-12-27/thousand-recovery/summary.json) |
| --- | --- | --- |
| 1 | [201 · collision](evidence/coach-2026-12-27/thousand/run-1/attempt.json) | [727 · collision](evidence/coach-2026-12-27/thousand-recovery/run-1/attempt.json) |
| 2 | [30 · no fresh frame](evidence/coach-2026-12-27/thousand/run-2/attempt.json) | [654 · collision](evidence/coach-2026-12-27/thousand-recovery/run-2/attempt.json) |
| 3 | [532 · collision](evidence/coach-2026-12-27/thousand/run-3/attempt.json) | [No score · unexpected game target](evidence/coach-2026-12-27/thousand-recovery/run-3/attempt.json) |
| 4 | [90 · collision](evidence/coach-2026-12-27/thousand/run-4/attempt.json) | [965 · collision](evidence/coach-2026-12-27/thousand-recovery/run-4/attempt.json) |
| 5 | [56 · collision](evidence/coach-2026-12-27/thousand/run-5/attempt.json) | [900 · game over unconfirmed](evidence/coach-2026-12-27/thousand-recovery/run-5/attempt.json) |

## What went wrong

In the first batch, run 1 took 201.10 ms from frame capture to acknowledgement of the last jump. That left about 39 ms of the predicted 240 ms lead against an estimated 59 ms needed to rise. The log suggested a descent collision, but acknowledgement time cannot establish when the game processed Space. In run 3 the speed estimate jumped from 720 to 1,202 px/s across consecutive launches. An inflated estimate could prompt an early jump. Run 2 ended with a [single reading of 31](evidence/coach-2026-12-27/thousand/run-2/end.png).

Between batches, developer changes in `9be3768` filtered motion estimates against recent successful crossings, released the controller on visible landing even with incomplete flight samples, and sampled alternate compositor frames. These code changes were separate from the coach's own adaptation during play.

In recovery run 1, the tracker lost the obstacle for one frame and waited for a new speed estimate. The next obstacle was only 28 ms away at landing. Run 2 had a 361 ms gap during descent. Run 3 stopped before any action or end frame. At 965, a 280 ms observation gap erased the short motion history. The controller was still estimating speed with only 14 pixels left. Run 5 also lost its speed estimate across a 222 ms gap. Its [last image](evidence/coach-2026-12-27/thousand-recovery/run-5/end.png) shows GAME OVER and 936, but the recognizer could not confirm that low-contrast reading. All three uncertain outcomes count as misses.

## Final batch

Developer changes in `bdef67f` let the controller retain a track across a short interruption when a new observation matches the expected displacement. Recent delays also shift the planned jump earlier by at most one sampling interval and 15% of the calculated clearance window. The controller still requires a visible player and obstacle for a crossing. It waits longer for an initially blank browser and retries uncertain game-over confirmation without pressing any keys.

The [final batch](evidence/coach-2026-12-27/thousand-final/summary.json) used `pnpm coach:validate --target=1000 --no-counters`. This omitted Windows GPU and working-set sampling to match normal coach sessions. The browser, normal game speed, 79 prior flights, strategy, limits and confirmation rules were unchanged across these five runs. Both the controller and instrumentation changed between batches, and each game has its own obstacles. The results cannot isolate the contribution of either change.

| Log | Confirmed score and final image | Seconds | Presses | Observation to input p95, ms |
| --- | --- | ---: | ---: | ---: |
| [1](evidence/coach-2026-12-27/thousand-final/run-1/attempt.json) | [967 · collision](evidence/coach-2026-12-27/thousand-final/run-1/end.png) | 67.63 | 59 | 8.41 |
| [2](evidence/coach-2026-12-27/thousand-final/run-2/attempt.json) | [704 · collision](evidence/coach-2026-12-27/thousand-final/run-2/end.png) | 53.31 | 43 | 24.10 |
| [3](evidence/coach-2026-12-27/thousand-final/run-3/attempt.json) | [1,000 · goal](evidence/coach-2026-12-27/thousand-final/run-3/end.png) | 68.77 | 61 | 10.91 |
| [4](evidence/coach-2026-12-27/thousand-final/run-4/attempt.json) | [1,000 · goal](evidence/coach-2026-12-27/thousand-final/run-4/end.png) | 68.77 | 58 | 16.78 |
| [5](evidence/coach-2026-12-27/thousand-final/run-5/attempt.json) | [1,000 · goal](evidence/coach-2026-12-27/thousand-final/run-5/end.png) | 68.85 | 64 | 18.70 |

The gaps between the last two accepted observations at the failed jumps were about 278 ms and 216 ms. The controller jumped on reacquisition, with only 65 and 32 ms of estimated lead against 85 and 54 ms needed to rise. The underlying cause of those gaps remains unresolved. Run 4 also cleared a jump flagged as late. These timing estimates approximate collision risk.

The three winning runs confirmed the right-hand score in frames 31.21, 30.70 and 30.79 ms apart. The score gate ends play at the target, so these games do not measure the highest achievable score. The local coach retained the 1,000-point checkpoint and 79 flights. Validation did not add to its book.

## Verification

On Node 22.23.1, `pnpm typecheck`, `pnpm test --maxWorkers=2 --minWorkers=1` (276 tests) and `pnpm exec playwright test --workers=1` (5 tests with `NO_COLOR` unset in the test shell) passed. The final batch's nine build digests matched the files on disk. After building, run `node scripts/coach-check.mjs` to verify archived scores, action policies and evidence digests. The checker uses the same HUD signatures with a separate PNG decoder. A successful audit means the records agree, including the unsuccessful batches.
