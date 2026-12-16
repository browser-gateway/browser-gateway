import {
  ClientMessageSchema,
  type ClientMessage,
  type ServerControlMessage,
} from "../../live-client/protocol.js";
import type { PipelineSocket } from "../pipeline.js";
import type { CdpMessage, CdpPlugin, SessionState } from "../types.js";
import { scopeToBrowserContext } from "./proxy-context.js";
import { base64ToBytes, listen } from "../socket-io.js";
import { KEY_SPECS, MODIFIER_BITS } from "../../agent-tools/keys.js";
import { LOGIN_ENTER_EXPRESSION, inputCounterExpression, loginClickExpression, probePointExpression } from "./login-detector.js";

/** Same-tab hijack: forces `target=_blank` links, `window.open`, and forms
 *  submitted with `target=_blank` to stay in the viewer's tab. Without this
 *  every popup opens a target the viewer never sees. */
const SAME_TAB_SCRIPT =
  "(()=>{document.addEventListener('click',e=>{const a=e.target&&e.target.closest&&e.target.closest('a[target=\"_blank\"]');if(a)a.target='_self';},true);" +
  "document.addEventListener('submit',e=>{const f=e.target;if(f&&f.target&&String(f.target).toLowerCase()==='_blank')f.target='_self';},true);" +
  "try{window.open=(u)=>{if(u)location.href=String(u);return null;};}catch(_){}})();";

// Chrome's password breach warning blocks all input until the tab leaves the site, and opens ~1-2.5 s after the post-login page loads.
const LOGIN_WATCH_WINDOW_MS = 6000;
const LOGIN_WATCH_INTERVAL_MS = 100;
const LOGIN_WATCH_MISSES = 2;

// The visual viewport reflects a metrics override where some browsers leave innerWidth stale; the slack covers a scrollbar.
const PAGE_SIZE_EXPRESSION =
  "visualViewport?[Math.round(visualViewport.width),Math.round(visualViewport.height)]:[innerWidth,innerHeight]";
const PAGE_SIZE_SLACK_PX = 24;

// A busy or backgrounded headless renderer may never paint a still page after load, so the screencast sends nothing.
const STILL_PAGE_FRAME_MS = 1000;

const DEFAULTS = {
  format: "jpeg" as const,
  quality: 60,
  viewportWidth: 1280,
  viewportHeight: 720,
  everyNthFrame: 1,
  deviceScaleFactor: 1,
  dropThresholdBytes: 1_000_000,
  keepAliveSeconds: 0,
  clearCookiesOnStart: true,
};

export interface ScreencastBridgePluginOpts {
  viewer: PipelineSocket;
  format?: "jpeg" | "png";
  quality?: number;
  viewportWidth?: number;
  viewportHeight?: number;
  everyNthFrame?: number;
  deviceScaleFactor?: number;
  /** Drop frames when the viewer's buffered bytes exceeds this. */
  dropThresholdBytes?: number;
  /** Hard session-duration cap in seconds. 0 disables. When set, a warn
   *  control fires 30s before, then session terminates. */
  keepAliveSeconds?: number;
  /** Clear the browser's cookies when the session starts, so a reused
   *  browser opens empty. Default true. Set false when the session loads a
   *  saved profile, or the clear wipes the profile's logins. */
  clearCookiesOnStart?: boolean;
  /** Called just before the bridge navigates its page to another url, while
   *  the current document is still alive (e.g. to snapshot its storage). The
   *  navigation waits for a returned promise. */
  onBeforeNavigate?: (sessionId: string) => void | Promise<void>;
  /** Browser context to open the viewed page in, read at session start. Default: the browser's default context. */
  browserContextId?: () => string | null;
  logger?: (msg: string, data?: Record<string, unknown>) => void;
}

interface FrameMetadata {
  timestamp?: number;
  deviceWidth?: number;
  deviceHeight?: number;
  scrollOffsetX?: number;
  scrollOffsetY?: number;
}

interface FrameParams {
  data: string;
  sessionId: number;
  metadata: FrameMetadata;
}

