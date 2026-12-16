import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WebSocketServer, type WebSocket as ServerSocket } from "ws";
import type { AddressInfo } from "node:net";
import { LiveClient, eventModifiers, mouseButton, type LiveClientEvents } from "../../src/live-client/client.js";
import { ClientMessageSchema } from "../../src/live-client/protocol.js";

let wss: WebSocketServer;
let base: string;
let serverSide: Promise<{ socket: ServerSocket; url: string }>;
let decodeDelayMs = 0;
let failDecode = false;

beforeEach(async () => {
  wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  await new Promise<void>((r) => wss.once("listening", () => r()));
  base = `ws://127.0.0.1:${(wss.address() as AddressInfo).port}`;
  serverSide = new Promise((resolve) => wss.once("connection", (socket, req) => resolve({ socket, url: req.url ?? "" })));
  decodeDelayMs = 0;
  failDecode = false;
  vi.stubGlobal("createImageBitmap", async (blob: Blob) => {
    if (failDecode) throw new Error("bad image");
    if (decodeDelayMs) await new Promise((r) => setTimeout(r, decodeDelayMs));
    const bytes = new Uint8Array(await blob.arrayBuffer());
    return { width: 100 + bytes[0], height: 50, tag: bytes[0] };
  });
});

afterEach(async () => {
  vi.unstubAllGlobals();
  for (const c of wss.clients) c.terminate();
  await new Promise<void>((r) => wss.close(() => r()));
});

function listeners(): LiveClientEvents & { [k: string]: ReturnType<typeof vi.fn> } {
  return {
    onFrame: vi.fn(),
    onUrl: vi.fn(),
    onError: vi.fn(),
    onClose: vi.fn(),
    onOpen: vi.fn(),
    onExpiring: vi.fn(),
    onExpired: vi.fn(),
    onRefresh: vi.fn(),
    onNavError: vi.fn(),
  };
}

async function until(check: () => boolean, ms = 3000): Promise<void> {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 10));
  }
}

async function connected(opts: Partial<Parameters<LiveClient["connect"]>[0]> = {}) {
  const l = listeners();
  const client = new LiveClient(l);
  client.connect({ wsBase: base, provider: "a", ...opts });
  const server = await serverSide;
  await until(() => l.onOpen.mock.calls.length > 0);
  const received: unknown[] = [];
  server.socket.on("message", (d) => received.push(JSON.parse(String(d))));
  return { client, l, server, received };
}

describe("LiveClient connection", () => {
  it("builds the live URL with the provider, profile, proxy, token and tuning", async () => {
    const { server } = await connected({
      profile: "alice", readOnly: true, proxy: "home", token: "tok",
      format: "png", quality: 70, maxWidth: 800, maxHeight: 600, everyNthFrame: 2, keepAliveSeconds: 120,
    });
    const url = new URL(server.url, "ws://x");
    expect(url.pathname).toBe("/v1/live");
    expect(Object.fromEntries(url.searchParams)).toEqual({
      provider: "a", profile: "alice", readOnly: "1", proxy: "home", key: "tok", token: "tok",
      format: "png", quality: "70", maxWidth: "800", maxHeight: "600", everyNthFrame: "2", keepAlive: "120",
    });
  });

  it("sends only the provider when nothing else is set", async () => {
    const { server } = await connected();
    expect(new URL(server.url, "ws://x").search).toBe("?provider=a");
  });

  it("refuses a second connect on the same client", async () => {
    const { client } = await connected();
    expect(() => client.connect({ wsBase: base, provider: "a" })).toThrow("already connected");
  });

  it("reports the server closing once, with its code and reason", async () => {
    const { client, l, server } = await connected();
    server.socket.close(1011, "setup failed");
    await until(() => l.onClose.mock.calls.length > 0);
    expect(l.onClose).toHaveBeenCalledWith({ code: 1011, reason: "setup failed" });
    expect(client.isOpen()).toBe(false);
  });

  it("stays quiet after the user closes it", async () => {
    const { client, l, server } = await connected();
    client.close();
    client.close();
    server.socket.send(JSON.stringify({ type: "url", url: "https://late.example/" }));
    await new Promise((r) => setTimeout(r, 100));
    expect(l.onUrl).not.toHaveBeenCalled();
    expect(l.onClose).not.toHaveBeenCalled();
    expect(client.isOpen()).toBe(false);
  });
});

