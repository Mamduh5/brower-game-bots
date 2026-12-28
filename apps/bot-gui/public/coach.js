const byId = id => document.getElementById(id);
const label = text => text.replace(/([a-z])([A-Z])/g, "$1 $2").replaceAll(/[-_]/g, " ").replace(/^./, c => c.toUpperCase());
const usd = amount => "$" + amount.toFixed(6);
const running = () => ["starting", "playing", "paused"].includes(state?.phase);
const money = amount => "$" + Number(amount).toFixed(amount < 1 ? 3 : 2);
const desktop = () => state?.game.kind === "window";
const modeHints = {
  learn: "The AI looks at every step while the bot records what it can do by itself. This costs the most.",
  adaptive: "The bot uses what it has learned and asks the AI only for unfamiliar screens or repeated failure.",
  independent: "No AI calls at all. The bot stops and says why when it cannot continue by itself."
};
const independent = () => byId("mode").value === "independent";
let shownMode = "";
const picker = byId("game-picker");
let state;
let online = false;
let draft = false;
let revision = 0;
let windows = [];
let listing = false;
let listVersion = 0;
const pending = new Set();

function node(tag, text, className) {
  const element = document.createElement(tag);
  if (text != null) element.textContent = text;
  if (className) element.className = className;
  return element;
}

function notice(id, text) {
  const el = byId(id);
  if (el.textContent !== text) el.textContent = text;
  el.hidden = !text;
}

// Preserve scroll position, keyboard focus and click targets on unchanged lists.
const previous = new Map();
function update(id, data, build) {
  const key = JSON.stringify(data);
  if (previous.get(id) === key) return;
  byId(id).replaceChildren(...build());
  previous.set(id, key);
}

function stats(entries) {
  return Object.entries(entries).map(([key, value]) => {
    const div = node("div");
    div.append(node("dt", label(key)), node("dd", value));
    return div;
  });
}

function resultRow(result) {
  const item = node("li");
  const line = node("div", null, "row");
  if (desktop()) line.append(node("strong", label(result.outcome)));
  else line.append(node("strong", result.score == null ? "Score unknown" : result.score + " pts"),
    node("span", label(result.outcome)));
  line.append(node("small", result.actions + " actions · " + result.seconds + " s"));
  item.append(line, node("p", result.reason));
  return item;
}

function knowledgeRow(fact) {
  const item = node("li");
  const line = node("div", null, "row");
  const forget = node("button", "Forget", "minor");
  forget.type = "button";
  forget.title = "Stop play before removing saved knowledge";
  forget.addEventListener("click", () => {
    if (confirm("Forget this item?\n\n" + fact.detail)) void control("forget", { id: fact.id });
  });
  line.append(node("strong", label(fact.source)), node("span", label(fact.status)));
  if (fact.id && fact.mutable !== false) line.append(forget);
  item.append(line, node("p", fact.detail));
  return item;
}

function renderBrain(brain) {
  const text = brain.problem || brain.name + " · " + brain.model + " · up to " + money(brain.sessionUsd) + " per run · " +
    money(brain.monthSpentUsd) + " of " + money(brain.monthUsd) + " used this month (estimate)";
  byId("brain").textContent = text;
  byId("brain").classList.toggle("alert", !!brain.problem);
}