/** CDP screencast → viewer socket bridge as a pipeline plugin. Creates a
 *  fresh `about:blank` target on session start, attaches to it, and pumps
 *  screencast frames to a viewer WebSocket. Accepts viewer input messages
 *  (mouse / key / navigate / setViewport / paste / close) and dispatches
 *  them upstream via `state.sendInternal`. Works in Node (with `ws`) and
 *  Cloudflare Workers (with the platform WebSocket) — both conform to the
 *  {@link PipelineSocket} contract. */
export class ScreencastBridgePlugin implements CdpPlugin {
  readonly name = "screencast-bridge";

  private readonly opts: Required<Omit<ScreencastBridgePluginOpts, "logger" | "viewer" | "onBeforeNavigate" | "browserContextId">> & {
    logger?: (msg: string, data?: Record<string, unknown>) => void;
    onBeforeNavigate?: (sessionId: string) => void | Promise<void>;
    browserContextId?: () => string | null;
    viewer: PipelineSocket;
  };
  private cdpSessionId: string | null = null;
  private targetId: string | null = null;
  private stateRef: SessionState | null = null;
  private closed = false;
  private framesSent = 0;
  private framesDropped = 0;
  private lastMeta: { deviceWidth: number; deviceHeight: number; scrollX: number; scrollY: number } | null = null;
  private expireTimer: ReturnType<typeof setTimeout> | null = null;
  private stillFrameTimer: ReturnType<typeof setTimeout> | null = null;
  private warnTimer: ReturnType<typeof setTimeout> | null = null;
  private viewerAttached = false;
  private lastTopUrl: string | null = null;
  private recovering = false;
  private loginWatchUntil = 0;
  private loginWatchRunning = false;
  private pageLoading = false;
  private pointer = { x: 1, y: 1 };
  private probeOffset = false;
  private inputCount: number | null = null;
  private refreshNoticeShown = false;
  private sizeByWindow = false;
  private ready = false;
  private readonly heldInput: string[] = [];
  private lastNavError: { url: string; reason: string } | null = null;
  private readonly inputCounterKey = `__bg${Math.random().toString(36).slice(2)}`;

  constructor(opts: ScreencastBridgePluginOpts) {
    this.opts = {
      viewer: opts.viewer,
      format: opts.format ?? DEFAULTS.format,
      quality: opts.quality ?? DEFAULTS.quality,
      viewportWidth: opts.viewportWidth ?? DEFAULTS.viewportWidth,
      viewportHeight: opts.viewportHeight ?? DEFAULTS.viewportHeight,
      everyNthFrame: opts.everyNthFrame ?? DEFAULTS.everyNthFrame,
      deviceScaleFactor: opts.deviceScaleFactor ?? DEFAULTS.deviceScaleFactor,
      dropThresholdBytes: opts.dropThresholdBytes ?? DEFAULTS.dropThresholdBytes,
      keepAliveSeconds: opts.keepAliveSeconds ?? DEFAULTS.keepAliveSeconds,
      clearCookiesOnStart: opts.clearCookiesOnStart ?? DEFAULTS.clearCookiesOnStart,
      logger: opts.logger,
      onBeforeNavigate: opts.onBeforeNavigate,
      browserContextId: opts.browserContextId,
    };
  }

  getStats(): { framesSent: number; framesDropped: number } {
    return { framesSent: this.framesSent, framesDropped: this.framesDropped };
  }

  /** Exposed so other plugins (e.g. profile inject) can piggy-back on the
   *  same attached target. `null` until `onSessionStart` completes. */
  getSessionId(): string | null {
    return this.cdpSessionId;
  }

