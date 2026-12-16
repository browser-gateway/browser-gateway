import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import pino from "pino";
import type { PoolConfig } from "../../src/core/pool/types.js";

const { connectOverCDP } = vi.hoisted(() => ({ connectOverCDP: vi.fn() }));
vi.mock("playwright-core", () => ({ chromium: { connectOverCDP } }));

const { SessionPool } = await import("../../src/core/pool/session-pool.js");

interface FakeContext {
  newPage: ReturnType<typeof vi.fn>;
  close: ReturnType<typeof vi.fn>;
  closeSpy: ReturnType<typeof vi.fn>;
  options: unknown;
  page: { setViewportSize: ReturnType<typeof vi.fn> };
}

interface FakeBrowser {
  url: string;
  closed: boolean;
  contextsMade: FakeContext[];
  defaultContexts: FakeContext[];
  failNewPage: boolean;
  newContext: ReturnType<typeof vi.fn>;
  contexts: () => FakeContext[];
  close: ReturnType<typeof vi.fn>;
  on: (event: string, fn: () => void) => void;
  disconnect: () => void;
}

let browsers: FakeBrowser[] = [];
let failConnect = false;

function makeContext(browser: FakeBrowser, options: unknown): FakeContext {
  const page = { setViewportSize: vi.fn(async () => {}) };
  const close = vi.fn(async () => {});
  return {
    close,
    closeSpy: close,
    options,
    page,
    newPage: vi.fn(async () => {
      if (browser.failNewPage) throw new Error("page failed");
      return page;
    }),
  };
}

function makeBrowser(url: string): FakeBrowser {
  const listeners: Array<() => void> = [];
  const browser: FakeBrowser = {
    url,
    closed: false,
    contextsMade: [],
    defaultContexts: [],
    failNewPage: false,
    newContext: vi.fn(async (options?: unknown) => {
      const ctx = makeContext(browser, options);
      browser.contextsMade.push(ctx);
      return ctx;
    }),
    contexts: () => browser.defaultContexts,
    close: vi.fn(async () => {
      browser.closed = true;
    }),
    on: (event, fn) => {
      if (event === "disconnected") listeners.push(fn);
    },
    disconnect: () => listeners.forEach((fn) => fn()),
  };
  return browser;
}

const logger = pino({ level: "silent" });

function config(overrides: Partial<PoolConfig> = {}): PoolConfig {
  return {
    minSessions: 0,
    maxSessions: 2,
    maxPagesPerSession: 10,
    retireAfterPages: 100,
    retireAfterMs: 3_600_000,
    idleTimeoutMs: 300_000,
    pageTimeoutMs: 1000,
    ...overrides,
  };
}

const pools: InstanceType<typeof SessionPool>[] = [];
function makePool(overrides: Partial<PoolConfig> = {}, token?: string) {
  const pool = new SessionPool(9500, logger, config(overrides), token);
  pools.push(pool);
  return pool;
}

async function settle() {
  for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
}

beforeEach(() => {
  browsers = [];
  failConnect = false;
  connectOverCDP.mockReset();
  connectOverCDP.mockImplementation(async (url: string) => {
    if (failConnect) throw new Error("connect refused");
    const browser = makeBrowser(url);
    browsers.push(browser);
    return browser;
  });
});

afterEach(async () => {
  vi.useRealTimers();
  for (const pool of pools.splice(0)) {
    (pool as unknown as { activeHandles: Map<string, unknown> }).activeHandles.clear();
    await pool.shutdown();
  }
});

