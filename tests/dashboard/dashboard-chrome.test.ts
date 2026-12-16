import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium, type Browser, type Page } from "playwright-core";
import { chromePath, startRealChrome, type RealChrome } from "../helpers/real-chrome.js";
import { CLI_ENTRY, reservePort, runToken, waitForOwnGateway, waitUntil } from "../helpers/harness.js";

const dashboardBuilt = existsSync(join("web", "dist", "index.html")) && existsSync(CLI_ENTRY);

const PAGES = [
  { path: "/", heading: "Overview" },
  { path: "/providers/", heading: "Providers" },
  { path: "/proxies/", heading: "Proxies" },
  { path: "/sessions/", heading: "Sessions" },
  { path: "/profiles/", heading: "Profiles" },
  { path: "/playground/", heading: "Playground" },
  { path: "/api/", heading: "REST API" },
  { path: "/webhooks/", heading: "Webhooks" },
  { path: "/logs/", heading: "Logs" },
  { path: "/settings/", heading: "Settings" },
  { path: "/config/", heading: "Config" },
];

describe.skipIf(!dashboardBuilt || !chromePath)("dashboard in a real browser", () => {
  const providerId = `chrome-${runToken()}`;
  let chrome: RealChrome;
  let gateway: ChildProcess;
  let browser: Browser;
  let base: string;
  let dir: string;
  let configPath: string;

  beforeAll(async () => {
    chrome = await startRealChrome({
      "/still": "<html><body style='font:32px sans-serif;padding:40px'><h1>Still page</h1></body></html>",
    });
    dir = mkdtempSync(join(tmpdir(), "bg-dashboard-"));
    configPath = join(dir, "gateway.yml");
    const port = await reservePort();
    writeFileSync(configPath, `gateway:\n  port: ${port}\nproviders:\n  ${providerId}:\n    url: ${chrome.browserWsUrl}\n`);
    gateway = spawn(process.execPath, [CLI_ENTRY, "serve", "--config", configPath], {
      env: { ...process.env, PORT: String(port), BG_TOKEN: "" },
      stdio: "ignore",
    });
    await waitForOwnGateway(port, gateway, providerId);
    base = `http://127.0.0.1:${port}/web`;
    browser = await chromium.launch({ executablePath: chromePath!, headless: true });
  }, 90_000);

  afterAll(async () => {
    await browser?.close();
    gateway?.kill("SIGTERM");
    await chrome?.stop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  async function open(path: string): Promise<{ page: Page; problems: string[] }> {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    const problems: string[] = [];
    page.on("console", (m) => { if (m.type() === "error" || m.type() === "warning") problems.push(`${m.type()}: ${m.text()}`); });
    page.on("pageerror", (e) => problems.push(`pageerror: ${e.message}`));
    await page.goto(`${base}${path}`, { waitUntil: "networkidle" });
    return { page, problems };
  }

  it.each(PAGES)("opens $path with its heading and no browser errors", async ({ path, heading }) => {
    const { page, problems } = await open(path);
    await page.getByRole("heading", { level: 1, name: heading }).waitFor({ state: "visible", timeout: 15_000 });
    await page.waitForTimeout(500);
    expect(problems).toEqual([]);
    await page.close();
  }, 30_000);

  it("lists the configured provider and adds a new one through the dialog", async () => {
    const { page, problems } = await open("/providers/");
    await page.getByText(providerId).first().waitFor({ state: "visible", timeout: 15_000 });

    await page.getByRole("button", { name: "Add provider" }).first().click();
    const dialog = page.getByRole("dialog");
    await dialog.locator("#prov-name").fill("second");
    await dialog.locator("#prov-url").fill("ws://127.0.0.1:9/devtools/browser/x");
    await dialog.getByRole("button", { name: "Add provider" }).click();
    await dialog.waitFor({ state: "hidden", timeout: 15_000 });
    await page.getByText("second").first().waitFor({ state: "visible", timeout: 15_000 });

    const api = (await (await fetch(`${base.replace("/web", "")}/v1/providers`)).json()) as { providers: Array<{ id: string }> };
    expect(api.providers.map((p) => p.id)).toContain("second");
    expect(readFileSync(configPath, "utf8")).toContain("second:");
    expect(problems).toEqual([]);
    await page.close();
  }, 60_000);

  it("shows a still page in the playground", async () => {
    const { page, problems } = await open("/playground/");
    await page.getByRole("region", { name: "Session setup" }).getByRole("button", { name: "Start session" }).click();
    const address = page.locator("#playground-address");
    await waitUntil(() => address.isEnabled(), "control to enable", 20_000);
    await address.fill(`${chrome.baseUrl}/still`);
    await address.press("Enter");

    await waitUntil(async () => (await darkPixels(page)) > 200, "the still page to appear in the viewer", 20_000);

    await page.getByRole("button", { name: "Stop session" }).click();
    await waitUntil(() => page.getByRole("region", { name: "Session setup" }).getByRole("button", { name: "Start session" }).isEnabled(), "control to enable", 20_000);
    expect(problems).toEqual([]);
    await page.close();

  }, 90_000);

  it("shows a running automation session and keeps it in the history after it ends", async () => {
    const client = await chromium.connectOverCDP(`${base.replace("http", "ws").replace("/web", "")}/v1/connect`);
    const { page, problems } = await open("/sessions/");
    await page.getByText(providerId).first().waitFor({ state: "visible", timeout: 15_000 });
    await page.getByText("No sessions are running.").waitFor({ state: "hidden", timeout: 15_000 });

    await client.close();
    await page.getByText("No sessions are running.").waitFor({ state: "visible", timeout: 20_000 });
    await page.getByText(providerId).first().waitFor({ state: "visible", timeout: 15_000 });
    expect(problems).toEqual([]);
    await page.close();
  }, 60_000);
});

async function darkPixels(page: Page): Promise<number> {
  return page.evaluate(() => {
    const canvas = document.querySelector("canvas");
    if (!canvas || canvas.width === 0) return 0;
    const copy = document.createElement("canvas");
    copy.width = canvas.width;
    copy.height = canvas.height;
    const ctx = copy.getContext("2d", { willReadFrequently: true })!;
    ctx.drawImage(canvas, 0, 0);
    const data = ctx.getImageData(0, 0, copy.width, copy.height).data;
    let dark = 0;
    for (let i = 0; i < data.length; i += 4) if (data[i + 3] > 0 && data[i] < 100 && data[i + 1] < 100 && data[i + 2] < 100) dark++;
    return dark;
  });
}