function renderAdvisor(ai, hasResults) {
  byId("usage").textContent = ai.paused ? "Paused" : ai.busy ? "Review in progress" : ai.month + " · " +
    usd(Object.values(ai.providers).reduce((sum, p) => sum + p.monthUsd, 0)) + " estimated";
  byId("toggle-ai").textContent = ai.paused ? "Resume AI" : "Pause AI";
  update("providers", [ai, hasResults, desktop()], () => Object.entries(ai.providers).map(([provider, p]) => {
    const name = provider === "openai" ? "OpenAI" : "Google AI";
    const card = node("section");
    const list = node("dl", null, "stats");
    list.append(...stats({
      "Month estimate / limit": usd(p.monthUsd) + " / " + usd(p.monthLimitUsd),
      "Month remaining": usd(Math.max(0, p.monthLimitUsd - p.monthUsd)),
      "Session estimate / limit": usd(p.sessionUsd) + " / " + usd(p.sessionLimitUsd),
      "Session remaining": usd(Math.max(0, p.sessionLimitUsd - p.sessionUsd)),
      "Session calls / limit": p.sessionCalls + " / " + p.sessionLimitCalls,
      "Session calls remaining": Math.max(0, p.sessionLimitCalls - p.sessionCalls),
      "Month calls / unconfirmed": p.calls + " / " + p.unconfirmed,
      "Input / output tokens": p.inputTokens + " / " + p.outputTokens,
      "Last request": p.lastLatencyMs ? p.lastLatencyMs + " ms" : "—"
    }));
    card.append(node("h3", name + (p.model ? " · " + p.model : "")), node("p", p.message), list);
    if (desktop()) return card;
    const button = node("button", "Request one paid review");
    button.type = "button";
    button.dataset.eligible = String(p.ready && !ai.paused && !ai.busy && hasResults);
    button.addEventListener("click", () => {
      if (confirm("Send gameplay measurements to " + name + " for one paid review?\n\n" +
        "The app reserves " + usd(p.requestMaxUsd) + ". Provider billing can differ.")) {
        void control("advise", { provider });
      }
    });
    card.append(node("p", hasResults ? "Per review reservation " + usd(p.requestMaxUsd) : "Finish an attempt to request a review."), button);
    return card;
  }));
}

function controls() {
  const active = running();
  const busy = !online || [...pending].some(action => !["advise", "pauseAI", "resumeAI"].includes(action));
  const switchBlocked = active || busy || pending.has("advise") || !!state?.ai.busy;
  const missingPermission = desktop() && !byId("permitted").checked;
  const paused = state?.phase === "paused";
  document.querySelector(".title").classList.toggle("active", active);
  byId("choose-game").disabled = switchBlocked;
  byId("choose-game").hidden = active;
  byId("select-dino").disabled = switchBlocked;
  byId("select-window").disabled = switchBlocked || listing || byId("window").value === "";
  byId("refresh-windows").disabled = switchBlocked || listing;
  byId("window").disabled = switchBlocked || listing || !windows.length;
  byId("profile").disabled = switchBlocked || listing;
  byId("cancel-picker").disabled = pending.has("select");
  byId("start").disabled = switchBlocked || missingPermission || (desktop() && !independent() && !!state.brain.problem);
  byId("start").textContent = !draft && ["stopped", "assistance", "complete"].includes(state?.phase) ? "Retry" : "Start bot";
  byId("start").hidden = active;
  byId("objective").disabled = active || busy;
  byId("desktop-setup").hidden = !desktop() || (active && !paused);
  byId("goals").hidden = !desktop() || active;
  byId("permitted").disabled = busy;
  byId("limits").hidden = active || desktop();
  byId("window-limits").hidden = active || !desktop();
  byId("mode-hint").hidden = byId("window-limits").hidden;
  byId("mode-hint").textContent = modeHints[byId("mode").value];
  byId("brain").hidden = independent();
  byId("stop-hint").hidden = !active;
  byId("stop").hidden = !active && !pending.has("start");
  byId("pause").hidden = !active;
  byId("pause").disabled = busy || state?.phase === "starting" || (paused && missingPermission);
  byId("pause").textContent = paused ? "Resume" : "Pause";
  byId("instruction").disabled = !online || pending.has("select");
  for (const button of document.querySelectorAll(".examples button")) button.disabled = busy;
  byId("send").disabled = busy;
  byId("reset").disabled = active || busy || pending.has("advise");
  for (const button of byId("knowledge").querySelectorAll("button")) button.disabled = byId("reset").disabled;
  byId("toggle-ai").disabled = !online || pending.has("pauseAI") || pending.has("resumeAI");
  for (const button of byId("providers").querySelectorAll("button")) {
    button.disabled = button.dataset.eligible !== "true" || busy || pending.has("advise");
  }
}

