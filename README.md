# Browser Game Bots

## Teach a game through the coach

On the configured Windows machine, open a game that permits automation. Double-click **[Start Game Coach.cmd](Start%20Game%20Coach.cmd)** and keep its console open. In [Game coach](http://127.0.0.1:5178/), choose **Change game**, select the game window and choose **Use this window**. Confirm permission, say what you want in your own words and select **Start bot**. Window games are learned with an AI vision model, which needs a Google or OpenAI key in `.env.coach`. Choose **Learn**, **Adaptive** (ask the model only when needed) or **Independent** (no model calls). For built-in Chrome Dino, enter a score objective directly.

Switch back to the coach to pause desktop input, and send any correction, explanation or question to carry on. Press **F8** for an emergency stop during desktop play. For Dino, use **Stop** or F8 on the coach page. Closing the page alone can leave a session running. [Windows instructions and limitations](docs/window-coach.md) cover keys, spending limits, saved learning, evidence and limitations.

For a fresh checkout use Node 22.13+ and pnpm 10, then `pnpm install --frozen-lockfile`. Dino also needs `pnpm exec playwright install chromium`. The Windows launcher builds the GUI and sets up a missing native helper. For command-line startup use `.\scripts\start-coach.ps1` or `pnpm gui` after `pnpm desktop:setup` on Windows.

Read the [milestone results and all Dino scores](docs/coach-milestone.md), [Dino guide](docs/coach.md) and [optional paid reviews](docs/coach-providers.md). The earlier browser dashboard is under **Runs & reports** at `/index.html`. The desktop tools remain at `/desktop.html`.

Games that need fast movement are steered by a local [real-time pilot](docs/real-time-pilot.md).

## Existing agents

Production-oriented modular monolith for browser and Windows desktop game automation with two specialized agents:

- `Tester Agent`: QA-oriented execution, evidence capture, issue finding, and report generation.
- `Player Agent`: gameplay-oriented decision-making that reuses the same runtime and environment foundation.

Windows desktop automation supports **Record Macro** for exact editable replay and **Teach Bot** for demonstration-guided visual behavior. **Start Bot** runs your selected macro or learned behavior. Teaching captures sparse screenshots plus input/outcome evidence, creates reusable procedure memory with a configured multimodal model, and adapts short actions using current screenshots. OpenAI Responses and compatible image-capable endpoints are supported; manual macros need no AI. F8 remains emergency stop. Start with the [Teach Bot guide](docs/teaching.md), [recording and replay guide](docs/recording.md), and [Windows desktop guide](docs/desktop.md). Real gameplay/generalization remains for manual validation.

```powershell
pnpm install
pnpm desktop:setup
pnpm gui
# Open http://127.0.0.1:5178/desktop.html
# In another terminal, try the harmless native target:
pnpm desktop:fixture
# Automated real-Windows validation (opens owned fixture windows):
pnpm test:desktop
```

**Local Learned** adds a separate, entirely local option for repetitive desktop tasks: demonstration-based visual state retrieval, current-target matching, bounded actions, runtime outcome statistics, learned recovery examples and persistent checkpoints. **No API key, model download or cloud fallback is required.** It is the default Start Bot selection; Macro and optional AI Vision remain separately selectable. Read the [Local Learned guide](docs/local-learned.md) for teaching, correction, 12-hour budgets, storage bounds and limitations. Actual gameplay and long-session reliability require your manual validation.

## Foundation Principles

- Single repository, `pnpm` workspace, TypeScript-first.
- Browser automation is isolated behind an environment adapter.
- Shared runtime is critical infrastructure and must remain game-agnostic.
- Reporting is evidence-driven and must not be intertwined with control flow.
- New games are added through plugins under `games/*`, not invasive edits across shared packages.

## Workspace Layout

- `apps/*`: entrypoints and operational tooling.
- `packages/*`: reusable runtime, contracts, adapters, and agent packages.
- `games/*`: game-specific integrations built on the shared SDKs.
- `docs/adr/*`: architectural decisions that define the repo's long-lived constraints.

## Current Scope

This repository currently implements the Phase 1 / Phase 2 foundation:

- workspace wiring
- stable contracts and schemas
- runtime skeleton and ports
- browser environment boundary
- agent package boundaries
- reporting skeleton
- filesystem artifact storage
- SQLite-first persistence adapter

Gameplay strategies, advanced tester heuristics, OCR/ML workers, and external issue publishers are intentionally deferred.

## Real-Game Smoke Paths

Primary real target plugin:

- package: `games/cat-and-dog-web`
- `gameId`: `cat-and-dog-web`
- tester profile: `profiles/cat-and-dog-web/tester.smoke.yaml`
- default target URL: `https://cat-and-dog-p6qd.onrender.com/` (override via `GAME_BOTS_CAT_AND_DOG_URL`)
- CLI command: `game-bots run-tester-cat-and-dog`

Example real target plugin:

- package: `games/play2048-web`
- `gameId`: `play2048-web`
- tester profile: `profiles/play2048-web/tester.smoke.yaml`
- default target URL: `https://play2048.co/` (override via `GAME_BOTS_PLAY2048_URL`)
- CLI command: `game-bots run-tester-2048`

The existing Wordle fixture path remains the default for `run-player` and `run-tester`.

## Guard

In addition to the architecture work, follow these non-negotiable refactor guards:

Refactor guard:
- inspect current structure first
- preserve existing working behavior unless a change is explicitly necessary
- do not rename/move files casually
- do not rewrite large working modules just to match style preferences
- do not introduce breaking changes to public contracts without a migration note
- if a module can be wrapped by an adapter, do that instead of rewriting internals
- prefer incremental extraction over big-bang refactor
- any core contract change must be accompanied by tests and a migration explanation
- if uncertain, keep stable code and add seams around it

Implementation strategy:
- identify what can remain
- identify what must move
- identify what must be wrapped
- identify what must be redesigned from scratch
- propose smallest high-quality path to the target architecture

## Run command

pnpm install
pnpm typecheck
pnpm build
pnpm test
pnpm test:e2e

pnpm run dev
pnpm run dev -- run-player
pnpm run dev -- run-tester
pnpm run dev -- run-tester-cat-and-dog

### More Command

pnpm run dev -- run-player-cat-and-dog
pnpm run dev -- run-player-cat-and-dog --max-attempts=15 --strategy-mode=explore
pnpm run dev -- run-player-cat-and-dog --max-attempts=5 --stop-on-win=false

pnpm run dev -- run-player-cat-and-dog --difficulty=impossible --max-attempts=5 --strategy-mode=explore --stop-on-win=false
pnpm run dev -- run-player-cat-and-dog --difficulty=impossible --max-attempts=5 --strategy-mode=explore --stop-on-win=false --visible
pnpm run dev -- run-player-chess-com --opponent=computer --max-moves=80 --visible
pnpm run dev -- run-player-minesweeper-online --difficulty=beginner --max-moves=200 --visible

## Bot GUI

Start the local live runner and completed-run replay dashboard:

```powershell
pnpm run gui
```

Open **Runs & reports** at `http://127.0.0.1:5178/index.html`. The Live Runner panel can start Cat-and-Dog, Chess.com, or Minesweeper Online with selectable game, browser mode, and bounded run settings. Browser mode defaults to Headless; select Visible to launch a real Playwright-controlled browser window while the bot plays.

Chess.com support is computer-only. The runner navigates to `https://www.chess.com/play/computer`, refuses online/live human matchmaking signals, records board FEN/moves/screenshots, and uses `chess.js` to choose from real legal moves. The current policy is a basic explainable evaluator: it scores legal moves for checkmate, check, captures, material, simple capture safety, opening development, center control, king safety, and promotion. It records the selected move score/reason plus top candidate moves; it does not use Stockfish.

Minesweeper Online support targets Beginner 9x9/10 mines. It opens `https://minesweeperonline.com/`, selects Beginner through the visible Game options UI, parses only visible DOM cell classes, applies deterministic reveal/flag rules, and records bounded-risk guesses when no deterministic move is available.

The dashboard scans `artifacts/**/reports/02-player-attempt-summary.json`, `artifacts/**/reports/02-chess-com-player-summary.json`, and `artifacts/**/reports/02-minesweeper-online-player-summary.json`. It can load a manually entered summary path such as:

```text
artifacts/<runId>/reports/02-player-attempt-summary.json
```

It displays run id, game/profile ids, requested and runtime difficulty, max attempts/moves, stop-on-win, strategy mode, attempt outcomes, final HP and damage, wind, wall state, selected/planned/prepared shot values, shot history, Minesweeper move/board timelines, planner/adaptation/deduction reasons, final notes, artifact paths, and screenshot paths. See `apps/bot-gui/README.md` for the replay scope and future human-vs-bot seam.
