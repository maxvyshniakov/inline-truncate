// What the browser checks share: scripts/a11y/check.mjs, scripts/a11y/pointer.mjs
// and scripts/highlight/check.mjs. scripts/perf/run.mjs keeps its own copy, since
// the source of its harness is part of the method digest its baselines carry.
import fs from "node:fs";
import { createServer } from "vite";
import { chromium, firefox, webkit } from "playwright";

if (process.env.TMPDIR && process.env.TMPDIR.length > 60) process.env.TMPDIR = "/tmp";

export const browserName = process.argv.find((arg) => arg.startsWith("--browser="))?.slice(10) ?? "chromium";

const stableFirefox = process.env.FIREFOX_PATH
  ?? { darwin: "/Applications/Firefox.app/Contents/MacOS/firefox", linux: "/snap/bin/firefox" }[process.platform];
/** The stable Firefox that Playwright's moz-firefox channel launches, when installed (not on ubuntu-latest CI). */
export const systemFirefox = stableFirefox && fs.existsSync(stableFirefox) ? stableFirefox : undefined;

export function createHarnessServer() {
  return createServer({
    configFile: false,
    root: process.cwd(),
    logLevel: "error",
    server: { port: 0, host: "127.0.0.1", hmr: false, watch: null },
  });
}

export function launchBrowser() {
  const launcher = { chromium, firefox, webkit }[browserName];
  if (!launcher) throw new Error(`Unsupported browser ${browserName}`);
  return launcher.launch({ headless: true, ...(browserName === "firefox" && systemFirefox ? { channel: "moz-firefox" } : {}) });
}