function windowName(win) {
  return (win.title || "Untitled window") + " · " + win.processName + " (" + win.pid + ")";
}

function identity(game) {
  const win = game?.window;
  return JSON.stringify([game?.key, game?.selection, win?.handle, win?.pid, win?.processStartedAt]);
}

// Saved learning survives a restart. Permission to control a particular
// window expires on reselection, including in another open coach tab.
function targetFields() {
  return { gameKey: state.game.key, ...(desktop() ? { selection: state.game.selection } : {}) };
}

function changeGame(game) {
  const isWindow = game.kind === "window";
  // Never carry an unsent instruction, preview or consent to a different window.
  previous.clear();
  draft = false;
  byId("instruction").value = "";
  byId("permitted").checked = false;
  byId("conversation").replaceChildren();
  notice("error", "");
  byId("dino-examples").hidden = isWindow;
  byId("instruction").placeholder = isWindow ? "Tell the bot anything, or ask it a question" : "Try jumping later";
  byId("objective").placeholder = isWindow ? "What should the bot try to do?" : "Reach 300 points";
  byId("coach-hint").textContent = isWindow
    ? "Explain, correct or ask in your own words. What it learns is saved for this game."
    : "Give feedback during or between attempts. Gameplay and learning run locally.";
  byId("stop").title = isWindow ? "F8 stops the bot while playing" : "F8 while this page has focus";
  byId("stop-hint").textContent = isWindow
    ? "Switching away pauses input. Send a message here to carry on with it, or press Resume. Press F8 to stop."
    : "Pause ends this attempt. Resume uses the next one if available. F8 stops play while this page has focus.";
  for (const el of document.querySelectorAll(".dino-only")) el.hidden = isWindow;
  byId("scoreboard").classList.toggle("desktop", isWindow);
  byId("window-progress").hidden = !isWindow;
  byId("preview").classList.toggle("desktop", isWindow);
  byId("review-hint").hidden = isWindow;
  byId("local-hint").hidden = !isWindow;
}

function render(next) {
  const changed = identity(next.game) !== identity(state?.game);
  const newAttempt = next.attempt !== state?.attempt || (!running() && ["starting", "playing"].includes(next.phase));
  if (changed) changeGame(next.game);
  if (changed || newAttempt || (next.phase === "idle" && state?.phase !== "idle")) clearFrame();
  if (state?.phase !== next.phase) refreshFrame = true;
  state = next;
  online = true;
  notice("offline", "");
  byId("game-name").textContent = byId("game-name").title = next.game.name;
  byId("game-source").textContent = byId("game-source").title = desktop()
    ? windowName(next.game.window) : "Normal speed · Isolated browser";
  if (running() && picker.open) picker.close();
  // A message can change the mode, so follow the coach when it does.
  if (next.mode && (changed || next.mode !== shownMode)) byId("mode").value = shownMode = next.mode;
  if (!draft || running()) byId("objective").value = next.objective || (desktop() ? "" : "Play this game and reach 300 points.");
  byId("conversation").hidden = !next.conversation?.length;
  update("conversation", next.conversation ?? [], () => (next.conversation ?? []).map(line =>
    node("li", (line.from === "you" ? "You: " : "Bot: ") + line.text)));
  notice("reflex", next.reflex ? "Local reflex playing without AI calls: " + next.reflex : "");
  byId("evidence").hidden = !next.report;
  if (next.report) byId("evidence-link").href = "/api/coach/evidence/" + next.report + "/report.html";
  if (next.brain) renderBrain(next.brain);
  const scores = [next.score, ...next.results.map(r => r.score)].filter(Number.isFinite);
  byId("phase").dataset.phase = next.phase;
  notice("phase", next.phase === "assistance" ? "Needs help" : label(next.phase));
  byId("score").textContent = next.score ?? "—";
  byId("target").textContent = next.target;
  byId("attempt").textContent = !next.attempt ? "—" : desktop() ? String(next.attempt) : next.attempt + " / " + next.limit;
  byId("best").textContent = scores.length ? Math.max(...scores) : "—";
  byId("progress").textContent = next.progress || "Nothing yet";
  notice("activity", next.activity || "Ready to play.");
  notice("strategy", next.strategy || (desktop() ? "The bot's current plan appears here." : "Start a run to investigate the game."));
  notice("message", next.message);
  byId("assist").hidden = next.phase !== "assistance" || desktop();
  update("results", next.results, () => next.results.length ? next.results.map(resultRow) :
    [node("li", "Outcomes appear here after each attempt.")]);
  update("knowledge", next.knowledge, () => next.knowledge.length ? next.knowledge.map(knowledgeRow) :
    [node("li", "No saved observations or corrections yet.")]);
  update("decisions", next.decisions, () => next.decisions.length ? next.decisions.map(d => node("li", d)) :
    [node("li", "No decisions yet.")]);
  update("metrics", next.metrics, () => Object.keys(next.metrics).length ? stats(next.metrics) :
    stats({ Measurements: "Available after play begins" }));
  renderAdvisor(next.ai, next.results.length > 0);
  controls();
}

