# Real-time pilot

For games where the character moves around freely, waiting for the model is too slow: in the failed runs each decision took 7 to 23 seconds and keys were held about 2% of the time. The pilot is a local loop that watches and steers many times a second. The model is consulted in the background and only teaches it.

## How it works

| Step | What happens | Where |
| --- | --- | --- |
| Grab | A reduced, uncompressed picture of the page area (640 wide), taken on a second thread while the previous one is judged. Nothing is written to disk. | `grab` in the Windows helper |
| See | Connected patches that differ from the background around them. Panels that stay put while the world slides are left out. | `pilot/vision.ts` |
| Follow | Patches are tracked between pictures, with their speed and the player's own movement. | `pilot/world.ts` |
| Judge | Each tracked thing is food, enemy, threat, obstacle, size-dependent or ignored: from what was taught, else from size and look, corrected by what play has shown. | `pilot/world.ts` |
| Steer | 16 directions and "stay" are scored by predicted gain and danger. Keys are held, or the pointer is placed. Where the pointer aims, it follows one creature at a time, leading it slightly. | `pilot/pilot.ts` |

Nothing in this code knows any particular game. What is known about one game is its **profile** (controls, where the player is, the look and meaning of things, caution, abilities, overlay panels, past attempts), saved in that game's record. A lesson the model marks as general is saved in `data/coach/lessons.json` and offered in other games.

- The model sets the profile up (from the menu, together with pressing start) and boxes examples on a screenshot. The bot cuts their colours from its own picture, so a late reply still teaches correctly.
- Movement orders in a reply that arrives during live play are dropped.
- Plain-language guidance reaches the model, which changes the profile ("the shining dots are decoration", "keep away from every enemy").
- Independent mode plays from the saved profile and skills with no API call.
- Upgrade choices offered during play are taken from learned skills without stopping.
- The loop stops and releases keys when the screen dims, a learned menu or result screen appears, the picture freezes, or input is disarmed (F8, focus loss, window change).

Items under **Learned** on the coach page show what the pilot knows; each can be forgotten.

## Learning from play, without the model

Added 29 December 2026 because competence shown while the AI was helping did not carry into Independent mode. What the model says is kept as a claim; what happens in play confirms, overrides or leaves it untested. All of this is saved in the profile and works with no API call.

| Observed | What is kept | What changes |
| --- | --- | --- |
| A kind gets somewhere against the scenery, or only ever jitters in place | `moved` / `still` counts | A threat is shot at only when that individual is seen to move; an enemy the model named is not shot at once its kind has proved to be fixed |
| The character sits on something, or it reappears after being "taken" | `-` in the kind's recent outcomes | That individual, and after repeated failures the kind, is no longer chased |
| 45 s spent going after a kind with nothing ever taken | `chased` | The kind is given up until one is taken in passing |
| Something stays at one place beside the character for much of the time it moves | (this attempt) | It is part of the character (name tag, bar), not a thing |
| The same unknown look is beside the character at two defeats | `suspects`, then a kind | Kept away from. One death alone proves nothing |
| An inferred danger is touched repeatedly without harm | `harmless` | No longer avoided |
| How long attempts last under each way of playing | `stances[].results` | Each is tried twice, then the longest-lasting is used, with every fourth attempt for the least tried |

The model's momentary tactics (seek or avoid small things, caution, greed, heading) are now one candidate stance among others; before, the last reply overwrote them permanently. Aiming, abilities, overlay panels and confirmed controls are no longer dropped by a later reply that omits them. "Enemy" (attack) and "threat" (only avoid) are separate roles.

At the end of a run the chat states what play newly showed, and the **Learned** list on the coach page shows it under "from playing".

## Knowing whether it works

