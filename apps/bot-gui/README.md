# Game Bot GUI

The landing page is the [Chrome Dino game coach](../../docs/coach.md). Select **Runs & reports** for the existing dashboard (`/index.html`) or **Desktop automation** for `/desktop.html`. Closing the tab does not stop a coach session. Use **Stop**, F8 while the coach page has focus, or shut down the server.

The desktop page also provides **Local Learned · API required: No**, alongside Macro and optional AI Vision. Use **Teach a behavior** to capture, label the demonstration, then **Learn locally**. Existing Teach Bot screenshots can be imported without AI analysis or review. **Stop & teach a recovery** appends corrections to the same behavior; statistics and reset/forget controls are in the Local Learned panel. See [the local guide](../../docs/local-learned.md) for persistence, confidence, long-run limits and manual checks. No real desktop/game or E2E validation was performed for this addition.

This app is a local live runner plus completed-run replay and artifact viewer for Cat-and-Dog, Chess.com, and Minesweeper Online player runs.

Start it from the repository root:

```powershell
pnpm run gui
```

Open the printed local URL, usually `http://127.0.0.1:5178`.

Closing the browser tab leaves the GUI server running. Stop it with Ctrl+C in its
terminal. A repeated `pnpm gui` launch recognizes this checkout's running server
and exits successfully with an already-running message. An unrelated server, or
an older GUI without the identity endpoint, produces a handled port-conflict
message; it is never killed. `BOT_GUI_PORT` can select another port.

GUI shutdown stops its desktop controllers and waits for native helpers to exit,
with bounded cleanup for stuck helpers. Detached helpers also exit when their
controller dies or stops sending heartbeats. `pnpm desktop:setup` compiles to a
temporary directory before replacing the binaries, stopping only bridges whose
full executable path matches this checkout. It requests graceful shutdown first
and can terminate an older or stuck matching bridge. This interrupts any desktop
session still using that bridge; run setup between sessions. An open desktop
fixture must be closed before its executable can be replaced.

Use the Live Runner panel to choose game, browser mode, and the game-specific bounded settings, then click Start Run. Browser mode defaults to Headless. Select Visible to open a real Playwright-controlled browser window on the desktop while the bot plays.

The server starts the existing CLI command as a child process, equivalent to:

```powershell
pnpm run dev -- run-player-cat-and-dog --difficulty=impossible --max-attempts=5 --strategy-mode=explore --stop-on-win=false
```

Visible mode adds the `--visible` alias:

```powershell
pnpm run dev -- run-player-cat-and-dog --difficulty=impossible --max-attempts=5 --strategy-mode=explore --stop-on-win=false --visible
```

You can also use `--headless=false` directly from the CLI.

Chess.com computer mode can be started with:

```powershell
pnpm run dev -- run-player-chess-com --opponent=computer --max-moves=80 --visible
```

Chess.com runs are computer-only. The runner navigates to `https://www.chess.com/play/computer`, aborts if it detects online/live human matchmaking, reads Chess.com board piece classes into FEN, and uses `chess.js` to choose from real legal moves. The current policy scores legal moves for checkmate, check, captures, material, simple capture safety, opening development, center control, king safety, promotion, bounded shallow search, endgame progress, and anti-repetition. It records the selected move score/reason, search depth, node count, material balance, repetition count, draw reason, and top candidate moves. It does not use Stockfish.

Minesweeper Online Beginner mode can be started with:

```powershell
pnpm run dev -- run-player-minesweeper-online --difficulty=beginner --max-moves=200 --visible
```

Minesweeper runs open `https://minesweeperonline.com/`, select Beginner through the visible Game options UI, parse visible DOM cell classes, and use deterministic Minesweeper rules plus bounded-risk guesses. They do not read hidden mine data, import, export, or page internals that expose mines.

The live panel polls the local API for the current process status, run id, run phase, browser mode, latest action, screenshot artifact, and game telemetry. Cat-and-Dog shows HP, wind, wall state, shot plan, and shot history. Chess.com shows board FEN, side to move, bot color, last move, planned move, selected move reason, selected move score, search depth, node count, repetition warning, draw reason, top candidate moves, material balance, legal move count, and outcome. Minesweeper shows board size, mine counts, remaining mines, revealed/flagged/hidden counts, selected cell/action, risk estimate, deduction reason, board hash, and a compact parsed board. Stop Run terminates the CLI process tree on Windows via `taskkill /T /F`, which also closes the visible browser launched by that process tree.

The replay dashboard still automatically scans `artifacts/**/reports/02-player-attempt-summary.json`, `artifacts/**/reports/02-chess-com-player-summary.json`, and `artifacts/**/reports/02-minesweeper-online-player-summary.json`. You can also paste a specific summary path into the Summary path field, for example:

```text
artifacts/<runId>/reports/02-player-attempt-summary.json
```

Completed replay mode displays run metadata, attempt outcomes, final HP, damage, wind, wall state, planned shots, shot feedback, action history, artifact paths, and screenshot artifacts from the existing JSON reports.

## Local API

- `GET /api/runs`
- `GET /api/runs/:runId`
- `GET /api/runs/:runId/summary`
- `GET /api/runs/:runId/latest-screenshot`
- `POST /api/bot-runs/start`
- `POST /api/bot-runs/:runId/stop`
- `GET /api/bot-runs/:runId/live`

## Future Human-vs-Bot Seam

The TypeScript contract in `src/human-vs-bot-contract.ts` defines the minimal future interface for 2-player Cat-and-Dog work:

- match config with human side and bot side
- turn snapshots that identify whose turn it is
- helpers for deciding whether the bot or human should act
- shot choice and shot outcome telemetry events

This does not start a live match or change the Cat-and-Dog planner. It is only the seam needed for a later controller to keep human input untouched on the human turn, let the bot act only on its turn, and record both human and bot shot choices.
# Windows desktop mode

Choose **Desktop automation** on the dashboard or open `/desktop.html`. Run `pnpm desktop:setup` before native use and after native source changes. Select a target, record your actions, stop, review and save the generated configuration, then use the separate **Start Bot** controls. Both modes support countdowns and explicitly armed hotkeys (F6 recording, F7 bot; F9 stops recording). Playback supports once, N repetitions, or until stopped with safety limits and a separate loop delay. **F8** stops both modes. Manual editing, screenshot point picking, configurations/behaviors, evidence and browser runner/replay features remain available.

**Teach Bot** adds sparse visual demonstrations, explicit outcome labels, AI procedure extraction, completion review, persistent multiple examples, and intelligent screenshot-driven playback. Use **Run selection** to choose the macro or learned behavior. See the [Teach Bot operating guide](../../docs/teaching.md) for provider environment settings, evidence storage, correction workflow, costs and limitations. Missing AI configuration affects only analysis/intelligent playback; macros remain available.

See the [recording and replay guide](../../docs/recording.md) for controls, timing, editing, saved hotkeys and limitations. [Recording validation](../../docs/recording-validation.md) distinguishes code-level checks from the real usage tests left for you.

See the [desktop operating guide](../../docs/desktop.md) for setup, controls, safety behavior, native fixture tests, and the honest visual-policy/Roblox limitations.