async function request(payload) {
  const options = { cache: "no-store", signal: AbortSignal.timeout(payload ? 45000 : 5000) };
  if (payload) Object.assign(options, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(payload)
  });
  const response = await fetch("/api/coach/" + (payload ? "control" : "state"), options);
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || "Request failed.");
  return data;
}

async function control(action, details = {}) {
  if (pending.has(action)) return;
  const target = ["select", "stop"].includes(action) ? {} : targetFields();
  if (desktop() && ["start", "resume"].includes(action)) {
    if (!byId("permitted").checked) return;
    target.permitted = true;
  }
  pending.add(action);
  controls();
  notice("error", "");
  notice("picker-error", "");
  const version = ++revision;
  try {
    const data = await request({ action, ...details, ...target });
    if (action === "instruct" && byId("instruction").value.trim() === details.text) byId("instruction").value = "";
    if (action === "select") {
      picker.close();
      byId("permitted").checked = false;
    }
    if (["start", "reset", "select"].includes(action)) draft = false;
    if (version === revision) {
      revision++;
      render(data);
    }
  } catch (error) {
    notice(picker.open ? "picker-error" : "error", label(action) + " request failed. " + error.message);
  } finally {
    pending.delete(action);
    controls();
  }
}

async function poll() {
  const version = revision;
  try {
    const next = await request();
    if (version === revision) render(next);
  } catch (error) {
    if (version === revision) {
      online = false;
      notice("offline", "Updates unavailable. " + error.message + " Retrying. The bot may still be running.");
      notice("phase", "Disconnected");
      byId("phase").dataset.phase = "";
      controls();
    }
  } finally {
    setTimeout(poll, online && running() && !document.hidden ? 350 : 1500);
  }
}

// Pull only the latest available screenshot. Never queue work behind a slow image.
let frameUrl;
let frameVersion = 0;
let refreshFrame = true;
function clearFrame() {
  frameVersion++;
  refreshFrame = true;
  if (frameUrl) URL.revokeObjectURL(frameUrl);
  frameUrl = undefined;
  byId("preview-note").textContent = "The game will appear here when you start.";
  byId("frame").hidden = true;
  byId("standby").hidden = false;
}

