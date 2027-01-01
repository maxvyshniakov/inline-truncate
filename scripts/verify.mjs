#!/usr/bin/env node
// Repository verification script, run by `bun run verify [-- --release|--keep-going]`
// and `bun run verify:browser [-- --keep-going]` locally and on CI runners without
// requiring Lanefather on PATH.
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import { fileURLToPath } from "node:url";

import { BROWSER_SCRIPT_TIMEOUT, ENGINES } from "../package-kit.config.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const ALLOWED_FLAGS = new Set(["--release", "--browser", "--keep-going"]);

const PLAIN_STEP_TIMEOUT_MS = 5 * 60 * 1000;
const BROWSER_STEP_TIMEOUT_MS = BROWSER_SCRIPT_TIMEOUT * 60 * 1000;

export const BROWSER_SCRIPTS = {
  browser: "check:browser:engine",
  a11y: "check:a11y:engine",
  pointer: "check:a11y:pointer",
  highlight: "check:highlight:engine",
};

export function buildSteps({ release = false, browser = false } = {}) {
  return browser
    ? ENGINES.flatMap((engine) =>
        Object.entries(BROWSER_SCRIPTS).map(([check, script]) => ({
          name: `${check} ${engine}`,
          command: ["bun", ["run", script, "--", `--browser=${engine}`]],
          timeoutMs: BROWSER_STEP_TIMEOUT_MS,
        })),
      )
    : [
        {
          name: "changelog",
          command: ["bun", ["run", "check:changelogs", ...(release ? ["--", "--release"] : [])]],
          timeoutMs: PLAIN_STEP_TIMEOUT_MS,
        },
        { name: "kit", command: ["bun", ["run", "check:kit"]], timeoutMs: PLAIN_STEP_TIMEOUT_MS },
        { name: "build", command: ["bun", ["run", "build"]], timeoutMs: PLAIN_STEP_TIMEOUT_MS },
        { name: "size", command: ["bun", ["run", "check:size"]], timeoutMs: PLAIN_STEP_TIMEOUT_MS },
        { name: "packed-consumer", command: ["bun", ["run", "check:consumer"]], timeoutMs: PLAIN_STEP_TIMEOUT_MS },
        { name: "lint", command: ["bun", ["run", "lint"]], timeoutMs: PLAIN_STEP_TIMEOUT_MS },
        { name: "test-hygiene", command: ["bun", ["run", "check:hygiene", ...(release ? ["--", "--warn-lowered"] : [])]], timeoutMs: PLAIN_STEP_TIMEOUT_MS },
        { name: "test", command: ["bun", ["run", "test"]], timeoutMs: PLAIN_STEP_TIMEOUT_MS },
        { name: "oracles", command: ["bun", ["run", "test:oracles"]], timeoutMs: PLAIN_STEP_TIMEOUT_MS },
        { name: "typecheck", command: ["bun", ["run", "typecheck"]], timeoutMs: PLAIN_STEP_TIMEOUT_MS },
      ];
}

function killProcessGroup(pid, signal) {
  if (!pid) return;
  try {
    process.kill(-pid, signal);
  } catch {
    // already exited
  }
}

function terminateProcessGroup(pid, signal) {
  killProcessGroup(pid, signal);
  const timer = setTimeout(() => {
    killProcessGroup(pid, "SIGKILL");
  }, 5000);
  timer.unref();
  return timer;
}

function isMainEntry() {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMainEntry()) {
  const rawArgs = process.argv.slice(2);
  const unknownFlags = rawArgs.filter((arg) => !ALLOWED_FLAGS.has(arg));
  if (unknownFlags.length > 0) {
    console.error(`verify: unknown flag(s): ${unknownFlags.join(", ")}`);
    process.exit(2);
  }

  const release = rawArgs.includes("--release");
  const browser = rawArgs.includes("--browser");
  const keepGoing = rawArgs.includes("--keep-going");
  const steps = buildSteps({ release, browser });

  let activeChild = null;
  let interruptedSignal = null;
  const signals = ["SIGINT", "SIGTERM", "SIGHUP"];
  const onSignal = (signal) => {
    interruptedSignal = signal;
    if (activeChild) {
      terminateProcessGroup(activeChild.pid, signal);
    }
  };
  for (const signal of signals) process.on(signal, onSignal);

  const runStep = (name, [cmd, args], timeoutMs) =>
    new Promise((resolve) => {
      const stepStart = Date.now();
      console.log(`\n== ${name}`);
      const child = spawn(cmd, args, { cwd: root, stdio: "inherit", detached: true });
      activeChild = child;
      let timedOut = false;
      let settled = false;
      const timer = setTimeout(() => {
        timedOut = true;
        terminateProcessGroup(child.pid, "SIGTERM");
      }, timeoutMs);
      const finish = (code, signal) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        activeChild = null;
        resolve({
          code,
          signal,
          timedOut,
          seconds: ((Date.now() - stepStart) / 1000).toFixed(1),
        });
      };
      child.on("error", (error) => {
        console.error(`${cmd}: ${error.message}`);
        finish(127, null);
      });
      child.on("close", (code, signal) => {
        finish(code, signal);
      });
    });

  const started = Date.now();
  const failed = [];
  try {
    for (const { name, command, timeoutMs } of steps) {
      if (interruptedSignal) {
        process.exitCode = 128 + (os.constants.signals[interruptedSignal] ?? 1);
        break;
      }
      const { code, signal, timedOut, seconds } = await runStep(name, command, timeoutMs);
      if (timedOut || code !== 0 || signal) {
        const reason = timedOut
          ? `timed out after ${seconds}s`
          : signal
            ? `signal ${signal}`
            : `exit ${code ?? 1}`;
        console.error(`\nverify: FAIL ${name} (${seconds}s, ${reason})`);
        failed.push(name);
        if (!process.exitCode) {
          process.exitCode = signal
            ? 128 + (os.constants.signals[signal] ?? 1)
            : (code || 1);
        }
        if (!keepGoing || interruptedSignal) break;
      } else {
        console.log(`  ok   ${name} (${seconds}s)`);
      }
    }
    const elapsed = ((Date.now() - started) / 1000).toFixed(1);
    if (failed.length > 0) {
      if (keepGoing) {
        console.error(`\nverify: ${failed.length} of ${steps.length} steps failed in ${elapsed}s: ${failed.join(", ")}`);
      }
    } else if (!process.exitCode) {
      console.log(`\nverify: passed all ${steps.length} steps in ${elapsed}s`);
    }
  } finally {
    for (const signal of signals) process.off(signal, onSignal);
  }
}