describe("LiveClient messages from the gateway", () => {
  it("passes each control message to its listener and ignores junk", async () => {
    const { l, server } = await connected();
    const send = (m: unknown) => server.socket.send(typeof m === "string" ? m : JSON.stringify(m));
    send("not json");
    send({ type: "url" });
    send({ type: "url", url: "https://a.example/" });
    send({ type: "error", code: "PROFILE_RESIDUE", message: "held" });
    send({ type: "error" });
    send({ type: "expiring", secondsRemaining: 30 });
    send({ type: "refresh", state: "started" });
    send({ type: "refresh", state: "bogus" });
    send({ type: "navError", url: "https://blocked.example/", reason: "blocked" });
    send({ type: "navError", url: "https://down.example/", reason: 5 });
    send({ type: "expired" });
    await until(() => l.onExpired.mock.calls.length > 0);

    expect(l.onUrl.mock.calls).toEqual([["https://a.example/"]]);
    expect(l.onError.mock.calls).toEqual([["PROFILE_RESIDUE", "held"], ["UNKNOWN", ""]]);
    expect(l.onExpiring).toHaveBeenCalledWith(30);
    expect(l.onRefresh.mock.calls).toEqual([["started"]]);
    expect(l.onNavError.mock.calls).toEqual([["https://blocked.example/", "blocked"], ["https://down.example/", undefined]]);
  });

  it("sizes a frame from the image until the gateway sends frame details", async () => {
    const { client, l, server } = await connected();
    server.socket.send(Buffer.from([1]));
    await until(() => l.onFrame.mock.calls.length === 1);
    expect(l.onFrame.mock.calls[0][1]).toEqual({ deviceWidth: 101, deviceHeight: 50, scrollX: 0, scrollY: 0 });

    server.socket.send(JSON.stringify({ type: "frameMeta", deviceWidth: 1280, deviceHeight: 720, scrollY: 40 }));
    server.socket.send(Buffer.from([2]));
    await until(() => l.onFrame.mock.calls.length === 2);
    expect(l.onFrame.mock.calls[1][1]).toEqual({ deviceWidth: 1280, deviceHeight: 720, scrollX: 0, scrollY: 40 });
    expect(client.getMeta()).toEqual({ deviceWidth: 1280, deviceHeight: 720, scrollX: 0, scrollY: 40 });
  });

  it("skips stale frames while a slow one is decoding and always shows the newest", async () => {
    decodeDelayMs = 150;
    const { l, server } = await connected();
    for (const tag of [1, 2, 3, 4]) server.socket.send(Buffer.from([tag]));
    await until(() => l.onFrame.mock.calls.some((c) => (c[0] as { tag: number }).tag === 4));
    const shown = l.onFrame.mock.calls.map((c) => (c[0] as { tag: number }).tag);
    expect(shown[0]).toBe(1);
    expect(shown.at(-1)).toBe(4);
    expect(shown.length).toBeLessThan(4);
  });

  it("keeps streaming after one frame fails to decode", async () => {
    const { l, server } = await connected();
    failDecode = true;
    server.socket.send(Buffer.from([1]));
    await new Promise((r) => setTimeout(r, 50));
    failDecode = false;
    server.socket.send(Buffer.from([2]));
    await until(() => l.onFrame.mock.calls.length === 1);
    expect((l.onFrame.mock.calls[0][0] as { tag: number }).tag).toBe(2);
  });
});

describe("LiveClient input sent to the gateway", () => {
  it("sends mouse, key, paste, navigation and viewport messages the gateway accepts", async () => {
    const { client, received } = await connected();
    client.sendMouse({ kind: "press", x: 10, y: 20, button: "left", clickCount: 1 });
    client.sendKey({ kind: "char", text: "a" });
    client.sendPaste("hello");
    client.sendPaste("");
    client.navigate("https://example.org/");
    client.navAction("back");
    client.setViewport(800, 600);
    await until(() => received.length === 6);

    expect(received).toEqual([
      { type: "mouse", event: { kind: "press", x: 10, y: 20, button: "left", clickCount: 1 } },
      { type: "key", event: { kind: "char", text: "a" } },
      { type: "paste", text: "hello" },
      { type: "navigate", url: "https://example.org/" },
      { type: "navigate", action: "back" },
      { type: "setViewport", width: 800, height: 600 },
    ]);
    for (const msg of received) expect(ClientMessageSchema.safeParse(msg).success).toBe(true);
  });

  it("cuts a paste to 64,000 characters", async () => {
    const { client, received } = await connected();
    client.sendPaste("x".repeat(70_000));
    await until(() => received.length === 1);
    expect((received[0] as { text: string }).text).toHaveLength(64_000);
  });

  it("drops input sent before the connection opens or after it closes", async () => {
    const l = listeners();
    const client = new LiveClient(l);
    client.navigate("https://early.example/");
    client.connect({ wsBase: base, provider: "a" });
    client.navigate("https://too-early.example/");
    const server = await serverSide;
    const received: unknown[] = [];
    server.socket.on("message", (d) => received.push(JSON.parse(String(d))));
    await until(() => l.onOpen.mock.calls.length > 0);
    client.close();
    client.navigate("https://late.example/");
    await new Promise((r) => setTimeout(r, 100));
    expect(received).toEqual([]);
  });
});

describe("LiveClient helpers", () => {
  it("builds the modifier mask from a key or mouse event", () => {
    const e = (o: Partial<KeyboardEvent>) => ({ altKey: false, ctrlKey: false, metaKey: false, shiftKey: false, ...o }) as KeyboardEvent;
    expect(eventModifiers(e({}))).toBe(0);
    expect(eventModifiers(e({ altKey: true }))).toBe(1);
    expect(eventModifiers(e({ ctrlKey: true }))).toBe(2);
    expect(eventModifiers(e({ metaKey: true }))).toBe(4);
    expect(eventModifiers(e({ shiftKey: true }))).toBe(8);
    expect(eventModifiers(e({ altKey: true, ctrlKey: true, metaKey: true, shiftKey: true }))).toBe(15);
  });

  it("maps mouse buttons", () => {
    expect(mouseButton(0)).toBe("left");
    expect(mouseButton(1)).toBe("middle");
    expect(mouseButton(2)).toBe("right");
    expect(mouseButton(7)).toBe("left");
  });

  it("caps click counts at a triple click and rejects bad input", () => {
    const click = ClientMessageSchema.parse({ type: "mouse", event: { kind: "press", x: 1, y: 1, clickCount: 9 } });
    expect(click.type === "mouse" && click.event.clickCount).toBe(3);
    expect(ClientMessageSchema.safeParse({ type: "mouse", event: { kind: "press", x: -1, y: 1 } }).success).toBe(false);
    expect(ClientMessageSchema.safeParse({ type: "setViewport", width: 50, height: 600 }).success).toBe(false);
    expect(ClientMessageSchema.safeParse({ type: "paste", text: "x".repeat(64_001) }).success).toBe(false);
    expect(ClientMessageSchema.safeParse({ type: "navigate", url: "not a url" }).success).toBe(false);
  });
});
