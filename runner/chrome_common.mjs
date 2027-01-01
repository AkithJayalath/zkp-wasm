// Shared browser launcher for the browser runners (bench, check, micro, security).
// A fresh browser per call, so every configuration starts cold.
//
// BROWSER=chrome (default): Google Chrome through Playwright.
//   HEADFUL=1 shows the window; BROWSER_CHANNEL=chromium uses Playwright's Chromium
//   instead of Google Chrome; CHROME_PATH=/path/to/chrome uses that binary.
// BROWSER=firefox: Mozilla's release build of Firefox through Puppeteer (WebDriver BiDi),
//   so the measured browser is the same Firefox users run, not a patched automation build.
//   FIREFOX_PATH=/path/to/firefox uses that binary; otherwise the newest build installed by
//   `npx @puppeteer/browsers install firefox@stable --path tools/browsers` is used.
//   Chrome command-line flags do not apply. The wide-arithmetic instructions are on by
//   default since Firefox 155; { wide: false } turns them off (pref
//   javascript.options.wasm_wide_arithmetic) for the deployment check.
// Both: NO_ISOLATION=1 serves without COOP/COEP (troubleshooting / deployment check only).
import fs from "node:fs";
import path from "node:path";
import { startServer } from "../web/server.mjs";
import { ROOT, BROWSER } from "./common.mjs";

export { BROWSER };

export async function runPage(params, { flags = [], wide } = {}) {
  const PORT = Number(process.env.PORT || 8123);
  const isolate = process.env.NO_ISOLATION !== "1";
  const server = await startServer({ port: PORT, isolate });
  const url = `http://127.0.0.1:${PORT}/web/bench.html?` + new URLSearchParams(params);
  try {
    return BROWSER === "firefox"
      ? await runFirefox(url, { wide: wide ?? (flags.some((f) => /wide/.test(f)) ? true : undefined) })
      : await runChrome(url, { flags });
  } finally {
    server.close();
  }
}

async function runChrome(url, { flags }) {
  const { chromium } = await import("playwright");
  const channel = process.env.BROWSER_CHANNEL || "chrome";
  const browser = await chromium.launch({
    ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : { channel }),
    headless: process.env.HEADFUL !== "1",
    args: flags,
  });
  const browserName = `${process.env.CHROME_PATH ? "custom" : channel} ${browser.version()}`;
  try {
    const page = await (await browser.newContext()).newPage();
    page.on("console", (m) => console.log(`[chrome] ${m.text()}`));
    const crashed = new Promise((_, reject) => page.on("crash", () => reject(new Error("browser tab crashed (out of memory?)"))));
    crashed.catch(() => {});
    await page.goto(url);
    await Promise.race([
      page.waitForFunction(() => window.__benchDone || window.__benchError, null, { timeout: 0, polling: 1000 }),
      crashed,
    ]);
    const res = await page.evaluate(() => ({ error: window.__benchError, results: window.__benchResults }));
    if (res.error) throw new Error(res.error);
    return { ...res.results, browser: browserName, flags };
  } finally {
    await browser.close().catch(() => {});
  }
}

// Newest Firefox under tools/browsers/firefox/ (the @puppeteer/browsers layout:
// tools/browsers/firefox/linux-<version>/firefox/firefox), unless FIREFOX_PATH is set.
export function firefoxPath() {
  if (process.env.FIREFOX_PATH) return process.env.FIREFOX_PATH;
  const base = path.join(ROOT, "tools/browsers/firefox");
  const found = (fs.existsSync(base) ? fs.readdirSync(base) : [])
    .map((d) => ({ d, exe: path.join(base, d, "firefox", "firefox"), v: (d.match(/(\d+(?:\.\d+)*)/) || [, "0"])[1] }))
    .filter((x) => fs.existsSync(x.exe))
    .sort((a, b) => cmpVersion(b.v, a.v));
  if (!found.length) {
    throw new Error("Firefox not found. Install it with: npx @puppeteer/browsers install firefox@stable --path tools/browsers  (or set FIREFOX_PATH)");
  }
  return found[0].exe;
}

function cmpVersion(a, b) {
  const x = a.split(".").map(Number), y = b.split(".").map(Number);
  for (let i = 0; i < Math.max(x.length, y.length); i++) if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) - (y[i] || 0);
  return 0;
}

async function runFirefox(url, { wide }) {
  const { default: puppeteer } = await import("puppeteer-core");
  const prefs = {};
  if (wide !== undefined) prefs["javascript.options.wasm_wide_arithmetic"] = wide;
  const browser = await puppeteer.launch({
    browser: "firefox",
    executablePath: firefoxPath(),
    headless: process.env.HEADFUL !== "1",
    extraPrefsFirefox: prefs,
    protocolTimeout: 30 * 60 * 1000, // reading back a large result set can take a while
  });
  const version = (await browser.version()).replace(/^firefox\//i, "");
  const settings = Object.entries(prefs).map(([k, v]) => `${k}=${v}`);
  let gone = null;
  browser.on("disconnected", () => { gone = gone || new Error("Firefox closed or crashed (out of memory?)"); });
  try {
    const page = await browser.newPage();
    page.on("console", (m) => console.log(`[firefox] ${m.text()}`));
    page.on("pageerror", (e) => console.log(`PAGE ERROR (firefox): ${e.message}`));
    await page.goto(url, { waitUntil: "load", timeout: 120_000 });
    // Short polls instead of one long waitForFunction: no single protocol call stays open
    // for the length of a benchmark (some runs take hours).
    for (;;) {
      if (gone) throw gone;
      const state = await page.evaluate(() => (window.__benchError ? "error" : window.__benchDone ? "done" : ""));
      if (state) break;
      await new Promise((r) => setTimeout(r, 1000));
    }
    const res = await page.evaluate(() => ({ error: window.__benchError, results: window.__benchResults }));
    if (res.error) throw new Error(res.error);
    return { ...res.results, browser: `firefox ${version}`, flags: settings };
  } finally {
    await browser.close().catch(() => {});
  }
}
