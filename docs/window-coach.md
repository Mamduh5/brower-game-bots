# Teaching a game in a Windows window

The window agent looks at screenshots with a vision model, decides what to do, controls the mouse and keyboard, checks what happened and saves what it learns. You talk to it in your own words, in any language the model understands.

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
4. Confirm permission, describe what you want and choose **Start bot**. Leave the mouse and keyboard alone while it plays.

Screenshots of the game page and your messages are sent to the chosen provider. In a browser window the agent limits itself to the page area, not the tabs or address bar.

## While it plays

- Switch to the coach page and write anything: a correction, an explanation or a question. Switching away pauses input. A new message resumes it.
- The model works out menus and controls by trying them and comparing screenshots. It asks you when it is stuck.
- For fast moments it sets up a small local controller (a "reflex") that follows coloured objects or taps a key, with no model calls. It is simple colour tracking, so it suits some games and not others.
- Press **F8** or choose **Stop** to stop. Control, Alt and function keys are never sent.
- A run stops at the minutes limit (10 by default) or the spending limit.

## What is remembered

Each game has one record in `data/coach/games/`, matched by your game name, or by the process and page title. It keeps notes, your messages, screens it has already worked out (replayed without a model call), the last useful reflex and recent results. **Forget** removes one item and **Reset** clears the selected game.

The older per-window books in `data/coach/windows/` are not read by this agent. Chrome Dino keeps its own learning and is unchanged.

## Diagnosing a failed run

Each run writes `artifacts/agent/<run>/` with the screenshots the model saw, its decisions, the input sent and the stop reason. Open it with the evidence link on the coach page, or open `report.html`. These screenshots can contain whatever was in the game window.

`scripts/agent-live.mjs` runs the same agent against a web game in a separate headless browser, without touching your mouse or keyboard:

```powershell
node scripts/agent-live.mjs --url "<game url>" --objective "<what you want>" --allow-paid
```

`--allow-paid` uses your keys. Add `--provider` and `--model` to compare models, and `--budget-usd` to cap this month's recorded spending across both providers. `--manual` instead waits for you to write each decision to a file, which tests the loop but not the model.

## Limits

The model takes about 4 to 16 seconds per decision, so games that need fast reactions depend on the reflex, and a round can be lost before it reacts. It reads small text well but can still be wrong, so check important answers. Real native input with this agent has not yet been verified on a live game. The [validation record](coach-milestone.md) describes the earlier movement-probe coach and Chrome Dino, not this agent.
