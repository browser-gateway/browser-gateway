import { afterEach, describe, expect, it } from "vitest";
import { createServer, type Server } from "node:http";
import { connect } from "node:net";
import pino from "pino";
import { Gateway } from "../../src/core/gateway.js";
import type { RelayOptions, RelayResult, RelayTransport } from "../../src/core/transport.js";
import { GatewayConfigSchema } from "../../src/core/types.js";
import { createWebSocketHandler } from "../../src/server/ws/upgrade.js";
import { LifecycleError, type AcquiredProfile, type ProfileLifecycle } from "../../src/server/profile/lifecycle.js";
import { reservePort } from "../helpers/harness.js";
import { ReconnectRegistry } from "../../src/core/proxy/reconnect.js";

const silent = pino({ level: "silent" });
const servers: Server[] = [];

afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => new Promise<void>((r) => { s.closeAllConnections(); s.close(() => r()); })));
});

class ScriptedTransport implements RelayTransport {
  readonly name = "scripted";
  readonly attempts: string[] = [];
  constructor(private readonly answer: (url: string) => RelayResult) {}
  async relay(opts: RelayOptions): Promise<RelayResult> {
    this.attempts.push(opts.upstreamUrl);
    const result = this.answer(opts.upstreamUrl);
    const socket = opts.client as { write(s: string): void; destroy(): void };
    if (result.connected) {
      socket.write("HTTP/1.1 101 Switching Protocols\r\n\r\n");
      opts.onUpgrade?.({ upstreamStatus: 101 });
      opts.onClose?.({ kind: "client-closed" });
      socket.destroy();
    }
    return result;
  }
}

function acquiredProfile(profileId: string, readOnly = false): AcquiredProfile {
  return { profileId, lockToken: null, readOnly, cookies: [], storage: {}, indexeddb: [], isExisting: false };
}

interface FakeLifecycle {
  lifecycle: ProfileLifecycle;
  released: string[];
  injected: string[];
  committed: string[];
  acquireCalls: number;
}

function fakeLifecycle(acquire: (call: number) => Promise<AcquiredProfile>, injectFails = false): FakeLifecycle {
  const fake: FakeLifecycle = {
    lifecycle: undefined as unknown as ProfileLifecycle, released: [], injected: [], committed: [], acquireCalls: 0,
  };
  const next = () => acquire(++fake.acquireCalls);
  fake.lifecycle = {
    acquire: next,
    acquireReadOnly: next,
    release: async (a: AcquiredProfile) => { fake.released.push(a.profileId); },
    commit: async (a: AcquiredProfile) => { fake.committed.push(a.profileId); },
    commitCaptured: async () => {},
    inject: async (_a: AcquiredProfile, url: string) => {
      fake.injected.push(url);
      if (injectFails) throw new Error("inject refused");
    },
  } as unknown as ProfileLifecycle;
  return fake;
}

async function start(opts: {
  providers: Record<string, unknown>;
  transport?: RelayTransport;
  lifecycle?: ProfileLifecycle;
  reconnect?: ReconnectRegistry;
}): Promise<{ port: number; gateway: Gateway }> {
  const config = GatewayConfigSchema.parse({ providers: opts.providers });
  const gateway = new Gateway(config, silent);
  const handler = createWebSocketHandler(gateway, silent, undefined, opts.reconnect, opts.lifecycle, opts.transport);
  const server = createServer();
  server.on("upgrade", handler.handleUpgrade);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  servers.push(server);
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("no address");
  return { port: addr.port, gateway };
}

