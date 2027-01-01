import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { runScript } from "./all.mjs";

const ALL_MODULE_URL = new URL("./all.mjs", import.meta.url).href;
// Only stops a hung test; nothing waits for it.
const HANG_LIMIT = { timeout: 30_000 };

/**
 * A script that never exits and starts a second process that never exits. Each
 * holds a connection to the test: opening it says the process runs, and the
 * kernel closes it when the process dies.
 */
async function hangingScript(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "a11y-group-"));
  const connections = [];
  const closed = [];
  let signalStarted;
  const started = new Promise((resolve) => {
    signalStarted = resolve;
  });
  const server = net.createServer((socket) => {
    // A killed process may reset its connection.
    socket.on("error", () => {});
    socket.resume();
    connections.push(socket);
    closed.push(new Promise((resolve) => {
      socket.on("close", resolve);
    }));
    if (connections.length === 2) signalStarted();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");

  const file = path.join(directory, "hang.mjs");
  fs.writeFileSync(
    file,
    `
import { spawn } from "node:child_process";
import net from "node:net";
// The process dies with its connection, so a failed test leaves none behind.
net.connect(${server.address().port}, "127.0.0.1").on("close", () => process.exit());
if (!process.argv.includes("grandchild")) spawn(process.execPath, [process.argv[1], "grandchild"], { stdio: "ignore" });
`,
  );
  t.after(() => {
    for (const socket of connections) socket.destroy();
    server.close();
    fs.rmSync(directory, { recursive: true, force: true });
  });
  return {
    directory,
    file,
    started,
    openConnections: () => connections.filter((socket) => !socket.destroyed).length,
    bothDead: () => Promise.all(closed),
  };
}

test("runScript resolves false when spawn emits an error", async () => {
  const ok = await runScript("/nonexistent/binary/for-a11y-all-test", [], { timeoutMs: 2000 });
  assert.equal(ok, false);
});

test("runScript kills the detached process group on timeout", HANG_LIMIT, async (t) => {
  const script = await hangingScript(t);
  // The limit passes only after both processes run, however slowly they start.
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const result = runScript(process.execPath, [script.file], { timeoutMs: 250 });
  await script.started;
  t.mock.timers.tick(249);
  assert.equal(script.openConnections(), 2);
  t.mock.timers.tick(1);
  assert.equal(await result, false);
  await script.bothDead();
});

test("runAll forwards SIGTERM to the detached child process group and exits", HANG_LIMIT, async (t) => {
  const script = await hangingScript(t);
  const runnerScript = path.join(script.directory, "runner.mjs");
  fs.writeFileSync(
    runnerScript,
    `
import { runAll } from ${JSON.stringify(ALL_MODULE_URL)};
await runAll({ engines: ["chromium"], scripts: [${JSON.stringify(script.file)}], timeoutMs: 30_000 });
`,
  );
  const runner = spawn(process.execPath, [runnerScript], {
    cwd: path.dirname(fileURLToPath(import.meta.url)),
    stdio: "ignore",
  });
  t.after(() => runner.kill("SIGKILL"));
  const exit = once(runner, "exit");
  await script.started;
  assert.equal(script.openConnections(), 2);

  runner.kill("SIGTERM");
  const [code] = await exit;
  assert.equal(code, 128 + os.constants.signals.SIGTERM);
  await script.bothDead();
});
