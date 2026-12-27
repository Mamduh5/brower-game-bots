# Visual timing handoff — 2026-12-27

## Goal and status
Skydive manually reached 317 in normal-speed Chrome Dino after the user demonstrated the visual method. The user's separate run reached 406. Neither is an autonomous bot score. No new bot action policy was integrated or validated in gameplay; there is no evidence the bot can reach 300.

## Observation
Jump decisions used sampled obstacle position, approximate speed, width and size. Close pairs and dispatch latency caused many earlier misses; some wide clusters were hit on descent after early jumps. Space holds were about 0.2 seconds. These visual estimates are not synchronized hitboxes or labels.

## Recorder instrumentation
Optional captureInterval startMs/endMs brackets native CopyFromScreen and travels through transport, recorder and teaching manager. Legacy atMs and old demonstrations remain supported. The bounds do not establish render or input-delivery order.
Focused desktop-recording-manager tests passed 18/18; pnpm lint and pnpm desktop:setup passed.

## Offline probe
The diagnostic scripts compare grayscale, frame deltas and 12x9 pooled absolute change with heuristic key-down labels. The early-frame centroid cross-tests on dev4/dev5 hit 5/6 and 7/7 positives, but false-fired on 6/61 and 5/74 selected waits respectively.
With the same feature and classifier trained on dev4+5, the fresh example 6 produced 2 hits, 5 misses and 6 false actions among 58 selected waits. This is a failed offline test, not an autonomous game test.
Labels select one frame before the last atMs <= key time. Held states and near-key waits were excluded; UI, avatar or overlay cues can confound features. This is not full-stream evaluation or an object tracker.
Example 6 has 121 frames with intervals and 17 physical input events. An instruction overlay appeared near its start. The first key-down (189 ms) was excluded as a likely restart; seven later Space downs were heuristic positives. The user played to 189 after capture stopped; that was not a bot score.

## Continuation
Run node scripts/ev-local-grid-early.mjs with the local artifacts and built agent-player available. The script is diagnostic only. Raw examples remain in artifacts, including desktop-teach-9b1a9453-bc9b-4337-903c-90d2287c02dc; they are not bundled here.
Verify selected frames against intervals and render/input uncertainty. Collect clean independent examples, measure capture-to-action latency, then test a frozen temporal candidate on full streams and bounded autonomous runs. Report failures before integration.
>