  async onSessionStart(state: SessionState): Promise<void> {
    this.stateRef = state;
    const contextId = this.opts.browserContextId?.() ?? null;

    const created = await state.sendInternal<{ targetId: string }>(
      "Target.createTarget",
      scopeToBrowserContext("Target.createTarget", { url: "about:blank" }, contextId),
    );
    this.targetId = created.targetId;

    const attached = await state.sendInternal<{ sessionId: string }>("Target.attachToTarget", {
      targetId: this.targetId,
      flatten: true,
    });
    this.cdpSessionId = attached.sessionId;

    await state.sendInternal("Page.enable", {}, this.cdpSessionId);
    await this.presentAsChrome(state);

    if (this.opts.clearCookiesOnStart) {
      state.sendInternalOneWay("Storage.clearCookies", scopeToBrowserContext("Storage.clearCookies", {}, contextId));
    }
    state.sendInternalOneWay(
      "Page.addScriptToEvaluateOnNewDocument",
      { source: SAME_TAB_SCRIPT },
      this.cdpSessionId,
    );

    await this.applyViewport(state, this.opts.viewportWidth, this.opts.viewportHeight, this.opts.deviceScaleFactor, false);

    await state.sendInternal(
      "Page.startScreencast",
      {
        format: this.opts.format,
        quality: this.opts.quality,
        maxWidth: this.opts.viewportWidth,
        maxHeight: this.opts.viewportHeight,
        everyNthFrame: this.opts.everyNthFrame,
      },
      this.cdpSessionId,
    );

    this.attachViewer(state);
    if (this.opts.keepAliveSeconds > 0) this.startKeepAliveTimers(state);
  }

  onEvent(msg: CdpMessage, state: SessionState): void | null {
    if (this.closed) return;

    if (msg.method === "Page.screencastFrame" && msg.sessionId === this.cdpSessionId) {
      this.handleScreencastFrame(state, msg);
      return null;
    }

    if (msg.method === "Page.loadEventFired" && msg.sessionId === this.cdpSessionId) {
      this.pageLoading = false;
      this.scheduleStillFrame(state);
    }

    if (msg.method === "Page.frameNavigated" && msg.sessionId === this.cdpSessionId) {
      const params = msg.params as { frame?: { url?: string; parentId?: string; unreachableUrl?: string } } | undefined;
      if (params?.frame && !params.frame.parentId && params.frame.url) {
        if (this.recovering) return;
        const unreachable = params.frame.unreachableUrl;
        if (unreachable) {
          const reason = this.lastNavError?.url === unreachable ? this.lastNavError.reason : undefined;
          this.sendControl({ type: "url", url: unreachable });
          this.sendControl({ type: "navError", url: unreachable, ...(reason ? { reason } : {}) });
          return;
        }
        this.lastTopUrl = params.frame.url;
        if (this.loginWatchUntil) {
          this.pageLoading = true;
          this.loginWatchUntil = Date.now() + LOGIN_WATCH_WINDOW_MS;
        }
        this.sendControl({ type: "url", url: params.frame.url });
      }
    }
  }

  /** Viewer input waits for every plugin's setup (a profile load clears cookies the page set meanwhile). */
  onSessionReady(state: SessionState): void {
    this.ready = true;
    for (const data of this.heldInput.splice(0)) this.handleViewerMessage(state, data);
  }

  async onSessionEnd(state: SessionState, _reason: string): Promise<void> {
    this.closed = true;
    if (this.expireTimer) { clearTimeout(this.expireTimer); this.expireTimer = null; }
    if (this.warnTimer) { clearTimeout(this.warnTimer); this.warnTimer = null; }
    if (this.stillFrameTimer) { clearTimeout(this.stillFrameTimer); this.stillFrameTimer = null; }
    this.loginWatchUntil = 0;

    if (this.cdpSessionId) {
      state.sendInternalOneWay("Page.stopScreencast", {}, this.cdpSessionId);
      state.sendInternalOneWay("Target.detachFromTarget", { sessionId: this.cdpSessionId });
    }
    if (this.targetId) {
      state.sendInternalOneWay("Target.closeTarget", { targetId: this.targetId });
    }
    try { this.opts.viewer.close(1000, "stream ended"); } catch { /* already closed */ }
  }

  private watchForLogin(state: SessionState, expression: string): void {
    if (!this.cdpSessionId) return;
    this.evaluate<boolean>(state, expression)
      .then((isLogin) => {
        if (isLogin !== true || this.closed) return;
        this.opts.logger?.("live: login detected");
        this.pageLoading = false;
        this.loginWatchUntil = Date.now() + LOGIN_WATCH_WINDOW_MS;
        if (!this.loginWatchRunning) void this.watchAfterLogin(state);
      })
      .catch(() => { /* page gone mid-check; nothing to watch */ });
  }