async function preview() {
  const version = frameVersion;
  const live = online && state.phase === "playing";
  try {
    if (!online || document.hidden || state.phase === "idle" || (!live && !refreshFrame)) return;
    refreshFrame = false;
    byId("preview-note").textContent = "Waiting for the latest screenshot…";
    const response = await fetch("/api/coach/frame?" + new URLSearchParams(targetFields()), {
      cache: "no-store", signal: AbortSignal.timeout(2500)
    });
    if (version !== frameVersion) return;
    if (response.status === 204) {
      byId("preview-note").textContent = "No screenshot available yet.";
      return;
    }
    if (!response.ok) throw new Error();
    const blob = await response.blob();
    if (version !== frameVersion) return;
    if (frameUrl) URL.revokeObjectURL(frameUrl);
    frameUrl = URL.createObjectURL(blob);
    byId("frame").src = frameUrl;
    byId("frame").hidden = false;
    byId("standby").hidden = true;
  } catch {
    if (version !== frameVersion) return;
    clearFrame();
    byId("preview-note").textContent = "Preview unavailable. Retrying…";
  } finally {
    setTimeout(preview, live && !document.hidden ? 120 : 650);
  }
}

// Optional, and asked for only while it is open, so it costs nothing otherwise.
async function inside() {
  const open = byId("inside").open;
  try {
    if (!open || !online || document.hidden || !desktop()) return;
    const response = await fetch("/api/coach/vision?" + new URLSearchParams(targetFields()), {
      cache: "no-store", signal: AbortSignal.timeout(2500)
    });
    if (!response.ok) return;
    const data = await response.json();
    byId("inside-picture").hidden = !data.picture;
    if (data.picture) byId("inside-picture").src = data.picture;
    const view = data.view;
    update("inside-facts", data.doing ? [data.doing, data.waitingForAi, data.reflex, view] : null, () => !data.doing
      ? stats({ Status: "Start a run to see what the bot sees." })
      : stats({
        Doing: data.doing,
        WaitingForAI: data.waitingForAi ? (data.live ? "yes, while it keeps playing" : "yes") : "no",
        ...(view ? {
          Intention: view.intent,
          MyCharacter: view.player.seen ? "found" : "not found",
          Sees: ["food", "threat", "obstacle"].map(role => `${view.things.filter(t => t.role === role).length} ${role}`).join(", "),
          Steering: view.move.x || view.move.y ? `${view.move.x > 0.38 ? "right " : view.move.x < -0.38 ? "left " : ""}${view.move.y > 0.38 ? "down" : view.move.y < -0.38 ? "up" : ""}` : "staying",
          InputSent: view.control === "keys" ? (view.keys.join(" + ") || "no key held") : view.pointer ? "pointer placed ahead" : "pointer not moved",
          CharacterAnswers: view.response === "confirmed" ? "yes" : view.response === "none" ? "no" : "not yet known",
          Speed: `${view.fps} looks a second, ${view.reactionMs} ms from picture to input`
        } : {}),
        ...(data.reflex ? { SimpleRule: data.reflex } : {})
      }));
  } catch { /* The next look will try again. */ }
  finally { setTimeout(inside, open && !document.hidden ? 700 : 1500); }
}

function showLimits() {
  byId("limits-summary").textContent = "Run limits · " + byId("attempts").value +
    (byId("attempts").value === "1" ? " attempt" : " attempts") + " · " +
    byId("seconds").value + " s and " + byId("actions").value + " actions each";
}
function limits() {
  return {
    attempts: byId("attempts").valueAsNumber, seconds: byId("seconds").valueAsNumber, actions: byId("actions").valueAsNumber
  };
}