describe("SessionPool pooled pages", () => {
  it("connects through the gateway with defaults switched off and opens a 1280x720 context", async () => {
    const pool = makePool({}, "secret");
    const handle = await pool.acquirePage();

    const url = new URL(browsers[0].url);
    expect(url.host).toBe("127.0.0.1:9500");
    expect(url.pathname).toBe("/v1/connect");
    expect(url.searchParams.get("token")).toBe("secret");
    expect(url.searchParams.get("proxy")).toBe("none");
    expect(url.searchParams.get("profile")).toBe("none");
    expect(url.searchParams.get("session_record")).toBe("false");
    expect(url.searchParams.get("__pool")).toBe("1");
    expect(handle.context).toBe(browsers[0].contextsMade[0]);
    expect(browsers[0].contextsMade[0].options).toEqual({ viewport: { width: 1280, height: 720 } });
    expect(pool.getStatus().totalActivePages).toBe(1);
  });

  it("leaves the token off when none is set", async () => {
    const pool = makePool();
    await pool.acquirePage();
    expect(new URL(browsers[0].url).searchParams.has("token")).toBe(false);
  });

  it("reuses one browser for several pages and frees the slot on release", async () => {
    const pool = makePool();
    const a = await pool.acquirePage();
    const b = await pool.acquirePage();
    expect(browsers).toHaveLength(1);
    expect(a.sessionId).toBe(b.sessionId);
    expect(pool.getStatus().sessions[0].activePages).toBe(2);

    await pool.releasePage(a);
    expect(a.context.close).toHaveBeenCalled();
    const status = pool.getStatus();
    expect(status.sessions[0].activePages).toBe(1);
    expect(status.sessions[0].totalPagesServed).toBe(2);
  });

  it("opens a second browser when the first is full and sends new pages to the emptier one", async () => {
    const pool = makePool({ maxPagesPerSession: 1, maxSessions: 2 });
    const a = await pool.acquirePage();
    const b = await pool.acquirePage();
    expect(a.sessionId).not.toBe(b.sessionId);
    expect(pool.getStatus().totalSessions).toBe(2);

    await pool.releasePage(a);
    const c = await pool.acquirePage();
    expect(c.sessionId).toBe(a.sessionId);
  });

  it("makes a waiting request take the next page that is released", async () => {
    const pool = makePool({ maxPagesPerSession: 1, maxSessions: 1, pageTimeoutMs: 5000 });
    const a = await pool.acquirePage();
    const waiting = pool.acquirePage();
    await new Promise((r) => setTimeout(r, 50));
    await pool.releasePage(a);
    const b = await waiting;
    expect(b.sessionId).toBe(a.sessionId);
    expect(browsers).toHaveLength(1);
  });

  it("gives up with an error when every browser stays full past the page timeout", async () => {
    const pool = makePool({ maxPagesPerSession: 1, maxSessions: 1, pageTimeoutMs: 300 });
    await pool.acquirePage();
    await expect(pool.acquirePage()).rejects.toThrow("No browser sessions available");
  });

  it("closes the context when the page cannot be opened and keeps the slot free", async () => {
    const pool = makePool();
    await pool.acquirePage();
    await pool.releasePage((await pool.acquirePage()));
    browsers[0].failNewPage = true;
    const before = pool.getStatus().sessions[0].activePages;
    await expect(pool.acquirePage()).rejects.toThrow("page failed");
    expect(browsers[0].contextsMade.at(-1)!.close).toHaveBeenCalled();
    expect(pool.getStatus().sessions[0].activePages).toBe(before);
  });

  it("reports a failed connection and keeps no half-made browser", async () => {
    failConnect = true;
    const pool = makePool();
    await expect(pool.acquirePage()).rejects.toThrow("connect refused");
    expect(pool.getStatus().totalSessions).toBe(0);
  });

  it("retires a browser after it has served enough pages and closes it once its last page is back", async () => {
    const pool = makePool({ retireAfterPages: 2 });
    const a = await pool.acquirePage();
    const b = await pool.acquirePage();
    expect(pool.getStatus().retiringSessions).toBe(1);

    await pool.releasePage(a);
    expect(browsers[0].closed).toBe(false);
    await pool.releasePage(b);
    expect(browsers[0].closed).toBe(true);

    const c = await pool.acquirePage();
    expect(c.sessionId).not.toBe(a.sessionId);
  });

  it("drops a browser that disconnects, along with its pages", async () => {
    const pool = makePool();
    await pool.acquirePage();
    await pool.acquirePage();
    browsers[0].disconnect();
    const status = pool.getStatus();
    expect(status.totalSessions).toBe(0);
    expect(status.totalActivePages).toBe(0);
  });

  it("opens a spare browser in the background when free page slots run low", async () => {
    const pool = makePool({ maxPagesPerSession: 3, maxSessions: 3 });
    await pool.acquirePage();
    await settle();
    expect(browsers.length).toBeGreaterThanOrEqual(2);
    expect(pool.getStatus().totalSessions).toBeLessThanOrEqual(3);
  });

  it("never opens more browsers than maxSessions", async () => {
    const pool = makePool({ maxPagesPerSession: 1, maxSessions: 2, pageTimeoutMs: 300 });
    await pool.acquirePage();
    await pool.acquirePage();
    await pool.acquirePage().catch(() => {});
    await settle();
    expect(browsers).toHaveLength(2);
  });
});