  private async watchAfterLogin(state: SessionState): Promise<void> {
    this.loginWatchRunning = true;
    let misses = 0;
    try {
      while (!this.closed && Date.now() < this.loginWatchUntil) {
        await new Promise((r) => setTimeout(r, LOGIN_WATCH_INTERVAL_MS));
        if (this.pageLoading) { misses = 0; this.inputCount = null; continue; }
        misses = (await this.pageReceivesInput(state)) ? 0 : misses + 1;
        if (misses === 1) this.showRefreshNotice(true);
        if (misses === 0) this.showRefreshNotice(false);
        if (misses >= LOGIN_WATCH_MISSES) {
          this.loginWatchUntil = 0;
          await this.recoverFromLoginWarning(state);
        }
      }
    } finally {
      this.loginWatchRunning = false;
      this.loginWatchUntil = 0;
      this.inputCount = null;
      this.showRefreshNotice(false);
    }
  }

  private async pageReceivesInput(state: SessionState): Promise<boolean> {
    if (!this.cdpSessionId) return true;
    try {
      const point = await this.evaluate<{ x: number; y: number } | null>(state, probePointExpression(this.pointer.x, this.pointer.y));
      if (!point || typeof point.x !== "number" || typeof point.y !== "number") return true;
      const counter = inputCounterExpression(this.inputCounterKey);
      if (this.inputCount === null) this.inputCount = (await this.evaluate<number>(state, counter)) ?? null;
      this.probeOffset = !this.probeOffset;
      await state.sendInternal(
        "Input.dispatchMouseEvent",
        { type: "mouseMoved", x: point.x + (this.probeOffset ? 1 : 0), y: point.y, button: "none", buttons: 0, modifiers: 0 },
        this.cdpSessionId,
      );
      const before = this.inputCount;
      const after = await this.evaluate<number>(state, counter);
      this.inputCount = typeof after === "number" ? after : null;
      return typeof before !== "number" || typeof after !== "number" || after > before;
    } catch {
      this.inputCount = null;
      return true;
    }
  }

  private showRefreshNotice(show: boolean): void {
    if (show === this.refreshNoticeShown) return;
    this.refreshNoticeShown = show;
    this.sendControl({ type: "refresh", state: show ? "started" : "done" });
  }

  /** Sets the page size. Some providers replace the requested size with their own while the
   *  captured picture keeps the real window size; then the window itself is resized instead. */
  private async applyViewport(
    state: SessionState,
    width: number,
    height: number,
    deviceScaleFactor: number,
    mobile: boolean,
  ): Promise<void> {
    const sessionId = this.cdpSessionId ?? undefined;
    if (!this.sizeByWindow) {
      // must run before Page.startScreencast — puppeteer/puppeteer#10527
      await state.sendInternal("Page.setDeviceMetricsOverride", { width, height, deviceScaleFactor, mobile }, sessionId);
      if (mobile) return;
      const size = await this.pageSize(state);
      if (sizeMatches(size, width, height)) return;
      this.opts.logger?.("live: browser replaced the requested page size, resizing its window", { asked: [width, height], got: size });
      this.sizeByWindow = true;
      await state.sendInternal("Page.clearDeviceMetricsOverride", {}, sessionId);
    }
    await this.resizeWindow(state, width, height);
  }

  private async resizeWindow(state: SessionState, width: number, height: number): Promise<void> {
    if (!this.targetId) return;
    const { windowId } = await state.sendInternal<{ windowId: number }>("Browser.getWindowForTarget", { targetId: this.targetId });
    for (let attempt = 0; attempt < 2; attempt++) {
      const frame = await this.evaluate<number[]>(state, "[outerWidth-innerWidth,outerHeight-innerHeight]").catch(() => undefined);
      await state.sendInternal("Browser.setWindowBounds", {
        windowId,
        bounds: { width: width + (frame?.[0] ?? 0), height: height + (frame?.[1] ?? 0), windowState: "normal" },
      });
      if (sizeMatches(await this.pageSize(state), width, height)) return;
    }
  }

