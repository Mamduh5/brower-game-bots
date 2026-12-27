# Teaching a game in a Windows window

## Start a short session

1. Open a game where you have permission and the game allows automation. Choose a quiet, reversible situation with no chat, purchase prompt, text field or sensitive overlay open.
2. Double-click **[Start Game Coach.cmd](../Start%20Game%20Coach.cmd)**. Keep the console open. If the browser does not open, use the loopback address printed in the console. The default is [Game coach](http://127.0.0.1:5178/).
3. Choose **Change game**. Pick the game by title and process. If it is missing, make it visible, restore it from the taskbar and select **Refresh**. For experiences sharing a title, give each a different **Game name**. Select **Use this window**.
4. Check the selected name and confirm permission. Enter **Learn the controls** and choose **Start bot**. Release your keys. The coach requests focus once. If Windows declines, foreground the selected game within five seconds. Keep its client area unobstructed.
5. Watch the game. Switching away pauses ordinary movement and releases input. Read **Recent decisions**, **Saved knowledge** and **Recent attempts** in the coach. Send one instruction at a time. **Resume** continues a paused trial. **Retry** starts a new session with the saved experience.
6. Press **F8** during Windows play to disarm the native helper or choose **Stop** in the coach. Stop before changing games. Closing the browser tab alone can leave the bounded server running.

No recording, region selection, demonstration, model credentials or control setup is needed to start. The launcher selects an installed Node 22.13+ when the default is older, builds the GUI and sets up a missing Windows helper. See [setup](../README.md) for a fresh checkout. To start without opening a browser use `.\scripts\start-coach.ps1`. The window helper requires an interactive Windows desktop. Do not elevate privileges or disable protections to get input working.

## What to say

| Where | Example | What the bot can check |
| --- | --- | --- |
| Objective | Learn the controls | Probe movement keys, compare with idle motion and look for repeated displacement. |
| Objective | Reach the green target | Use the inferred player or a taught color. Ask for guidance if the player is unknown. |
| Objective | Move the blue player to the green target | Choose movements by measured direction and whether the gap shrinks. Check proximity twice. |
| Objective | Hold W and Space together | Try a bounded two-key hold and inspect the visible response. |
| Objective | Look right | Test a pointer move within the selected window. Some games require a different camera control. |
| Objective | Open inventory then click the yellow button | Use a taught inventory key, then check for a stable, distinct colored object. A click request needs a direct instruction. |
| Coach the bot | Use the arrow keys instead | Restrict movement experiments to the arrow layout. “Use WASD” switches back. |
| Coach the bot | Hold keys longer / Take smaller steps | Increase or decrease the hold duration. |
| Coach the bot | W moves forward / Press E to interact / I opens inventory | Teach one control association at a time. |
| Coach the bot | The player is blue / The target is green | Correct a visual role. Forget that lesson before changing the color explicitly in an objective. |
| Coach the bot | Avoid Space / Allow Space | Exclude or restore a key. |
| Coach the bot | What did you learn? | Review recent results and learned effects. |

The interpreter supports a bounded set of English phrases. Separate up to four steps with “then”. New goals outside this vocabulary may only trigger movement discovery, followed by a request for help. Unknown, negative or conditional input instructions can be rejected. An interrupted click or discrete command requires review before retrying. A visible change after an action does not establish what a menu or interaction means. Check the result in the game yourself, especially before trying another click.

## Returning to a game

Select the same application, title and game name after restarting. The coach restores the objective, observations, controls and history. It requires a fresh window selection and permission each time. A changed title requires reselection. Games with identical process names, titles and aliases share one book. **Forget** removes a rule or the measurements for that key. **Reset** clears only the selected game's learning and history. Inspect **AI usage & budgets** for monthly and session balances. Desktop coaching runs locally. Paid advisor reviews remain optional and limited to the [Dino adapter](coach-providers.md).

Window learning is stored under `data/coach/windows/<game key>.json` on this machine. It includes the objective, instructions, the 240 most recent measured effects, 20 results and up to 32 action summaries with frame hashes per result. The latest cropped game preview stays in memory. The Windows bridge copies visible screen pixels, so an overlay can obscure or contaminate an observation. Keep private material away from the target. Screenshots from the dedicated test harness are saved separately. The app never imports the test data.

Default session limits are five attempts of up to 90 seconds and 120 actions each. The coach can continue after an action limit in the same foreground session. It stops at a time limit, sustained lack of progress, uncertain input or exhausted budget. No automatic restart of an external game is attempted. Pausing preserves the remaining time and action allowance. A game title change, focus loss, window movement or native rejection interrupts input. Stop and reselect after a target change.

## Planned user-operated Roblox experiment

Roblox has not been tested. Only proceed in an experience and context where automation is permitted. Select the actual game window via **Change game**, give that experience its own name, and start with “Learn the controls”. Review which keys caused repeatable motion before trying another objective. If the game blocks capture or input, stop. There is no integration with Roblox internals and no workaround for restrictions.

The bot can confuse ambient animation, moving scenery, the camera, UI and the player. Motion estimates are screen-relative. A centered avatar in a 3D world may appear stationary. Color cues need distinct visible objects. Mouse capture, locked cursors, camera rotation, overlapping colors, popups and changing lighting can invalidate these cues. There is no general reading of text, depth, pathfinding, inventory semantics, combat, farming, or arbitrary quest completion. The [validation record](coach-milestone.md) covers a small controlled Windows environment and Chrome Dino.