- **Sent is not answered.** While a course is held, the pilot compares it with how the background and the things around actually moved (`pilot/motion.ts`). If nothing answers in two directions it presses afresh, clicks the game, tries the other usual controls, and then stops and says so. It does not report activity as movement.
- **No learned way of moving.** A game learned before the pilot existed may only know "leave the controls alone", which was never shown to work. Adaptive and Learn mode ask the model to set up steering. Independent mode tries the usual controls and keeps them only if the character visibly answers, at no API cost. It does not turn on mouse aiming; the model does that when it learns the game.
- **A simple colour rule** that turns out to match the floor is ignored and reported.
- **What the bot sees and does** (a closed panel on the coach page) shows the picture with what it takes each thing to be, its intention, the input sent, whether the character answers, whether it is waiting for the AI, and its speed.
- **Failures keep their evidence.** Standing still for 6 s, losing the character, no response, a death or an interruption each write an `incident` to the run journal with the last few seconds of decisions and marked pictures (at most 12 a run).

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

## Reliability check (29 December 2026)

No API calls. Real Windows input and capture, in a dedicated Chrome window with a throwaway profile (1902x974 at 125% scaling), starting from saved records:

| | Reported from real play | Now, native path |
| --- | --- | --- |
| Time from picture to input | 108 to 119 ms typical | 41 to 55 ms typical, up to 142 ms slow |
| Pictures handled per second | 6 to 8 | 14 to 20 |
| Character answers input | not checked | yes in Pen Pa and Eclipse |

- Pen Pa (90 s): two lives, of 32 s and over 54 s. Steering was continuous. The fish did not visibly grow, because without taught looks it does not know which things are prey.
- Eclipse (90 s): lives of 13, 21, 23 and over 25 s; upgrades were picked during play. It moves and keeps away from enemies but does not aim. Survival is no better than before.
- Kosana (harness, Independent): two stages cleared with the old colour rules. On the later stages of the reported run, where one rule matched the floor (5 of 31 saved pictures), that rule is now ignored. These rules are still crude and much of the movement can look aimless.

## Learning from play, measured (29 December 2026)

No API calls. Each run started from a copy of the records saved by real Adaptive play. "Old" is the previous commit. Headless browser at 1280x646; the games are shared online worlds whose difficulty drifts, so old and new were alternated.

| | Old | New |
| --- | --- | --- |
| Leaving a menu to steering | 5 to 11 s (a search over window sizes) | 1.1 to 1.8 s |
| Eclipse, survival per life, two 8-minute sessions each, alternated | mean 27 s over 30 lives (old given the button fix) | mean 28 s over 31 lives: no difference |
| Pen Pa, survival per finished life (old 3 and new 5 sessions of 5 minutes) | median 16 s, mean 22 s, 33 lives | median 24 s, mean 27 s, 41 lives |
| Pen Pa, growth per finished life | 2.3 cm | 2.8 cm |

- Old Eclipse code stopped twice within four minutes on a result screen whose button had moved. The new code did not stop.
- Both old and new grew in every Pen Pa session here, though an earlier baseline session grew in none. The growth difference is small and the samples are noisy.
- One native Windows session of Eclipse (3 minutes): lives of 34, 80 and 46 s with 4, 18 and 16 monsters killed. The server had just restarted (wave 3 against about 200 before), so this is not comparable with earlier runs.
- Kosana, Independent: 3 stages cleared, 2 lost, in 4 minutes.
- Intermediate versions did worse on Eclipse (median 18 to 20 s) by treating moving enemies as food once one pickup was marked size-dependent. Size rules are now not inferred in games where the pointer aims.

## Limits

- Judging whether something moves is noisy in busy scenes, and things are told apart by colour, so fixtures such as portals are still sometimes recorded as moving.
- "Taken" counts things that vanished on contact. A bubble that pops looks the same as food.
- How long lives last is a weak signal: a few attempts cannot separate two ways of playing with confidence.

- Perception needs things to stand out from a fairly smooth background. Busy, textured or 3D scenes are untested.
- The player must stay at a fixed place on screen (a camera that follows it).
- Things are told apart by colour and size only. Different creatures of one colour look alike to it, and it reads no text.
- Food much smaller than the player is often missed or confused with decoration.
- The bot does not read the score itself. Its "taken" count is of things that vanished on contact, which is not proof that the game counted them.
- The response check needs a background or a few things to measure against. On a bare screen it stays at "not yet known".
- CPU, memory and GPU use were not measured separately.
