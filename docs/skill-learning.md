# Skill learning record

Measured on 28 December 2026 against `https://kosana-game-ying.ai.studio/` (ten stages), with `scripts/agent-live.mjs` in headless Chromium at 1536x720. That size reproduces the page the user's own Chrome showed. Model: `gemini-3.8-flash`. Costs are the local estimate, which uses rates above list price.

These runs do not use the Windows input path or the user's browser. The user verified that path earlier with the model-driven agent; skills have not yet been run through it.

## Who made what

| Written by the developer | Acquired by the bot |
| --- | --- |
| Screen recognition by picture matching | Which screens exist, and the pictures that identify them |
| Skill storage, scoring and the three modes | The buttons to press, the choice cards and how much to want each |
| A general request to the model to describe each screen | Which colours to steer towards and away from |
| A general request, after repeated defeats, to look for anything that strengthens the next attempt | Going to the base, buying upgrades, unlocking a weapon and buying helpers |

No screen, button, card, colour or strategy of this game is written in the code.

## Stage 1 (criterion: 3 of 5 with no API calls)

One Adaptive teaching run cleared stage 1 with 12 model calls ($0.17, 145 s). Five Independent runs followed, each in a new browser with a new game:

| Run | Result | Actions on its own | Seconds | API calls |
| --- | --- | --- | --- | --- |
| 1 | Cleared | 83 | 91 | 0 |
| 2 | Cleared | 123 | 121 | 0 |
| 3 | Lost, then stopped: the defeat screen had not been learned | 53 | 124 | 0 |
| 4 | Cleared | 91 | 99 | 0 |
| 5 | Cleared | 43 | 91 | 0 |

**4 of 5 cleared with zero requests.** Each result was checked on a screenshot of the final screen. The script refuses all network requests in Independent mode and counted none.

## All ten stages

| Run | Mode | Stages cleared | Defeats | API calls | Cost | Actions on its own |
| --- | --- | --- | --- | --- | --- | --- |
| A | Adaptive | 5, then the per-run spending limit stopped it on stage 6 | 58 | 31 | $0.46 | 1,102 |
| B (after a fix, game progress kept) | Adaptive | **10 of 10** | 10 | 21 | $0.34 | 1,394 |
| C1 | Independent, new game | 3 | 6 | 0 | $0 | 259 |
| C2 | Independent, new game | 3 | 6 | 0 | $0 | 325 |
| C3 | Independent, new game | 5 | 10 | 0 | $0 | 714 |

Calls by stage in run B: stage 4: 5, stage 6: 5, stage 8: 10, stage 10: 1. **Stages 1, 2, 3, 5, 7 and 9 needed none.** 20 of the 21 calls were for working out repeated defeats; one was for a button on the last victory screen that had moved.

Run A exposed two faults that run B fixed: the bot asked for help after every second defeat (30 calls, little gain), and a way of playing that had won could be dropped from memory. The winning one that had been dropped was restored before run B from the bot's own earlier save.

**Completing all ten stages with no API calls is not achieved.** Independent play stops after five defeats in a row, at stage 4 or 6. Two reasons:

- Buying upgrades at the base is something the model did; it is not a saved skill, so Independent mode cannot do it. In run B the game kept those upgrades, but the bot also cannot yet choose an earlier stage from the menu, so a full independent replay with upgrades was not tried.
- Steering is colour tracking. It wins easy stages most of the time, not every time, and loses hard ones.

## Restart

The learned skills were added to the user's saved game record (the previous file is kept at `artifacts/skills/user-record-before-import.json`). A new process then ran the real coach code against that record with no key file and with network requests refused: it loaded 5 skills and cleared stage 1 in Independent mode with 196 actions, 0 calls and 0 requests (94 s).

## Natural language

In an Adaptive run, the Thai message "from now on play by yourself with what you learned, no more AI" took one call, switched the run to Independent, and stage 1 was cleared with no further calls.

## Latency and spend

Recognising a screen takes about 5 ms (18 ms at most on the frames of run B). A model decision took about 8 to 10 s (median). Testing for this milestone cost an estimated $1.16 of the approved $2.00, all on Google.

## Limits

- One game. Nothing here shows the mechanism works on another.
- A layout that rearranges itself, such as a narrow phone-style page, is not recognised from skills learned on a wide one.
- Screens that animate constantly, 3D views and games without distinct menus are untested.
- A stage is counted from recognising its result screen. A screen the model mislabels would be counted wrongly.
- The model chooses what to call each screen and what identifies it, so two teaching runs can learn differently.

## Another window than the one it learned in

An Independent run in the user's own Chrome recognised nothing and stopped on the start menu after 20.9 s. The skills had loaded. Their page area was 47 pixels taller (at the matching scale, 243 against 225), and the old matcher kept positions as fractions of the height and required a screen's two pictures to move together within 5 pixels. One moved by 1 and the other by 13, although both matched (0.92 and 0.98). A second fault turned up while measuring: the quick search skipped positions and could miss an exact match, reporting 0.55 where the true score was 1.00.

Recognition now searches the whole screen, checks only that the pictures sit where a centred or edge-anchored page would put them, and tries other sizes when nothing matches. Cards and buttons are located by their pictures. The saved skills were not relearned or edited.

Checked with no model calls and no network requests to a provider:

- All 392 saved screenshots with a known screen kind, from the user's runs and the test runs, are classified correctly.
- The failed screenshot is recognised as the main menu, with the press on the start button.
- Independent stage 1 from the user's saved skills, on the live game in a headless browser, cleared at 1280x647, 1280x600, 1366x641, 1920x970, 80% zoom, 125% zoom and 150% zoom. Two of the seven lost once, retried from the learned defeat screen and then won.
- An automated test learns in one window and plays in windows of other shapes and zooms.

Not checked: a run with real mouse input in the user's window, and stages 2 to 10 at other sizes. A search across all sizes takes 2 to 4 s on this machine; it happens at the start or when a screen is unknown.