  private async pageSize(state: SessionState): Promise<number[] | undefined> {
    return this.evaluate<number[]>(state, PAGE_SIZE_EXPRESSION).catch(() => undefined);
  }

  private async evaluate<T>(state: SessionState, expression: string): Promise<T | undefined> {
    const r = await state.sendInternal<{ result?: { value?: T } }>(
      "Runtime.evaluate",
      { expression, returnByValue: true },
      this.cdpSessionId ?? undefined,
    );
    return r?.result?.value;
  }

  private async recoverFromLoginWarning(state: SessionState): Promise<void> {
    const url = this.lastTopUrl;
    if (this.closed || !this.cdpSessionId || !url || !/^https?:/i.test(url)) return;
    this.opts.logger?.("live: password warning blocked the page, reloading");
    this.recovering = true;
    this.showRefreshNotice(true);
    try {
      await this.notifyBeforeNavigate();
      await state.sendInternal("Page.navigate", { url: "about:blank" }, this.cdpSessionId);
      await state.sendInternal("Page.navigate", { url }, this.cdpSessionId);
    } catch (err) {
      this.opts.logger?.("live: login recovery failed", { err: err instanceof Error ? err.message : String(err) });
    } finally {
      this.recovering = false;
      this.inputCount = null;
      this.showRefreshNotice(false);
    }
  }

  private async presentAsChrome(state: SessionState): Promise<void> {
    const version = await state.sendInternal<{ userAgent?: string }>("Browser.getVersion", {}).catch(() => undefined);
    const userAgent = version?.userAgent;
    if (!userAgent?.includes("HeadlessChrome")) return;
    state.sendInternalOneWay(
      "Network.setUserAgentOverride",
      { userAgent: userAgent.replace("HeadlessChrome", "Chrome") },
      this.cdpSessionId ?? undefined,
    );
  }

  private async notifyBeforeNavigate(): Promise<void> {
    if (!this.cdpSessionId || !this.opts.onBeforeNavigate) return;
    try { await this.opts.onBeforeNavigate(this.cdpSessionId); } catch { /* observer errors never block navigation */ }
  }

  private handleScreencastFrame(state: SessionState, msg: CdpMessage): void {
    const p = msg.params as unknown as FrameParams;

    state.sendInternalOneWay(
      "Page.screencastFrameAck",
      { sessionId: p.sessionId },
      this.cdpSessionId ?? undefined,
    );

    this.maybeSendFrameMeta(p.metadata);
    this.forwardFrame(p.data);
  }

  private scheduleStillFrame(state: SessionState): void {
    if (this.stillFrameTimer) clearTimeout(this.stillFrameTimer);
    const framesAtLoad = this.framesSent + this.framesDropped;
    this.stillFrameTimer = setTimeout(() => {
      this.stillFrameTimer = null;
      if (this.closed || !this.cdpSessionId || this.framesSent + this.framesDropped > framesAtLoad) return;
      void this.sendStillFrame(state);
    }, STILL_PAGE_FRAME_MS);
  }

  private async sendStillFrame(state: SessionState): Promise<void> {
    const shot = await state.sendInternal<{ data?: string }>(
      "Page.captureScreenshot",
      { format: this.opts.format, ...(this.opts.format === "jpeg" ? { quality: this.opts.quality } : {}) },
      this.cdpSessionId ?? undefined,
    ).catch(() => undefined);
    if (!shot?.data || this.closed) return;
    if (!this.lastMeta) {
      this.maybeSendFrameMeta({ deviceWidth: this.opts.viewportWidth, deviceHeight: this.opts.viewportHeight });
    }
    this.forwardFrame(shot.data);
  }

  private maybeSendFrameMeta(metadata: FrameMetadata): void {
    const next = {
      deviceWidth: metadata.deviceWidth ?? 0,
      deviceHeight: metadata.deviceHeight ?? 0,
      scrollX: metadata.scrollOffsetX ?? 0,
      scrollY: metadata.scrollOffsetY ?? 0,
    };
    if (
      this.lastMeta &&
      this.lastMeta.deviceWidth === next.deviceWidth &&
      this.lastMeta.deviceHeight === next.deviceHeight &&
      this.lastMeta.scrollX === next.scrollX &&
      this.lastMeta.scrollY === next.scrollY
    ) {
      return;
    }
    this.lastMeta = next;
    this.sendControl({ type: "frameMeta", ...next });
  }