async function refreshWindows() {
  const version = ++listVersion;
  listing = true;
  windows = [];
  const select = byId("window");
  select.replaceChildren(new Option("Choose a window", ""));
  byId("profile").value = "";
  notice("picker-error", "");
  notice("window-status", "Looking for open game windows…");
  controls();
  try {
    const response = await fetch("/api/coach/windows", { cache: "no-store", signal: AbortSignal.timeout(10000) });
    const data = await response.json();
    if (version !== listVersion) return;
    if (!response.ok) throw Error(data.error || "Window list unavailable.");
    windows = data.windows;
    windows.forEach((win, index) => select.append(new Option(windowName(win), String(index))));
    notice("window-status", windows.length ? "" : "No windows found. Open the game and refresh.");
  } catch (error) {
    if (version !== listVersion) return;
    notice("window-status", "");
    notice("picker-error", "Could not list windows. " + error.message);
  } finally {
    if (version === listVersion) { listing = false; controls(); }
  }
}

byId("choose-game").addEventListener("click", () => {
  picker.showModal();
  void refreshWindows();
});
byId("refresh-windows").addEventListener("click", refreshWindows);
byId("window").addEventListener("change", () => {
  byId("profile").value = "";
  controls();
});
byId("select-game").addEventListener("submit", event => {
  event.preventDefault();
  if (byId("select-window").disabled) return;
  const win = windows[Number(byId("window").value)];
  const profile = byId("profile").value.trim();
  if (win) void control("select", { window: win, ...(profile ? { profile } : {}) });
});
byId("select-dino").addEventListener("click", () => void control("select", { window: null }));
byId("cancel-picker").addEventListener("click", () => picker.close());
picker.addEventListener("cancel", event => { if (pending.has("select")) event.preventDefault(); });
picker.addEventListener("close", () => {
  listVersion++;
  listing = false;
  windows = [];
  byId("window").replaceChildren();
  byId("profile").value = "";
});
byId("permitted").addEventListener("change", controls);
byId("mode").addEventListener("change", controls);
byId("limits").addEventListener("input", showLimits);
byId("limits").addEventListener("invalid", () => { byId("limits").open = true; }, true);
byId("objective").addEventListener("input", () => { draft = true; controls(); });
byId("setup").addEventListener("submit", event => {
  event.preventDefault();
  if (byId("start").disabled) return;
  const wins = byId("wins").valueAsNumber;
  const bounds = desktop() ? { minutes: byId("minutes").valueAsNumber, mode: byId("mode").value, ...(Number.isInteger(wins) ? { wins } : {}) } : limits();
  void control("start", { text: byId("objective").value.trim(), ...bounds });
});
byId("coach").addEventListener("submit", event => {
  event.preventDefault();
  if (byId("send").disabled) return;
  // A fresh attempt requested in plain language uses the same bounds as Start.
  const invalid = byId("limits").querySelector("input:invalid");
  if (invalid && !running() && !desktop()) {
    byId("limits").open = true;
    invalid.reportValidity();
    return;
  }
  const permitted = desktop() && byId("permitted").checked ? { permitted: true } : {};
  const mode = desktop() && !running() ? { mode: byId("mode").value } : {};
  void control("instruct", { text: byId("instruction").value.trim(), ...(invalid || desktop() ? {} : limits()), ...permitted, ...mode });
});
for (const button of document.querySelectorAll(".examples button")) {
  button.addEventListener("click", () => {
    const field = byId(button.closest("#goals") ? "objective" : "instruction");
    field.value = button.textContent;
    field.dispatchEvent(new Event("input"));
    field.focus();
  });
}
byId("pause").addEventListener("click", () => void control(state.phase === "paused" ? "resume" : "pause"));
byId("stop").addEventListener("click", () => void control("stop"));
document.addEventListener("keydown", event => {
  if (event.key === "F8") {
    event.preventDefault();
    if (!event.repeat) void control("stop");
  }
});
byId("reset").addEventListener("click", () => {
  if (confirm("Reset all saved learning and attempt history for " + state.game.name + "?")) void control("reset");
});
byId("toggle-ai").addEventListener("click", () => void control(state.ai.paused ? "resumeAI" : "pauseAI"));

showLimits();
void poll();
void preview();
void inside();
