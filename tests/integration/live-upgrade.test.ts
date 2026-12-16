import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { createServer, type Server } from "node:http";
import { connect } from "node:net";
import pino from "pino";
import WebSocket from "ws";
import { Gateway } from "../../src/core/gateway.js";
import { GatewayConfigSchema } from "../../src/core/types.js";
import { createLiveUpgradeHandler } from "../../src/server/live/upgrade.js";
import { LifecycleError, type AcquiredProfile, type ProfileLifecycle } from "../../src/server/profile/lifecycle.js";
import { chromePath, startRealChrome, type RealChrome } from "../helpers/real-chrome.js";

const silent = pino({ level: "silent" });
const servers: Server[] = [];

afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => new Promise<void>((r) => { s.closeAllConnections(); s.close(() => r()); })));
});

function acquiredProfile(profileId: string, readOnly = false): AcquiredProfile {
  return { profileId, lockToken: null, readOnly, cookies: [], storage: {}, indexeddb: [], isExisting: false };
}

interface FakeLifecycle {
  lifecycle: ProfileLifecycle;
  acquired: string[];
  readOnlyAcquired: string[];
  released: string[];
}

function fakeLifecycle(fail?: Error): FakeLifecycle {
  const fake: FakeLifecycle = { lifecycle: undefined as unknown as ProfileLifecycle, acquired: [], readOnlyAcquired: [], released: [] };
  fake.lifecycle = {
    acquire: async (id: string) => {
      if (fail) throw fail;
      fake.acquired.push(id);
      return acquiredProfile(id);
    },
    acquireReadOnly: async (id: string) => {
      if (fail) throw fail;
      fake.readOnlyAcquired.push(id);
      return acquiredProfile(id, true);
    },
    release: async (a: AcquiredProfile) => { fake.released.push(a.profileId); },
    commit: async () => {},
    commitCaptured: async () => {},
    inject: async () => {},
  } as unknown as ProfileLifecycle;
  return fake;
}

async function start(opts: {
  providers: Record<string, unknown>;
  token?: string;
  lifecycle?: ProfileLifecycle;
}): Promise<{ port: number; gateway: Gateway }> {
  const config = GatewayConfigSchema.parse({ providers: opts.providers });
  const gateway = new Gateway(config, silent);
  const handler = createLiveUpgradeHandler({ gateway, logger: silent, token: opts.token, profileLifecycle: opts.lifecycle });
  const server = createServer();
  server.on("upgrade", (req, socket, head) => { void handler.handle(req, socket, head); });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  servers.push(server);
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("no address");
  return { port: addr.port, gateway };
}

function upgrade(port: number, path: string, headers: string[] = []): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const sock = connect(port, "127.0.0.1", () => {
      sock.write([
        `GET ${path} HTTP/1.1`,
        `Host: 127.0.0.1:${port}`,
        "Upgrade: websocket",
        "Connection: Upgrade",
        "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==",
        "Sec-WebSocket-Version: 13",
        ...headers,
        "",
        "",
      ].join("\r\n"));
    });
    let buf = "";
    const finish = () => {
      const [head = "", body = ""] = buf.split("\r\n\r\n");
      resolve({ status: parseInt(head.split(" ")[1] ?? "0", 10), body });
    };
    sock.on("data", (c) => { buf += c.toString("utf8"); if (buf.startsWith("HTTP/1.1 101")) { sock.destroy(); finish(); } });
    sock.on("close", finish);
    sock.on("error", reject);
    setTimeout(() => { sock.destroy(); reject(new Error("upgrade timeout")); }, 8000);
  });
}

interface ViewerResult {
  messages: Array<Record<string, unknown>>;
  closeCode: number;
}