  private forwardFrame(base64Data: string): void {
    const viewer = this.opts.viewer;
    const buffered = viewer.bufferedAmount ?? 0;
    if (buffered > this.opts.dropThresholdBytes) {
      this.framesDropped++;
      return;
    }
    try {
      viewer.send(base64ToBytes(base64Data));
      this.framesSent++;
    } catch { /* best-effort — viewer probably closed, finalize fires from close event */ }
  }

  private sendControl(msg: ServerControlMessage): void {
    try { this.opts.viewer.send(JSON.stringify(msg)); } catch { /* best-effort */ }
  }

  private attachViewer(state: SessionState): void {
    if (this.viewerAttached) return;
    this.viewerAttached = true;
    const viewer = this.opts.viewer;

    listen(viewer, "message", (evt) => {
      const data = extractText(evt);
      if (data === undefined) return;
      if (this.ready) this.handleViewerMessage(state, data);
      else this.heldInput.push(data);
    });
    listen(viewer, "close", () => state.close("viewer-closed"));
    listen(viewer, "error", () => state.close("viewer-error"));
  }

  private handleViewerMessage(state: SessionState, text: string): void {
    let parsed: unknown;
    try { parsed = JSON.parse(text); } catch { return; }
    const result = ClientMessageSchema.safeParse(parsed);
    if (!result.success) {
      this.opts.logger?.("live: rejected invalid viewer message", {
        issues: result.error.issues.slice(0, 3),
      });
      return;
    }
    void this.dispatchClientMessage(state, result.data);
  }

  private async dispatchClientMessage(state: SessionState, msg: ClientMessage): Promise<void> {
    if (!this.cdpSessionId) return;
    try {
      switch (msg.type) {
        case "mouse":
          if (msg.event.kind !== "wheel") {
            this.pointer = { x: msg.event.x, y: msg.event.y };
            this.probeOffset = false;
          }
          if (msg.event.kind === "press" && (msg.event.button ?? "left") === "left") {
            this.watchForLogin(state, loginClickExpression(msg.event.x, msg.event.y));
          }
          await state.sendInternal(
            "Input.dispatchMouseEvent",
            {
              type:
                msg.event.kind === "press" ? "mousePressed"
                : msg.event.kind === "release" ? "mouseReleased"
                : msg.event.kind === "wheel" ? "mouseWheel"
                : "mouseMoved",
              x: msg.event.x,
              y: msg.event.y,
              button: msg.event.button ?? "left",
              buttons: !msg.event.button || msg.event.button === "none" ? 0 : 1,
              clickCount: msg.event.clickCount ?? (msg.event.kind === "press" || msg.event.kind === "release" ? 1 : 0),
              modifiers: msg.event.modifiers ?? 0,
              ...(msg.event.kind === "wheel"
                ? { deltaX: msg.event.deltaX ?? 0, deltaY: msg.event.deltaY ?? 0 }
                : {}),
            },
            this.cdpSessionId,
          );
          break;
        case "key": {
          if (msg.event.kind === "down" && msg.event.key === "Enter") this.watchForLogin(state, LOGIN_ENTER_EXPRESSION);
          const text = msg.event.text ?? keyDownText(msg.event);
          await state.sendInternal(
            "Input.dispatchKeyEvent",
            {
              type:
                msg.event.kind === "down" ? "keyDown"
                : msg.event.kind === "up" ? "keyUp"
                : "char",
              ...(text !== undefined ? { text, unmodifiedText: text.toLowerCase() } : {}),
              ...(msg.event.code ? { code: msg.event.code } : {}),
              ...(msg.event.key ? { key: msg.event.key } : {}),
              ...(msg.event.keyCode !== undefined ? { windowsVirtualKeyCode: msg.event.keyCode } : {}),
              modifiers: msg.event.modifiers ?? 0,
              autoRepeat: false,
              isKeypad: false,
              isSystemKey: false,
            },
            this.cdpSessionId,
          );
          break;
        }
        case "navigate":
          if (msg.url) {
            await this.notifyBeforeNavigate();
            const nav = await state.sendInternal<{ errorText?: string }>("Page.navigate", { url: msg.url }, this.cdpSessionId);
            if (nav?.errorText) {
              this.lastNavError = { url: msg.url, reason: nav.errorText };
              this.sendControl({ type: "navError", url: msg.url, reason: nav.errorText });
            }
          } else if (msg.action === "reload") {
            await state.sendInternal("Page.reload", {}, this.cdpSessionId);
          } else if (msg.action === "back" || msg.action === "forward") {
            const hist = await state.sendInternal<{ currentIndex: number; entries: { id: number }[] }>(
              "Page.getNavigationHistory",
              {},
              this.cdpSessionId,
            );
            const targetIdx = hist.currentIndex + (msg.action === "back" ? -1 : 1);
            const entry = hist.entries[targetIdx];
            if (entry) {
              await this.notifyBeforeNavigate();
              await state.sendInternal("Page.navigateToHistoryEntry", { entryId: entry.id }, this.cdpSessionId);
            }
          }
          break;
        case "setViewport":
          await this.applyViewport(state, msg.width, msg.height, msg.deviceScaleFactor ?? 1, msg.mobile ?? false);
          this.opts.viewportWidth = msg.width;
          this.opts.viewportHeight = msg.height;
          state.sendInternalOneWay("Page.stopScreencast", {}, this.cdpSessionId);
          await state.sendInternal(
            "Page.startScreencast",
            {
              format: this.opts.format,
              quality: this.opts.quality,
              maxWidth: msg.width,
              maxHeight: msg.height,
              everyNthFrame: this.opts.everyNthFrame,
            },
            this.cdpSessionId,
          );
          break;
        case "paste":
          await state.sendInternal("Input.insertText", { text: msg.text }, this.cdpSessionId);
          break;
        case "close":
          state.close("viewer-requested-close");
          break;
      }
    } catch (err) {
      this.opts.logger?.("live: error dispatching viewer message", {
        type: msg.type,
        err: err instanceof Error ? err.message : String(err),
      });
    }
  }

