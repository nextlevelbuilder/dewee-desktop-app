// Process and request helpers for the Linux logout e2e (run.mjs), kept apart so they can be
// unit tested: node --test processes.test.mjs (Linux and macOS; they use process groups).
//
// Why they exist: Node stays alive while any pipe it reads is still open, and a pipe stays
// open while any process holds its write end. gnome-shell, gnome-session and tauri-driver
// start helpers of their own that inherit their stdout and stderr, so stopping the parent
// alone could leave the test waiting on a pipe forever after the checks were done. Each
// process here leads its own process group, and stopping it stops the whole group.
import { execFileSync, spawn } from "node:child_process";

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

/**
 * Starts `command` as the leader of a new process group, keeping its output in memory.
 * The child gets `ended`, a promise of its exit signal or code, and `output()`, all it
 * wrote so far.
 */
export function startGroup(command, args, { env } = {}) {
  const child = spawn(command, args, { env, stdio: ["ignore", "pipe", "pipe"], detached: true });
  const log = [];
  child.stdout.on("data", (chunk) => log.push(chunk));
  child.stderr.on("data", (chunk) => log.push(chunk));
  child.ended = new Promise((done) => {
    child.on("exit", (code, signal) => done(signal ?? code));
    // A command that cannot start has no exit; it ends all the same.
    child.on("error", (error) => done(error.code ?? "error"));
  });
  child.output = () => Buffer.concat(log);
  return child;
}

/** True when `child` exits within `ms`. */
export async function endsWithin(child, ms) {
  let timer;
  const result = await Promise.race([child.ended, new Promise((done) => (timer = setTimeout(done, ms, "running")))]);
  clearTimeout(timer);
  return result !== "running";
}

/** True while any process is left in `child`'s group. */
export function groupAlive(child) {
  return signalGroup(child, 0);
}

/**
 * Sends KILL to every process left in each of these groups, without waiting: the last thing
 * done before giving up on a stuck teardown, so nothing is left behind for the next step.
 */
export function killGroups(children) {
  for (const child of children) {
    try {
      signalGroup(child, "SIGKILL");
    } catch {
      // Best effort: one group that cannot be signalled must not spare the others.
    }
  }
}

function signalGroup(child, signal) {
  if (child.pid === undefined) return false;
  try {
    process.kill(-child.pid, signal);
    return true;
  } catch (error) {
    if (error.code === "ESRCH") return false;
    throw error;
  }
}

/** The processes left in `child`'s group, as "name(pid)". */
export function groupMembers(child) {
  try {
    return execFileSync("pgrep", ["-l", "-g", String(child.pid)], { encoding: "utf8" })
      .trim()
      .split("\n")
      .map((line) => line.trim().split(/\s+/))
      .map(([pid, name]) => `${name}(${pid})`);
  } catch {
    // pgrep exits 1 when nothing matches.
    return [];
  }
}

/**
 * Stops `child` and everything left in its process group. The leader gets TERM first; the
 * processes that outlive it are named, since they are what could hold the test's pipes.
 * Then the group gets TERM, and KILL for whatever is still there after `graceMs`. Last,
 * the pipes are closed, so nothing that escaped the group can keep Node waiting on them.
 * Returns how it went, for the log.
 */
export async function stopGroup(child, { graceMs = 5000 } = {}) {
  if (!groupAlive(child)) {
    close(child);
    return "already gone";
  }
  if (child.exitCode === null && child.signalCode === null) {
    try {
      process.kill(child.pid, "SIGTERM");
    } catch (error) {
      if (error.code !== "ESRCH") throw error;
    }
    await endsWithin(child, graceMs);
  }
  const outlived = groupMembers(child);
  signalGroup(child, "SIGTERM");
  const until = Date.now() + graceMs;
  while (groupAlive(child) && Date.now() < until) await sleep(100);
  let how = "stopped";
  if (signalGroup(child, "SIGKILL")) {
    how = "killed after the grace period";
    const killedBy = Date.now() + 2000;
    while (groupAlive(child) && Date.now() < killedBy) await sleep(50);
  }
  await endsWithin(child, 1000);
  close(child);
  return outlived.length > 0 ? `${how}; outlived it: ${outlived.join(" ")}` : how;
}

function close(child) {
  child.stdout?.destroy();
  child.stderr?.destroy();
}

/**
 * A W3C WebDriver command with a deadline. Without one, fetch waits up to undici's
 * 300-second headers timeout on a driver that never answers.
 */
export async function webdriver(base, method, path, body, ms = 60_000) {
  const response = await fetch(`${base}${path}`, {
    method,
    headers: { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(ms),
  });
  const json = await response.json();
  if (!response.ok) throw new Error(`${method} ${path}: ${JSON.stringify(json.value)}`);
  return json.value;
}
