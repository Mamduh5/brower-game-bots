// Explicitly opt in on an unlocked Windows desktop. Do not type or switch
// windows while the fixture has focus. F8 stops native input. This script
// tests only its own visible fixture, with an isolated copy of the built GUI.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { access, cp, mkdir, mkdtemp, readFile, realpath, symlink, unlink, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import path from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { PNG } from "pngjs";

if (process.platform !== "win32" || process.argv.length !== 3 || process.argv[2] !== "--allow-fixture-input") {
  throw Error("Run on Windows with --allow-fixture-input to permit real input to the temporary test window.");
}
const root = fileURLToPath(new URL("..", import.meta.url));
const gui = path.join(root, "apps", "bot-gui");
await Promise.all([access(path.join(gui, "dist/server.js")), access(path.join(root, "packages/environment-windows/bin/DesktopBridge.exe"))])
  .catch(() => { throw Error("Build the GUI and run pnpm desktop:setup before the window smoke test."); });
await mkdir(path.join(root, "artifacts"), { recursive: true });
const work = await realpath(await mkdtemp(path.join(root, "artifacts", "desktop-coach-smoke-")));
const instance = path.join(work, "apps", "bot-gui");
const link = path.join(instance, "node_modules");
const executable = path.join(work, "CoachWindow.exe");
const title = "Movement test " + randomUUID().slice(0, 8);
const objective = "Move the blue player to the green target";
const correction = "Use the arrow keys instead";
const report = [];
console.log("Fixture artifacts", work);

async function until(read, description, timeout = 12_000) {
  const end = Date.now() + timeout;
  do {
    const value = await read();
    if (value) return value;
    await wait(100);
  } while (Date.now() < end);
  throw Error("Timed out waiting for " + description);
}

async function startServer() {
  const probe = createServer().listen(0, "127.0.0.1");
  await once(probe, "listening");
  const { port } = probe.address();
  await new Promise(resolve => probe.close(resolve));
  const base = "http://127.0.0.1:" + port;
  const child = spawn(process.execPath, [path.join(instance, "dist/server.js"), "--host=127.0.0.1", "--port=" + port],
    { cwd: work, windowsHide: true, stdio: ["ignore", "pipe", "ignore"] });
  let output = "";
  child.stdout.on("data", chunk => { output = (output + chunk).slice(-1000); });
  try {
    await until(() => {
      assert.equal(child.exitCode, null, "Isolated coach exited before listening");
      return output.includes("Browser Game Bots listening at " + base);
    }, "isolated coach");
    const id = await (await fetch(base + "/api/gui-instance")).json();
    assert.equal(id.repositoryId, createHash("sha256").update(work.toLowerCase()).digest("hex"));
    return { child, base };
  } catch (error) { child.kill(); throw error; }
}

// Independently measure the blue and green positions in visible screenshots.
function positions(png) {
  const { width, height, data } = PNG.sync.read(png);
  function center(matches) {
    let x = 0, y = 0, count = 0;
    for (let i = 0; i < data.length; i += 4) {
      if (!matches(data[i], data[i + 1], data[i + 2])) continue;
      x += (i / 4) % width + .5;
      y += Math.floor(i / 4 / width) + .5;
      count++;
    }
    assert(count > 20, "A test marker is not visible");
    return [x / count / width, y / count / height];
  }
  const player = center((r, g, b) => r < 80 && g > 90 && b > 200);
  const target = center((r, g, b) => r < 100 && g > 150 && b < 100);
  return { player, target, distance: Math.hypot(player[0] - target[0], player[1] - target[1]) };
}