  private startKeepAliveTimers(state: SessionState): void {
    const totalMs = this.opts.keepAliveSeconds * 1000;
    const warnAtMs = Math.max(0, totalMs - 30_000);
    if (warnAtMs > 0) {
      this.warnTimer = setTimeout(() => {
        this.sendControl({ type: "expiring", secondsRemaining: 30 });
      }, warnAtMs);
    }
    this.expireTimer = setTimeout(() => {
      this.sendControl({ type: "expired" });
      state.close("keep-alive-expired");
    }, totalMs);
  }
}

const SHORTCUT_MODIFIERS = MODIFIER_BITS.Alt | MODIFIER_BITS.Control | MODIFIER_BITS.Meta;

/** Text a key must carry on keyDown for its default action to run, e.g. Enter submitting a form. */
function keyDownText(event: { kind: string; key?: string; modifiers?: number }): string | undefined {
  if (event.kind !== "down" || !event.key || ((event.modifiers ?? 0) & SHORTCUT_MODIFIERS) !== 0) return undefined;
  return KEY_SPECS[event.key]?.text;
}

function extractText(evt: unknown): string | undefined {
  if (evt === null || evt === undefined) return undefined;
  if (typeof evt === "string") return evt;
  const asEvent = evt as { data?: unknown };
  const d = asEvent && "data" in asEvent ? asEvent.data : evt;
  if (typeof d === "string") return d;
  if (d instanceof ArrayBuffer) return new TextDecoder().decode(d);
  if (ArrayBuffer.isView(d)) return new TextDecoder().decode(d as ArrayBufferView);
  if (d && typeof (d as { toString?: () => string }).toString === "function") return String(d);
  return undefined;
}

function sizeMatches(size: number[] | undefined, width: number, height: number): boolean {
  if (!size) return true;
  return Math.abs(size[0] - width) <= PAGE_SIZE_SLACK_PX && Math.abs(size[1] - height) <= PAGE_SIZE_SLACK_PX;
}