function openViewer(port: number, query: string): Promise<ViewerResult> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/v1/live${query}`);
    const messages: Array<Record<string, unknown>> = [];
    ws.on("message", (data, isBinary) => { if (!isBinary) messages.push(JSON.parse(String(data))); });
    ws.on("close", (code) => resolve({ messages, closeCode: code }));
    ws.on("error", reject);
  });
}

const alive = { url: "ws://127.0.0.1:1/devtools/browser/x" };

describe("live view: who may connect", () => {
  it("refuses a viewer without the gateway token, by query or header", async () => {
    const { port } = await start({ providers: { a: alive }, token: "secret" });
    expect((await upgrade(port, "/v1/live?provider=a")).status).toBe(401);
    expect((await upgrade(port, "/v1/live?provider=a&token=wrong")).status).toBe(401);
    expect((await upgrade(port, "/v1/live?provider=a", ["Authorization: Bearer wrong"])).status).toBe(401);
  });

  it("lets a token through by query or by Bearer header", async () => {
    const { port } = await start({ providers: { a: alive }, token: "secret" });
    const byQuery = await openViewer(port, "?provider=a&token=secret");
    expect(byQuery.messages[0]).toMatchObject({ type: "error", code: "SETUP_FAILED" });
    expect((await upgrade(port, "/v1/live?provider=a", ["Authorization: Bearer secret"])).status).toBe(101);
  });

  it("answers 503 while the gateway is shutting down", async () => {
    const { port, gateway } = await start({ providers: { a: alive } });
    void gateway.gracefulShutdown(10);
    const res = await upgrade(port, "/v1/live?provider=a");
    expect(res.status).toBe(503);
    expect(res.body).toContain("shutting down");
  });

  it("asks for a provider when none is named", async () => {
    const { port } = await start({ providers: { a: alive } });
    const res = await upgrade(port, "/v1/live");
    expect(res.status).toBe(400);
    expect(res.body).toContain("requires ?provider=");
  });

  it("refuses an unknown provider and an unhealthy one", async () => {
    const { port, gateway } = await start({ providers: { a: alive } });
    const unknown = await upgrade(port, "/v1/live?provider=nope");
    expect(unknown.status).toBe(400);
    expect(unknown.body).toContain("unknown provider: nope");

    gateway.registry.get("a")!.healthy = false;
    const sick = await upgrade(port, "/v1/live?provider=a");
    expect(sick.status).toBe(503);
    expect(sick.body).toContain("provider not healthy: a");
  });

  it("answers 503 when an http provider cannot be looked up", async () => {
    const { port, gateway } = await start({ providers: { a: { url: "http://127.0.0.1:1" } } });
    gateway.registry.get("a")!.healthy = true;
    const res = await upgrade(port, "/v1/live?provider=a");
    expect(res.status).toBe(503);
    expect(res.body).toContain("could not reach provider");
  });

  it("refuses an unknown proxy name", async () => {
    const { port } = await start({ providers: { a: alive } });
    const res = await upgrade(port, "/v1/live?provider=a&proxy=missing");
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(res.status).toBeLessThan(500);
  });
});

describe("live view: profiles", () => {
  it("refuses a profile when profiles are not enabled", async () => {
    const { port } = await start({ providers: { a: alive } });
    const res = await upgrade(port, "/v1/live?provider=a&profile=alice");
    expect(res.status).toBe(400);
    expect(res.body).toContain("profiles are not enabled");
  });

  it("refuses a provider reserved for another profile unless opened read-only", async () => {
    const fake = fakeLifecycle();
    const { port } = await start({ providers: { a: { ...alive, profile: "bob" } }, lifecycle: fake.lifecycle });
    const res = await upgrade(port, "/v1/live?provider=a&profile=alice");
    expect(res.status).toBe(400);
    expect(JSON.parse(res.body).error).toContain('only serves profile "bob"');
    expect(fake.acquired).toEqual([]);

    await openViewer(port, "?provider=a&profile=alice&readOnly=1");
    expect(fake.readOnlyAcquired).toEqual(["alice"]);
  });

  it("maps a bad profile id to 400, a held lock to 409 and other failures to 500", async () => {
    const cases: Array<[Error, number]> = [
      [new LifecycleError("INVALID_ID", "bad id"), 400],
      [new LifecycleError("LOCK_HELD", "in use"), 409],
      [new Error("/secret/path exploded"), 500],
    ];
    for (const [err, status] of cases) {
      const { port } = await start({ providers: { a: alive }, lifecycle: fakeLifecycle(err).lifecycle });
      const res = await upgrade(port, "/v1/live?provider=a&profile=alice");
      expect(res.status).toBe(status);
      expect(res.body).not.toContain("/secret/path");
    }
  });

  it("releases the profile when the browser cannot be reached", async () => {
    const fake = fakeLifecycle();
    const { port } = await start({ providers: { a: alive }, lifecycle: fake.lifecycle });
    const viewer = await openViewer(port, "?provider=a&profile=alice");
    expect(fake.acquired).toEqual(["alice"]);
    expect(viewer.messages[0]).toMatchObject({ type: "error", code: "SETUP_FAILED" });
    expect(viewer.closeCode).toBe(1011);
    await new Promise((r) => setTimeout(r, 50));
    expect(fake.released).toEqual(["alice"]);
  });
});

describe.skipIf(!chromePath)("live view against a real Chrome", () => {
  let chrome: RealChrome;
  beforeAll(async () => {
    chrome = await startRealChrome({
      "/one": "<html><body><h1 id=t>one</h1><script>let n=0;setInterval(()=>{document.getElementById('t').textContent='one '+(n++)},100)</script></body></html>",
      "/two": "<html><body style='background:#00a'><h1>two</h1></body></html>",
    });
  }, 60_000);
  afterAll(async () => { await chrome?.stop(); });

  it("streams frames, reports navigations and ends cleanly when the viewer leaves", async () => {
    const { port } = await start({ providers: { a: { url: chrome.browserWsUrl } } });
    const ws = new WebSocket(`ws://127.0.0.1:${port}/v1/live?provider=a&quality=500&maxWidth=10`);
    const urls: string[] = [];
    const errors: unknown[] = [];
    let frames = 0;
    let firstFrameMeta: Record<string, unknown> | undefined;
    ws.on("message", (data, isBinary) => {
      if (isBinary) { frames++; return; }
      const msg = JSON.parse(String(data));
      if (msg.type === "url") urls.push(msg.url);
      if (msg.type === "error") errors.push(msg);
      if (msg.type === "frameMeta") firstFrameMeta ??= msg;
    });
    await new Promise<void>((resolve, reject) => { ws.once("open", () => resolve()); ws.once("error", reject); });

    ws.send(JSON.stringify({ type: "navigate", url: `${chrome.baseUrl}/one` }));
    await waitFor(() => urls.some((u) => u.endsWith("/one")) && frames > 0, 20_000);
    ws.send(JSON.stringify({ type: "navigate", url: `${chrome.baseUrl}/two` }));
    await waitFor(() => urls.some((u) => u.endsWith("/two")), 20_000);

    expect(errors).toEqual([]);
    expect(firstFrameMeta).toMatchObject({ type: "frameMeta" });
    expect(Number(firstFrameMeta!.deviceWidth)).toBeGreaterThanOrEqual(320);

    const closed = new Promise<number>((r) => ws.once("close", (code) => r(code)));
    ws.close(1000);
    expect(await closed).toBe(1000);
  }, 60_000);
});

async function waitFor(check: () => boolean, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("timed out waiting");
    await new Promise((r) => setTimeout(r, 50));
  }
}
