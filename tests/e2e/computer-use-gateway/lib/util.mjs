// Process and waiting helpers. Every process the harness starts is tracked here and stopped by
// its own handle, never by name.
import { spawn } from "node:child_process";
import { createWriteStream } from "node:fs";
import { createServer } from "node:net";

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Calls `check` until it returns a truthy value. Fails with `what` after `timeoutMs`. */
export async function waitFor(what, check, { timeoutMs = 30_000, intervalMs = 100 } = {}) {
  const deadline = Date.now() + timeoutMs;
  let last;
  for (;;) {
    try {
      const value = await check();
      if (value) return value;
    } catch (error) {
      last = error;
    }
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}${last ? `: ${last.message}` : ""}`);
    await sleep(intervalMs);
  }
}

const children = new Set();

/** Starts a tracked process. Its stderr (and stdout, unless `pipeStdout`) goes to `log`. */
export function start(command, args, { env, log, pipeStdout = false, pipeStdin = false, cwd } = {}) {
  const child = spawn(command, args, { env, cwd, stdio: [pipeStdin ? "pipe" : "ignore", "pipe", "pipe"] });
  const sink = log ? createWriteStream(log, { flags: "a" }) : null;
  if (sink) child.stderr.pipe(sink, { end: false });
  else child.stderr.resume();
  if (!pipeStdout) {
    if (sink) child.stdout.pipe(sink, { end: false });
    else child.stdout.resume();
  }
  child.spawnFailure = null;
  child.on("error", (error) => (child.spawnFailure = error));
  child.exited = new Promise((resolve) => {
    child.on("close", (code, signal) => {
      children.delete(child);
      sink?.end();
      resolve({ code, signal });
    });
  });
  children.add(child);
  return child;
}

export async function stop(child, { graceMs = 5_000 } = {}) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  child.kill("SIGTERM");
  const timer = setTimeout(() => child.kill("SIGKILL"), graceMs);
  await child.exited;
  clearTimeout(timer);
}

export async function stopAll() {
  await Promise.all([...children].map((child) => stop(child)));
}

/** A loopback port that was free a moment ago. */
export function freePort() {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}