async function testRun(browser, previous, discover = false, useDiscovery = false) {
  const run = useDiscovery ? 4 : discover ? 3 : previous ? 2 : 1;
  const goal = useDiscovery ? "Reach the green target" : discover ? "Learn the controls" : objective;
  const log = path.join(work, "keys-" + run + ".log");
  const keys = async () => (await readFile(log, "utf8")).trim().split(/\r?\n/);
  const { child, base } = await startServer();
  const url = base + "/api/coach/";
  const state = async () => (await fetch(url + "state", { signal: AbortSignal.timeout(3000) })).json();
  const post = data => fetch(url + "control", { method: "POST", headers: { "content-type": "application/json", origin: base },
    body: JSON.stringify(data), signal: AbortSignal.timeout(7000) });
  let page, fixture;
  try {
    assert.equal((await fetch(url + "windows", { headers: { origin: "https://example.invalid" } })).status, 403);
    page = await browser.newPage({ viewport: { width: 1300, height: 930 } });
    page.setDefaultTimeout(9000);
    await page.goto(base);
    const command = async (action, send) => {
      const [response] = await Promise.all([
        page.waitForResponse(r => r.url() === url + "control" && r.request().postDataJSON()?.action === action),
        send()
      ]);
      const result = await response.json();
      assert(response.ok(), result.error || action + " failed");
      return result;
    };
    const click = (selector, action) => command(action, () => page.locator(selector).click());
    // Reverse horizontal movement only in this fixture process. The coach
    // has no access to the variant, its key log or its position variables.
    fixture = spawn(executable, [title, log], { cwd: work, windowsHide: false, stdio: ["pipe", "ignore", "ignore"],
      env: { ...process.env, FIXTURE_REVERSE: discover || useDiscovery ? "1" : "0" } });
    fixture.stdin.on("error", () => {});
    await until(async () => {
      assert.equal(fixture.exitCode, null, "Fixture closed unexpectedly");
      return (await keys().catch(() => []))[0] === "ready";
    }, "visible fixture");
    await page.locator("#choose-game").click();
    const option = page.locator("#window option").filter({ hasText: title });
    await option.waitFor({ state: "attached" });
    assert.equal(await option.count(), 1);
    await page.locator("#window").selectOption(await option.getAttribute("value"));
    if (discover || useDiscovery) await page.locator("#profile").fill("Unfamiliar environment");
    const selected = await click("#select-window", "select");
    await page.locator("#game-picker").waitFor({ state: "hidden" });
    assert.equal(selected.game.kind, "window");
    assert.equal(selected.game.window.pid, fixture.pid);
    assert.equal(selected.game.window.title, title);
    if (discover) {
      assert.notEqual(selected.game.key, previous.game.key);
      assert.deepEqual(selected.results, []);
      assert.deepEqual(selected.knowledge, []);
      assert.equal(selected.metrics.savedProbes, 0);
    } else if (previous) {
      assert.equal(selected.game.key, previous.game.key);
      assert.notEqual(selected.game.selection, previous.game.selection);
      assert.equal(selected.objective, previous.objective);
      assert.deepEqual(selected.knowledge, previous.knowledge);
      assert.equal(selected.results[0].id, previous.results[0].id);
    } else {
      assert.equal(selected.results.length, 0);
    }
    const gameKey = selected.game.key;
    const selection = selected.game.selection;
    const rejected = await post({ action: "start", text: goal, gameKey, selection });
    assert.equal(rejected.status, 400, "Unpermitted start must be rejected");
    assert.deepEqual(await keys(), ["ready"]);

    // Before capture is read-only. Never arm the observer, or send helper
    // actions from the test. The actual coach must discover the motion.
    const { WindowsDesktopSession } = await import("../packages/environment-windows/dist/index.js");
    const observer = new WindowsDesktopSession();
    let before;
    try {
      await observer.bind(selected.game.window, 10000);
      await observer.focus();
      await wait(300);
      const observation = await observer.observe();
      before = positions(observation.png);
      assert(before.distance > .19 && before.distance < .22, "Unexpected fixture layout");
      await writeFile(path.join(work, "before-" + run + ".png"), observation.png);
    } finally { await observer.close(); }

    async function released() {
      const past = (await keys()).length;
      fixture.stdin.write("check\n");
      return until(async () => {
        const lines = await keys();
        assert(!lines.includes("held"), "An input was still held");
        return lines.slice(past).includes("released") && lines;
      }, "physical cleanup");
    }
    async function preview(label) {
      const capture = await fetch(url + "frame?gameKey=" + encodeURIComponent(gameKey) + "&selection=" + encodeURIComponent(selection));
      assert.equal(capture.status, 200, "Window run should have a preview");
      const png = Buffer.from(await capture.arrayBuffer());
      await writeFile(path.join(work, label + "-" + run + ".png"), png);
      return positions(png);
    }
    await page.locator("#objective").fill(goal);
    await page.locator("#permitted").check();
    const started = await click("#start", "start");
    assert.equal(started.game.key, gameKey);
    const checkpoints = {};
    if (discover) {
      // Wait for a completed, measured probe, not just the first key down.
      await until(async () => (await state()).metrics.savedProbes > 0, "first discovery measurement");
      const paused = await click("#pause", "pause");
      assert.equal(paused.phase, "paused");
      assert.equal((await state()).phase, "paused");
      assert(paused.metrics.actions >= 1);
      const pausedEvents = await released();
      const midway = await preview("paused");
      assert(Math.hypot(midway.player[0] - before.player[0], midway.player[1] - before.player[1]) > .035,
        "Expected the first discovery probe to move the player visibly");
      const instruction = "Hold keys longer";
      await page.locator("#instruction").fill(instruction);
      const taught = await click("#send", "instruct");
      assert.equal(taught.phase, "paused");
      assert(taught.knowledge.some(item => item.source === "user" && item.detail.includes(instruction)));
      const duration = s => Number(s.strategy.match(/(\d+) ms/)?.[1]);
      assert(duration(taught) > duration(paused));
      await page.locator('#phase[data-phase="paused"]').waitFor();
      await page.screenshot({ path: path.join(work, "paused-coach.png"), fullPage: true });
      assert.deepEqual(await keys(), pausedEvents, "Input continued while paused");
      const resumed = await click("#pause", "resume");
      assert(["starting", "playing"].includes(resumed.phase));
      assert.equal(resumed.attempt, paused.attempt);
      checkpoints.pause = { events: pausedEvents, position: midway, actions: paused.metrics.actions, instruction,
        priorMs: duration(paused), updatedMs: duration(taught) };
    }
    const finished = await until(async () => {
      const snapshot = await state();
      assert.equal(snapshot.game.window.pid, fixture.pid);
      if (["starting", "playing"].includes(snapshot.phase)) return false;
      assert.equal(snapshot.phase, "complete", snapshot.phase + " / " + snapshot.activity);
      return snapshot;
    }, "visible success", 30000);
    assert.equal(finished.objective, goal);
    assert.equal(finished.results.length, discover ? 1 : useDiscovery ? 3 : run);
    assert(finished.results[0].actions > 0);
    assert(finished.knowledge.some(item => item.source !== "user"), "Measured knowledge is missing");
    const after = await preview("after");
    const events = await released();
    if (discover) {
      assert(finished.knowledge.filter(item => item.status === "repeated motion").length >= 2);
      const stored = JSON.parse(await readFile(path.join(work, "data/coach/windows", gameKey + ".json"), "utf8"));
      assert(stored.effects.some(effect => effect.duration === checkpoints.pause.priorMs && effect.response));
      assert(stored.effects.some(effect => effect.duration === checkpoints.pause.updatedMs && effect.response));
      checkpoints.effects = stored.effects;
    } else {
      assert(after.distance < .075 && after.player[0] - before.player[0] > .12, "Expected player to approach green");
    }
    if (useDiscovery) {
      assert(selected.knowledge.some(k => k.source === "inference" && k.detail.includes("blue")));
      assert.deepEqual(events.filter(e => e.startsWith("down ")), ["down A", "down A", "down A"]);
      checkpoints.inferred = "Blue player and reversed horizontal controls from previous discovery";
    } else if (previous && !discover) {
      assert(events.includes("down Right"), "Correction did not produce a right arrow");
      assert(!events.some(event => /^down [WASD]$/.test(event)), "Correction did not replace WASD");
    }
    await page.locator('#phase[data-phase="complete"]').waitFor();
    await page.locator("#frame").waitFor({ state: "visible" });
    if (discover) {
      await page.locator("#cloud summary").click();
      await page.locator("#providers").waitFor({ state: "visible" });
      const providers = await page.locator("#providers").innerText();
      for (const label of ["OpenAI", "Google AI", "Month remaining", "Session remaining", "Session calls remaining"]) {
        assert(providers.toLowerCase().includes(label.toLowerCase()), "Missing budget information for " + label);
      }
      assert.equal(await page.locator("#providers button").count(), 0);
      assert(Object.values(finished.ai.providers).every(p => !p.ready && p.calls === 0));
      checkpoints.localOnly = true;
    }
    await page.screenshot({ path: path.join(work, "coach-" + run + ".png"), fullPage: true });
    let checkpoint = finished;
    if (discover) {
      assert.equal(await page.locator("#start").textContent(), "Retry");
      const retry = await click("#start", "start");
      assert.equal(retry.game.selection, selection);
      await until(async () => (await keys()).slice(events.length).some(event => event.startsWith("down ")),
        "movement during retry");
      // This is only the headless dashboard's F8 handler, never a global key.
      const stopped = await command("stop", () => page.keyboard.press("F8"));
      checkpoint = stopped;
      assert.equal(stopped.phase, "stopped");
      assert.equal(stopped.results[0].outcome, "stopped");
      assert.equal(stopped.results.length, 2);
      const retryEvents = (await released()).slice(events.length);
      assert(retryEvents.some(line => line.startsWith("up ")));
      checkpoints.retry = { events: retryEvents, stop: "Focused dashboard F8", phase: stopped.phase };
      await page.locator('#phase[data-phase="stopped"]').waitFor();
      await page.screenshot({ path: path.join(work, "stopped-coach.png"), fullPage: true });
      await page.locator("#choose-game").click();
      const dino = await click("#select-dino", "select");
      assert.equal(dino.game.kind, "dino");
      assert.deepEqual(dino.knowledge, []);
      assert.deepEqual(dino.results, []);
      await page.locator("#game-picker").waitFor({ state: "hidden" });
      assert(await page.locator("#frame").isHidden());
      checkpoints.switchedTo = dino.game.kind;
      console.log("Verified discovery, pause, correction, resume, budgets, retry, focused F8, release and game switch");
    }
    report.push({ run, objective: goal, actions: finished.results[0].actions, before, after, events,
      phase: finished.phase, progress: finished.progress, knowledge: finished.knowledge, restarted: !!previous && !discover, ...checkpoints });
    console.log("Verified", run, finished.phase, events.join(", "));
    if (!previous) {
      await page.locator("#instruction").fill(correction);
      const changed = await click("#send", "instruct");
      assert.notDeepEqual(changed.knowledge, finished.knowledge);
      return changed;
    }
    return checkpoint;
  } finally {
    await page?.close().catch(() => {});
    await post({ action: "stop" }).catch(() => {});
    if (fixture && fixture.exitCode === null) {
      fixture.stdin.end("close\n");
      await until(() => fixture.exitCode !== null, "fixture exit", 2000).catch(() => fixture.kill());
    }
    if (child.exitCode === null) child.kill();
  }
}

const compiler = path.join(process.env.WINDIR || "C:\\Windows", "Microsoft.NET/Framework64/v4.0.30319/csc.exe");
execFileSync(compiler, ["/nologo", "/target:winexe", "/platform:x64", "/r:System.Drawing.dll", "/r:System.Windows.Forms.dll",
  "/out:" + executable, path.join(root, "scripts/fixtures/CoachWindow.cs")], { windowsHide: true, stdio: "inherit" });
await mkdir(instance, { recursive: true });
for (const dir of ["dist", "public"]) await cp(path.join(gui, dir), path.join(instance, dir), { recursive: true });
// The isolated root has no user profile, evidence, configuration or credentials.
await symlink(path.join(gui, "node_modules"), link, "junction");
try {
  const browser = await chromium.launch({ headless: true });
  try {
    const corrected = await testRun(browser);
    const replayed = await testRun(browser, corrected);
    const discovered = await testRun(browser, replayed, true);
    await testRun(browser, discovered, false, true);
    await writeFile(path.join(work, "summary.json"), JSON.stringify({ objective, correction, report }, null, 2) + "\n");
  } finally { await browser.close(); }
} finally { await unlink(link); }