function upgrade(port: number, path: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const sock = connect(port, "127.0.0.1", () => {
      sock.write([
        `GET ${path} HTTP/1.1`,
        `Host: 127.0.0.1:${port}`,
        "Upgrade: websocket",
        "Connection: Upgrade",
        "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==",
        "Sec-WebSocket-Version: 13",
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

const rejectAll = (): RelayResult => ({ connected: false, reason: { kind: "upstream-rejected", status: 500, body: "boom" } });

describe("WebSocket upgrade routing", () => {
  it("answers 404 for a path that is not a browser endpoint", async () => {
    const { port } = await start({ providers: { a: { url: "ws://127.0.0.1:1" } } });
    expect((await upgrade(port, "/v1/elsewhere")).status).toBe(404);
  });

  it("answers 503 while the gateway is shutting down", async () => {
    const transport = new ScriptedTransport(() => ({ connected: true }));
    const { port, gateway } = await start({ providers: { a: { url: "ws://127.0.0.1:1" } }, transport });
    void gateway.gracefulShutdown(10);
    const res = await upgrade(port, "/v1/connect");
    expect(res.status).toBe(503);
    expect(res.body).toContain("shutting down");
    expect(transport.attempts).toHaveLength(0);
  });

  it("refuses a profile request when profiles are not enabled", async () => {
    const { port } = await start({ providers: { a: { url: "ws://127.0.0.1:1" } } });
    const res = await upgrade(port, "/v1/connect?profile=alice");
    expect(res.status).toBe(400);
    expect(res.body).toContain("profiles are not enabled");
  });

  it("names the configured providers when the pinned one does not exist", async () => {
    const { port } = await start({ providers: { a: { url: "ws://127.0.0.1:1" }, b: { url: "ws://127.0.0.1:2" } } });
    const res = await upgrade(port, "/v1/connect?provider=missing");
    expect(res.status).toBe(400);
    expect(JSON.parse(res.body).availableProviders).toEqual(["a", "b"]);
  });

  it("falls through to the next provider when the first rejects the connection", async () => {
    const transport = new ScriptedTransport((url) => url.includes(":1/") || url.endsWith(":1") ? rejectAll() : { connected: true });
    const { port, gateway } = await start({
      providers: { a: { url: "ws://127.0.0.1:1", priority: 1 }, b: { url: "ws://127.0.0.1:2", priority: 2 } },
      transport,
    });
    expect((await upgrade(port, "/v1/connect")).status).toBe(101);
    expect(transport.attempts[0]).toContain(":1");
    expect(transport.attempts.at(-1)).toContain(":2");
    expect(gateway.registry.get("a")!.lastFailure).not.toBeNull();
  });

  it("answers 503 naming the pinned provider when it cannot connect, without trying others", async () => {
    const transport = new ScriptedTransport(rejectAll);
    const { port } = await start({
      providers: { a: { url: "ws://127.0.0.1:1" }, b: { url: "ws://127.0.0.1:2" } },
      transport,
    });
    const res = await upgrade(port, "/v1/connect?provider=a");
    expect(res.status).toBe(503);
    expect(res.body).toContain("Provider 'a' unavailable");
    expect(transport.attempts.every((u) => u.includes(":1"))).toBe(true);
  });

  it("answers 503 when every provider rejects the connection", async () => {
    const transport = new ScriptedTransport(rejectAll);
    const { port } = await start({ providers: { a: { url: "ws://127.0.0.1:1" } }, transport });
    const res = await upgrade(port, "/v1/connect");
    expect(res.status).toBe(503);
    expect(res.body).toContain("All providers unavailable");
  });

  it("resolves an http provider address once and reuses it for the next session", async () => {
    let lookups = 0;
    const discovery = createServer((_req, res) => {
      lookups++;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ webSocketDebuggerUrl: "ws://127.0.0.1:7/devtools/browser/x" }));
    });
    await new Promise<void>((r) => discovery.listen(0, "127.0.0.1", r));
    servers.push(discovery);
    const { port: dport } = discovery.address() as { port: number };
    const transport = new ScriptedTransport(() => ({ connected: true }));
    const { port, gateway } = await start({ providers: { a: { url: `http://127.0.0.1:${dport}` } }, transport });
    await gateway.registry.awaitProbe("a", 5_000);
    const before = lookups;

    expect((await upgrade(port, "/v1/connect")).status).toBe(101);
    expect((await upgrade(port, "/v1/connect")).status).toBe(101);
    expect(lookups - before).toBe(1);
    const expected = `ws://127.0.0.1:${dport}/devtools/browser/x`;
    expect(transport.attempts).toEqual([expected, expected]);
  });
});

describe("WebSocket upgrade profile acquisition", () => {
  const unreachable = async () => ({ a: { url: `ws://127.0.0.1:${await reservePort()}` } });

  it("answers 400 for an invalid profile id", async () => {
    const fake = fakeLifecycle(async () => { throw new LifecycleError("INVALID_ID", "bad profile id"); });
    const { port } = await start({ providers: await unreachable(), lifecycle: fake.lifecycle });
    const res = await upgrade(port, "/v1/connect?profile=x");
    expect(res.status).toBe(400);
    expect(res.body).toContain("bad profile id");
  });

  it("answers 400 for an invalid read-only profile id", async () => {
    const fake = fakeLifecycle(async () => { throw new LifecycleError("INVALID_ID", "bad profile id"); });
    const { port } = await start({ providers: await unreachable(), lifecycle: fake.lifecycle });
    expect((await upgrade(port, "/v1/connect?profile=x&readOnly=1")).status).toBe(400);
  });

  it("answers 500 without detail when a read-only load fails unexpectedly", async () => {
    const fake = fakeLifecycle(async () => { throw new Error("disk exploded at /secret/path"); });
    const { port } = await start({ providers: await unreachable(), lifecycle: fake.lifecycle });
    const res = await upgrade(port, "/v1/connect?profile=x&readOnly=1");
    expect(res.status).toBe(500);
    expect(res.body).not.toContain("/secret/path");
  });

  it.each([
    ["a store failure", () => new LifecycleError("DECRYPT_FAILED", "key mismatch at /secret/path")],
    ["an unexpected error", () => new Error("disk exploded at /secret/path")],
  ])("answers 500 without detail on %s while locking a profile", async (_label, error) => {
    const fake = fakeLifecycle(async () => { throw error(); });
    const { port } = await start({ providers: await unreachable(), lifecycle: fake.lifecycle });
    const res = await upgrade(port, "/v1/connect?profile=x");
    expect(res.status).toBe(500);
    expect(res.body).not.toContain("/secret/path");
  });

  it("waits for a held profile lock to clear, then releases the profile when no provider connects", async () => {
    const fake = fakeLifecycle(async (call) => {
      if (call === 1) throw new LifecycleError("LOCK_HELD", "profile in use");
      return acquiredProfile("alice");
    });
    const { port } = await start({ providers: await unreachable(), lifecycle: fake.lifecycle });
    const res = await upgrade(port, "/v1/connect?profile=alice");
    expect(fake.acquireCalls).toBe(2);
    expect(res.status).toBe(503);
    expect(fake.released).toEqual(["alice"]);
  });
});

describe("WebSocket upgrade reconnect with a profile", () => {
  async function parkedOn(fake: FakeLifecycle) {
    const reconnect = new ReconnectRegistry();
    const transport = new ScriptedTransport(() => ({ connected: true }));
    const { port } = await start({
      providers: { a: { url: "ws://127.0.0.1:1" } },
      transport,
      lifecycle: fake.lifecycle,
      reconnect,
    });
    reconnect.park("s-1", "a", "ws://127.0.0.1:1", Date.now(), 0);
    return { port, transport };
  }

  it("loads the profile into the same browser and saves it when the session ends", async () => {
    const fake = fakeLifecycle(async () => acquiredProfile("alice"));
    const { port, transport } = await parkedOn(fake);
    expect((await upgrade(port, "/v1/connect?profile=alice&sessionId=s-1")).status).toBe(101);
    expect(fake.injected).toEqual(["ws://127.0.0.1:1"]);
    expect(transport.attempts).toEqual(["ws://127.0.0.1:1/"]);
    expect(fake.committed).toEqual(["alice"]);
    expect(fake.released).toEqual([]);
  });

  it("releases a read-only profile without saving it when the session ends", async () => {
    const fake = fakeLifecycle(async () => acquiredProfile("alice", true));
    const { port } = await parkedOn(fake);
    expect((await upgrade(port, "/v1/connect?profile=alice&readOnly=1&sessionId=s-1")).status).toBe(101);
    expect(fake.committed).toEqual([]);
    expect(fake.released).toEqual(["alice"]);
  });

  it("does not connect the client when loading the profile fails, and releases it", async () => {
    const fake = fakeLifecycle(async () => acquiredProfile("alice"), true);
    const { port, transport } = await parkedOn(fake);
    const res = await upgrade(port, "/v1/connect?profile=alice&sessionId=s-1");
    expect(res.status).not.toBe(101);
    expect(transport.attempts).toEqual([]);
    expect(fake.committed).toEqual([]);
    expect(fake.released).toEqual(["alice"]);
  });
});
