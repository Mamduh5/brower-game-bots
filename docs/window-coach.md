# Teaching a game in a Windows window

The window agent learns a game with a vision model and then plays what it has learned by itself. It looks at screenshots, controls the mouse and keyboard, checks what happened and saves what it can reuse. You talk to it in your own words, in any language the model understands.

## Set up an AI key

1. Copy [.env.example](../.env.example) to `.env.coach` if it does not exist.
2. Put your key in `COACH_GOOGLE_API_KEY` or `COACH_OPENAI_API_KEY` and set the matching `COACH_GOOGLE_ENABLED` or `COACH_OPENAI_ENABLED` to `true`.
3. The coach reads the file again at each start, so no restart is needed after editing it.

`.env.coach` is ignored by git. Keys are never shown in the coach page or in run evidence.

| Setting | Default | Meaning |
| --- | --- | --- |
| `COACH_AGENT_PROVIDER` | `auto` | `auto`, `google` or `openai`. Auto prefers Google when both are usable. |
| `COACH_AGENT_GOOGLE_MODEL` | `gemini-3.8-flash` | Also `gemini-3.6-flash`, `gemini-3.5-flash-lite` (cheaper). |
| `COACH_AGENT_OPENAI_MODEL` | `gpt-6.1-terra` | Also `gpt-6.2-sol`, `gpt-6-luna` (cheaper). |
| `COACH_AGENT_SESSION_USD` | `0.5` | Estimated spending limit for one run. |
| `COACH_AGENT_SESSION_CALLS` | `100` | Model calls allowed in one run. |
| `COACH_GOOGLE_MONTH_USD`, `COACH_OPENAI_MONTH_USD` | `20`, `24` | Monthly limit per provider, shared with the Dino advisor. |

Costs are estimates from token counts, using rates in [agent-model.ts](../apps/bot-gui/src/agent-model.ts) rounded up from published prices. The provider's bill is authoritative.

## Start a session

1. Open a game that allows automation, with no chat, payment prompt or private material in the window.
2. Double-click **[Start Game Coach.cmd](../Start%20Game%20Coach.cmd)** and keep its console open. The default address is [Game coach](http://127.0.0.1:5178/).
3. Choose **Change game**, pick the window and select **Use this window**.
4. Confirm permission, describe what you want, choose a **Mode** and choose **Start bot**. Leave the mouse and keyboard alone while it plays.

Screenshots of the game page and your messages are sent to the chosen provider. In a browser window the agent limits itself to the page area, not the tabs or address bar.

## Modes

| Mode | When the model is used | Use it to |
| --- | --- | --- |
| **Learn** | At every step. | Study a new game, or find out why it fails. |
| **Adaptive** (default) | For a new objective wording, a screen it does not know, a learned action that stops working, two defeats in a row, and your messages. | Play, filling gaps as they appear. |
| **Independent** | Never. No provider is even constructed. | Play what is already learned. Where no way of moving was learned it tries the usual controls and keeps them only if the character answers. It stops and says why when it cannot go on, and does not read your objective. |

**Stop after stages cleared** is optional. Without it the number is taken from your objective, which the model reads once; Independent mode can only use a number that was read before or typed here.

## What it learns

While the model plays, it also describes each screen: what kind it is (menu, live play, a choice, a cleared stage, a defeat), which parts always look the same, where the button to continue is, and how much it wants each choice. The bot cuts those pictures out of its own screenshots and keeps them as **skills**:

- A screen is recognised by finding its pictures again, not by position in a script or by timing.
- A menu or result skill presses its button. A choice skill finds the cards it has met, in any order, and takes the one it values most. A live-play skill runs the reflex the model set up, or leaves the controls alone.
- A skill is **unverified** until two uses had the intended effect (**validated**). After repeated failures it is **failed** and no longer run; the model is asked again in Learn and Adaptive.
- Ways of playing are scored by the stages they actually won and lost.

Skills carry over to a window of another size or shape and to another browser zoom or display scale. The bot searches for what it learned anywhere on the screen, and when it does not find it at the usual size it tries sizes from about 58% to 173%. That first search takes a few seconds. A window small enough to make the page rearrange itself (a phone-style layout) still looks like a new screen.

## While it plays

- Switch to the coach page and write anything: a correction, an explanation or a question. Switching away pauses input. A new message resumes it. Independent mode cannot read messages, apart from plain stop and pause words.
- The model works out menus and controls by trying them and comparing screenshots. It asks you when it is stuck.
- In games with free movement it sets up the [real-time pilot](real-time-pilot.md), a local loop that steers many times a second while the model is only consulted now and then.
- For simpler fast moments it sets up a small local controller (a "reflex") that follows coloured objects or taps a key, with no model calls. It is simple colour tracking, so it suits some games and not others.
- Press **F8** or choose **Stop** to stop. Control, Alt and function keys are never sent.
- A run stops at the minutes limit (30 by default) or the spending limit.
- The run panel shows AI calls, estimated cost, actions taken on its own, stages cleared, defeats and why the model was asked.

## What is remembered

Each game has one record in `data/coach/games/`, matched by your game name, or by the process and page title. It keeps notes, your messages, skills, learned choices, the last useful reflex and recent results, and survives restarting the coach. **Forget** removes one item and **Reset** clears the selected game.

The older per-window books in `data/coach/windows/` are not read by this agent. Chrome Dino keeps its own learning and is unchanged.

## Diagnosing a failed run

Each run writes `artifacts/agent/<run>/` with the screenshots the model saw, its decisions, the input sent and the stop reason. Open it with the evidence link on the coach page, or open `report.html`. These screenshots can contain whatever was in the game window.

`scripts/agent-live.mjs` runs the same agent against a web game in a separate headless browser, without touching your mouse or keyboard:

```powershell
node scripts/agent-live.mjs --url "<game url>" --objective "<what you want>" --allow-paid
```

`--allow-paid` uses your keys. Add `--provider` and `--model` to compare models, and `--budget-usd` to cap this month's recorded spending across both providers. `--mode independent` needs no key and refuses any network request from the script. `--wins` sets the stages to clear, `--viewport` the page size, `--zoom` the browser zoom, and runs that share one `--out` folder share what was learned. `--manual` instead waits for you to write each decision to a file, which tests the loop but not the model.

## Limits

The model takes about 4 to 23 seconds per decision, so games that need fast reactions depend on the pilot or the reflex, which have [their own limits](real-time-pilot.md#limits). It reads small text well but can still be wrong, so check important answers. Skills suit games whose screens can be told apart by fixed pictures; a game whose menus or cards are animated all the time, or that is played in 3D, has not been tried and may not work. Three web games have been tried. Results are in the [skill learning record](skill-learning.md). The [validation record](coach-milestone.md) describes the earlier movement-probe coach and Chrome Dino, not this agent.
