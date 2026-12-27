import { PlaywrightBrowserSession } from "./browser-session.js";

export interface VisualFrame {
  png: Buffer;
  captured: number;
  received: number;
}

export interface VisualTarget {
  url: "chrome://dino/";
  width: number;
  height: number;
  controls: readonly string[];
}

/** Fresh, owned page only. The policy gets pixels, never a Page or CDP handle. */
export class VisualSession {
  private browser = new PlaywrightBrowserSession();
  private current?: VisualFrame;
  private wake?: () => void;
  private held = new Set<string>();
  private invalid = false;
  private started = false;
  dropped = 0;
  version = "";

  constructor(private readonly target: VisualTarget) {
    if (target.url !== "chrome://dino/" || target.controls.some(key => key !== "Space")) {
      throw Error("Unknown game target or control");
    }
  }

  async start(signal: AbortSignal) {
    signal.throwIfAborted();
    await this.browser.start({
      launchOptions: { channel: "chromium", headless: true, timeout: 12000 },
      viewport: { width: this.target.width, height: this.target.height }
    });
    signal.throwIfAborted();
    const page = this.browser.getPage();
    this.version = page.context().browser()!.version();
    await page.context().route(/^https?:/, route => route.abort());
    try {
      await page.goto(this.target.url, { timeout: 5000 });
    } catch (error) {
      // The browser serves its built-in offline document as a navigation failure.
      if (!(error instanceof Error && error.message.includes("ERR_INTERNET_DISCONNECTED"))) throw error;
    }
    await page.waitForTimeout(350);
    // The offline document can commit after goto reports its network error.
    // Wait only on the initial blank page, without arming any input.
    for (let i = 0; i < 20 && page.url() === "about:blank"; i++) {
      signal.throwIfAborted();
      await page.waitForTimeout(100);
    }
    signal.throwIfAborted();
    if (!["chrome-error://chromewebdata/", this.target.url].includes(page.url())) throw Error("Unexpected game target");
    const invalidate = () => { this.invalid = true; this.wake?.(); };
    page.on("framenavigated", invalidate).on("close", invalidate).on("crash", invalidate);
    page.context().on("page", invalidate);
    const stream = await page.context().newCDPSession(page);
    stream.on("Page.screencastFrame", ({ data, metadata, sessionId }) => {
      const received = Date.now();
      void stream.send("Page.screencastFrameAck", { sessionId }).catch(invalidate);
      if (this.invalid || !metadata.timestamp || data.length > 2_000_000) return;
      if (this.current) this.dropped++;
      this.current = { png: Buffer.from(data, "base64"), captured: metadata.timestamp * 1000, received };
      this.wake?.();
    });
    // Sample alternate compositor frames to leave CPU headroom for the game
    // and input dispatch. This only controls capture, never the game's clock.
    await stream.send("Page.startScreencast", { format: "png", everyNthFrame: 2 });
    this.started = true;
  }

  async next(signal: AbortSignal, timeout = 2300): Promise<VisualFrame> {
    signal.throwIfAborted();
    if (!this.current && !this.invalid) {
      await new Promise<void>(resolve => {
        const done = () => {
          clearTimeout(timer);
          signal.removeEventListener("abort", done);
          delete this.wake;
          resolve();
        };
        const timer = setTimeout(done, timeout);
        this.wake = done;
        signal.addEventListener("abort", done, { once: true });
      });
    }
    signal.throwIfAborted();
    if (!this.started || this.invalid) throw Error("Lost owned game page");
    const next = this.current;
    delete this.current;
    if (!next) throw Error("No fresh visible frame");
    return next;
  }

  async setKey(key: string, down: boolean, signal: AbortSignal) {
    signal.throwIfAborted();
    if (!this.started || this.invalid || !this.target.controls.includes(key)) throw Error("Invalid input target or control");
    const keyboard = this.browser.getPage().keyboard;
    if (down && !this.held.has(key)) {
      this.held.add(key);
      await keyboard.down(key);
    } else if (!down && this.held.has(key)) {
      await keyboard.up(key);
      this.held.delete(key);
    }
  }

  async still(signal: AbortSignal): Promise<VisualFrame> {
    signal.throwIfAborted();
    if (this.invalid || !this.started) throw Error("Lost owned game page");
    const captured = Date.now();
    const png = await this.browser.getPage().screenshot({ timeout: 1500 });
    signal.throwIfAborted();
    if (this.invalid) throw Error("Lost owned game page");
    return { png, captured, received: Date.now() };
  }

  // Process-level counters are kept separate from all observation data.
  async processIds() {
    const monitor = await this.browser.getContext().browser()!.newBrowserCDPSession();
    try { return (await monitor.send("SystemInfo.getProcessInfo")).processInfo.map(p => p.id); }
    finally { await monitor.detach(); }
  }

  async resources() {
    const browser = this.browser.getContext().browser()!;
    const monitor = await browser.newBrowserCDPSession();
    try {
      const { processInfo } = await monitor.send("SystemInfo.getProcessInfo");
      const { gpu } = await monitor.send("SystemInfo.getInfo");
      return {
        browserCpuSeconds: processInfo.reduce((sum, p) => sum + p.cpuTime, 0),
        gpuProcessCpuSeconds: processInfo.filter(p => p.type === "GPU").reduce((sum, p) => sum + p.cpuTime, 0),
        renderer: String(gpu.auxAttributes?.glRenderer ?? "unreported").slice(0, 140)
      };
    } finally { await monitor.detach(); }
  }

  async close() {
    this.wake?.();
    if (!this.invalid && this.started) {
      for (const key of this.held) await this.browser.getPage().keyboard.up(key).catch(() => {});
    }
    this.invalid = true;
    this.held.clear();
    await this.browser.stop();
  }
}
