# Real-time pilot

For games where the character moves around freely, waiting for the model is too slow: in the failed runs each decision took 7 to 23 seconds and keys were held about 2% of the time. The pilot is a local loop that watches and steers many times a second. The model is consulted in the background and only teaches it.

## How it works

| Step | What happens | Where |
| --- | --- | --- |
| Grab | A reduced, uncompressed picture of the page area (640 wide). Nothing is written to disk. | `grab` in the Windows helper |
| See | Connected patches that differ from the background around them. Panels that stay put while the world slides are left out. | `pilot/vision.ts` |
| Follow | Patches are tracked between pictures, with their speed and the player's own movement. | `pilot/world.ts` |
| Judge | Each tracked thing is food, threat, obstacle, size-dependent or ignored: from what was taught, else from size and look. | `pilot/world.ts` |
| Steer | 16 directions and "stay" are scored by predicted gain and danger. Keys are held, or the pointer is placed. | `pilot/pilot.ts` |

Nothing in this code knows any particular game. What is known about one game is its **profile** (controls, where the player is, the look and meaning of things, caution, abilities, overlay panels, past attempts), saved in that game's record. A lesson the model marks as general is saved in `data/coach/lessons.json` and offered in other games.

- The model sets the profile up (from the menu, together with pressing start) and boxes examples on a screenshot. The bot cuts their colours from its own picture, so a late reply still teaches correctly.
- Movement orders in a reply that arrives during live play are dropped.
- When an attempt ends, the bot notes what was closest and treats that look with more care. This needs no model.
- Plain-language guidance reaches the model, which changes the profile ("the shining dots are decoration", "keep away from every enemy").
- Independent mode plays from the saved profile and skills with no API call.
- Upgrade choices offered during play are taken from learned skills without stopping.
- The loop stops and releases keys when the screen dims, a learned menu or result screen appears, the picture freezes, or input is disarmed (F8, focus loss, window change).

Items under **Learned** on the coach page show what the pilot knows; each can be forgotten.

## Measured results (28 December 2026)

All runs used `scripts/agent-live.mjs` in a headless browser at 1280x692, on an i7-8650U laptop without a discrete GPU. The user's own Chrome was not used. Total recorded API spend for development and teaching was $0.99 (Google `gemini-3.8-flash`).

| | Before | Now |
| --- | --- | --- |
| Time from picture to input (harness) | 7 to 23 s | about 30 ms typical, 56 to 69 ms slow |
| Pictures handled per second (harness) | under 0.2 | 22 to 26 |
| Pen Pa lives | 3 to 28 s in most failed runs | 42 s to over 90 s |

**Pen Pa, five Independent runs of 90 s with one saved profile, no API calls:** defeated at 47, 61 and 42 s, still alive after 90 s twice. The fish grew in one run (25 to 29 cm). The target of observable growth in three of five runs was **not met**. The small glowing dots turned out to be scenery (23 touched with no growth). Growth comes from small creatures such as shrimp, which are a few pixels across and which the pilot catches only now and then. Longest life in a teaching run was 2 min 55 s.

**Eclipse Sanctum, transfer:** the same code with no game-specific change. In a three-minute Independent run the lives were 21, 16, 47, 11, 26 and 18 s and upgrades were picked during play. Surviving more than 30 s was reached once in six, so that target is only **partly met**. Carried over: the whole loop. Learned afresh: controls, every enemy and pickup, the screens. No general lesson had been recorded to carry across.

**Regression:** Kosana stage 1 cleared in Independent mode from the existing saved skills with no API call. Dino is covered by the automated tests only and was not played. The native smoke test (F8, focus loss, move, resize, minimise, stale geometry, cleanup) passed against the repository's test window.

## Limits

- The real Windows capture was checked against the test window (47 ms typical, 68 ms slow at 640x480), not against a live game in Chrome. Expect fewer pictures per second there than in the harness.
- Perception needs things to stand out from a fairly smooth background. Busy, textured or 3D scenes are untested.
- The player must stay at a fixed place on screen (a camera that follows it).
- Things are told apart by colour and size only. Different creatures of one colour look alike to it, and it reads no text.
- Food much smaller than the player is often missed or confused with decoration.
- The bot does not read the score itself; whether something was really eaten is judged by the model when it is consulted.
- CPU, memory and GPU use were not measured separately.
