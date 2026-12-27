const byId = id => document.getElementById(id);
const label = text => text.replace(/([a-z])([A-Z])/g, "$1 $2").replaceAll(/[-_]/g, " ").replace(/^./, c => c.toUpperCase());
const usd = amount => "$" + amount.toFixed(6);
const running = () => ["starting", "playing", "paused"].includes(state?.phase);
let state;
let online = false;
let draft = false;
let revision = 0;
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
  line.append(node("strong", result.score == null ? "Score unknown" : result.score + " pts"),
    node("span", label(result.outcome)), node("small", result.actions + " actions · " + result.seconds + " s"));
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
  line.append(node("strong", label(fact.source)), node("span", label(fact.status)), forget);
  item.append(line, node("p", fact.detail));
  return item;
}

function renderAdvisor(ai, hasResults) {
  byId("usage").textContent = ai.paused ? "Paused" : ai.busy ? "Review in progress" : ai.month + " · " +
    usd(Object.values(ai.providers).reduce((sum, p) => sum + p.monthUsd, 0)) + " estimated";
  byId("toggle-ai").textContent = ai.paused ? "Resume AI" : "Pause AI";
  update("providers", [ai, hasResults], () => Object.entries(ai.providers).map(([provider, p]) => {
    const name = provider === "openai" ? "OpenAI" : "Google AI";
    const card = node("section");
    const list = node("dl", null, "stats");
    list.append(...stats({
      "Month estimate / limit": usd(p.monthUsd) + " / " + usd(p.monthLimitUsd),
      "Session estimate / limit": usd(p.sessionUsd) + " / " + usd(p.sessionLimitUsd),
      "Session calls / limit": p.sessionCalls + " / " + p.sessionLimitCalls,
      "Month calls / unconfirmed": p.calls + " / " + p.unconfirmed,
      "Input / output tokens": p.inputTokens + " / " + p.outputTokens,
      "Last request": p.lastLatencyMs ? p.lastLatencyMs + " ms" : "—"
    }));
    const button = node("button", "Request one paid review");
    button.type = "button";
    button.dataset.eligible = String(p.ready && !ai.paused && !ai.busy && hasResults);
    button.addEventListener("click", () => {
      if (confirm("Send gameplay measurements to " + name + " for one paid review?\n\n" +
        "The app reserves " + usd(p.requestMaxUsd) + ". Provider billing can differ.")) {
        void control("advise", { provider });
      }
    });
    card.append(node("h3", name + (p.model ? " · " + p.model : "")), node("p", p.message), list,
      node("p", hasResults ? "Per review reservation " + usd(p.requestMaxUsd) : "Finish an attempt to request a review."), button);
    return card;
  }));
}

function controls() {
  const active = running();
  const busy = !online || [...pending].some(action => !["advise", "pauseAI", "resumeAI"].includes(action));
  byId("start").disabled = active || busy || pending.has("advise");
  byId("start").hidden = active;
  byId("objective").disabled = active || !online;
  byId("limits").hidden = active;
  byId("stop-hint").hidden = !active;
  byId("stop").hidden = !active && !pending.has("start");
  byId("pause").hidden = !active;
  byId("pause").disabled = busy || state?.phase === "starting";
  byId("pause").textContent = state?.phase === "paused" ? "Resume" : "Pause";
  byId("instruction").disabled = !online;
  byId("send").disabled = busy;
  byId("reset").disabled = active || busy || pending.has("advise");
  for (const button of byId("knowledge").querySelectorAll("button")) button.disabled = byId("reset").disabled;
  byId("toggle-ai").disabled = !online || pending.has("pauseAI") || pending.has("resumeAI");
  for (const button of byId("providers").querySelectorAll("button")) {
    button.disabled = button.dataset.eligible !== "true" || busy || pending.has("advise");
  }
}

function render(next) {
  const newAttempt = next.attempt !== state?.attempt || (!running() && ["starting", "playing"].includes(next.phase));
  if (newAttempt || (next.phase === "idle" && state?.phase !== "idle")) clearFrame();
  if (state?.phase !== next.phase) refreshFrame = true;
  state = next;
  online = true;
  notice("offline", "");
  if (!draft || running()) byId("objective").value = next.objective || "Play this game and reach 300 points.";
  const scores = [next.score, ...next.results.map(r => r.score)].filter(Number.isFinite);
  byId("phase").dataset.phase = next.phase;
  notice("phase", next.phase === "assistance" ? "Needs help" : label(next.phase));
  byId("score").textContent = next.score ?? "—";
  byId("target").textContent = next.target;
  byId("attempt").textContent = next.attempt ? next.attempt + " / " + next.limit : "—";
  byId("best").textContent = scores.length ? Math.max(...scores) : "—";
  notice("activity", next.activity || "Ready to play.");
  notice("strategy", next.strategy || "Start a run to investigate the game.");
  notice("message", next.message);
  byId("assist").hidden = next.phase !== "assistance";
  update("results", next.results, () => next.results.length ? next.results.map(resultRow) :
    [node("li", "Scores and outcomes appear here after each attempt.")]);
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
  pending.add(action);
  controls();
  notice("error", "");
  const version = ++revision;
  try {
    const data = await request({ action, ...details });
    if (action === "instruct" && byId("instruction").value.trim() === details.text) byId("instruction").value = "";
    if (action === "start" || action === "reset") draft = false;
    if (version === revision) {
      revision++;
      render(data);
    }
  } catch (error) {
    notice("error", label(action) + " request failed. " + error.message);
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
    const response = await fetch("/api/coach/frame", { cache: "no-store", signal: AbortSignal.timeout(2500) });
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
byId("limits").addEventListener("input", showLimits);
byId("objective").addEventListener("input", () => { draft = true; });
byId("setup").addEventListener("submit", event => {
  event.preventDefault();
  if (!byId("start").disabled) void control("start", { text: byId("objective").value.trim(), ...limits() });
});
byId("coach").addEventListener("submit", event => {
  event.preventDefault();
  if (byId("send").disabled) return;
  // A fresh attempt requested in plain language uses the same bounds as Start.
  const invalid = byId("limits").querySelector("input:invalid");
  if (invalid && !running()) {
    byId("limits").open = true;
    invalid.reportValidity();
    return;
  }
  void control("instruct", { text: byId("instruction").value.trim(), ...(invalid ? {} : limits()) });
});
for (const button of document.querySelectorAll(".examples button")) {
  button.addEventListener("click", () => {
    byId("instruction").value = button.textContent;
    byId("instruction").focus();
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
  if (confirm("Reset all saved learning and attempt history for Chrome Dino?")) void control("reset");
});
byId("toggle-ai").addEventListener("click", () => void control(state.ai.paused ? "resumeAI" : "pauseAI"));

showLimits();
void poll();
void preview();
