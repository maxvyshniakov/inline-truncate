#!/usr/bin/env node
// Run a command under a Slotfather lease when slotfather is on PATH and no
// outer lease is held (SLOTFATHER_LEASE); otherwise run the command directly
// (e.g. on GitHub-hosted CI runners without slotfather).
//
// Usage: node scripts/run-leased.mjs <slots> <cmd> [args...]
import { spawn, spawnSync } from "node:child_process";
import os from "node:os";

const [slots, cmd, ...args] = process.argv.slice(2);
if (!slots || !cmd) {
  console.error("Usage: node scripts/run-leased.mjs <slots> <cmd> [args...]");
  process.exit(2);
}

function hasSlotfather() {
  return spawnSync("sh", ["-c", "command -v slotfather"], { stdio: "ignore" }).status === 0;
}

const slotArgs = ["run", "-n", slots];
const waitSeconds = Number.parseInt(process.env.PACKAGE_KIT_SLOT_WAIT ?? "", 10);
if (waitSeconds > 0) slotArgs.push("--wait", String(waitSeconds));
if (process.env.PACKAGE_KIT_SLOT_PRIORITY) slotArgs.push("--priority", process.env.PACKAGE_KIT_SLOT_PRIORITY);
if (process.env.PACKAGE_KIT_SLOT_TICKET) slotArgs.push("--ticket", process.env.PACKAGE_KIT_SLOT_TICKET);
const label = process.env.PACKAGE_KIT_SLOT_LABEL || `inline-truncate ${process.env.npm_lifecycle_event ?? cmd}`;
slotArgs.push("--label", label, "--", cmd, ...args);

const useLease = !process.env.SLOTFATHER_LEASE && hasSlotfather();
const file = useLease ? "slotfather" : cmd;
const fileArgs = useLease ? slotArgs : args;

const child = spawn(file, fileArgs, { stdio: "inherit" });

const signals = ["SIGINT", "SIGTERM", "SIGHUP"];
const forward = (signal) => {
  try {
    child.kill(signal);
  } catch {
    // already exited
  }
};
for (const signal of signals) process.on(signal, forward);

const cleanup = () => {
  for (const signal of signals) process.off(signal, forward);
};

let spawnFailed = false;
child.on("error", (error) => {
  spawnFailed = true;
  cleanup();
  console.error(`${file}: ${error.message}`);
  process.exitCode = 127;
});

child.on("close", (code, signal) => {
  cleanup();
  if (spawnFailed) return;
  process.exitCode = signal
    ? 128 + (os.constants.signals[signal] ?? 1)
    : (code ?? 1);
});