describe("SessionPool warm-up and maintenance", () => {
  it("opens minSessions browsers at start", async () => {
    const pool = makePool({ minSessions: 2, maxSessions: 3 });
    await pool.start();
    expect(pool.getStatus().activeSessions).toBe(2);
  });

  it("closes an idle browser above minSessions and keeps one at minSessions", async () => {
    vi.useFakeTimers();
    const pool = makePool({ minSessions: 1, maxSessions: 3, idleTimeoutMs: 5000 });
    await pool.start();
    const a = await pool.acquirePage();
    const b = await pool.acquirePage();
    expect(browsers.length).toBeGreaterThanOrEqual(1);
    await pool.releasePage(a);
    await pool.releasePage(b);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(pool.getStatus().activeSessions).toBe(1);
    expect(browsers.filter((x) => !x.closed)).toHaveLength(1);
  });

  it("retires a browser that has lived past retireAfterMs", async () => {
    vi.useFakeTimers();
    const pool = makePool({ minSessions: 1, retireAfterMs: 20_000, idleTimeoutMs: 300_000 });
    await pool.start();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(browsers[0].closed).toBe(true);
  });

  it("force-releases a page held longer than twice the page timeout", async () => {
    vi.useFakeTimers();
    const pool = makePool({ pageTimeoutMs: 5000, idleTimeoutMs: 300_000 });
    await pool.start();
    const handle = await pool.acquirePage();
    await vi.advanceTimersByTimeAsync(40_000);
    expect(handle.context.close).toHaveBeenCalled();
    expect(pool.getStatus().totalActivePages).toBe(0);
  });
});

describe("SessionPool one-shot pages", () => {
  it("pins a fresh browser to the named provider and closes it with the page", async () => {
    const pool = makePool({}, "secret");
    const handle = await pool.acquirePage({ targetProviderId: "steel-1" });

    const url = new URL(browsers[0].url);
    expect(url.searchParams.get("provider")).toBe("steel-1");
    expect(url.searchParams.get("token")).toBe("secret");
    expect(url.searchParams.get("proxy")).toBe("none");
    expect(url.searchParams.get("profile")).toBe("none");
    expect(url.searchParams.has("readOnly")).toBe(false);
    expect(browsers[0].contextsMade[0].options).toEqual({ viewport: { width: 1280, height: 720 } });
    expect(pool.getStatus().totalSessions).toBe(0);

    const innerClose = browsers[0].contextsMade[0].closeSpy;
    await handle.context.close();
    expect(innerClose).toHaveBeenCalled();
    expect(browsers[0].closed).toBe(true);
  });

  it("uses the gateway's own context for a proxy and leaves it open on close", async () => {
    connectOverCDP.mockImplementationOnce(async (url: string) => {
      const browser = makeBrowser(url);
      browser.defaultContexts.push(makeContext(browser, undefined));
      browsers.push(browser);
      return browser;
    });
    const pool = makePool();
    const handle = await pool.acquirePage({ proxy: "home" });

    const browser = browsers[0];
    expect(new URL(browser.url).searchParams.get("proxy")).toBe("home");
    expect(browser.newContext).not.toHaveBeenCalled();
    const ctx = browser.defaultContexts[0];
    const innerClose = ctx.closeSpy;
    expect(handle.context).toBe(ctx);
    expect(ctx.page.setViewportSize).toHaveBeenCalledWith({ width: 1280, height: 720 });

    await handle.context.close();
    expect(innerClose).not.toHaveBeenCalled();
    expect(browser.closed).toBe(true);
  });

  it("asks to save a profile back and makes a context when the gateway has none", async () => {
    const pool = makePool();
    await pool.acquirePage({ profile: "acct-1" });
    const url = new URL(browsers[0].url);
    expect(url.searchParams.get("profile")).toBe("acct-1");
    expect(url.searchParams.get("readOnly")).toBe("0");
    expect(browsers[0].newContext).toHaveBeenCalledTimes(1);
  });

  it("closes the browser when the page cannot be opened", async () => {
    connectOverCDP.mockImplementationOnce(async (url: string) => {
      const browser = makeBrowser(url);
      browser.failNewPage = true;
      browsers.push(browser);
      return browser;
    });
    const pool = makePool();
    await expect(pool.acquirePage({ targetProviderId: "p" })).rejects.toThrow("page failed");
    expect(browsers[0].closed).toBe(true);
  });
});

describe("SessionPool shutdown", () => {
  it("refuses new pages, wakes waiters with an error and closes every browser", async () => {
    const pool = makePool({ maxPagesPerSession: 1, maxSessions: 1, pageTimeoutMs: 30_000 });
    const a = await pool.acquirePage();
    const waiting = pool.acquirePage();
    await new Promise((r) => setTimeout(r, 50));

    const done = pool.shutdown();
    await expect(waiting).rejects.toThrow("No browser sessions available");
    await pool.releasePage(a);
    await done;

    expect(browsers[0].closed).toBe(true);
    await expect(pool.acquirePage()).rejects.toThrow("Pool is shut down");
  });
});
