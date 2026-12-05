// Unit tests for the process helpers: node --test processes.test.mjs (Linux and macOS).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createServer } from "node:http";
import { test } from "node:test";
import { endsWithin, groupAlive, killGroups, startGroup, stopGroup, webdriver } from "./processes.mjs";

const here = new URL(".", import.meta.url).pathname;

// A leader that exits at once, leaving a helper that ignores TERM and holds its stdout:
// what gnome-shell's own helpers do to the test's pipes.
const LEAVES_A_HELPER = `(trap '' TERM; sleep 30) & echo started`;

test("a group is stopped with TERM when it obeys", async () => {
  const child = startGroup("sh", ["-c", "exec sleep 30"]);
  assert.equal(await stopGroup(child), "stopped");
  assert.equal(groupAlive(child), false);
  assert.equal(child.stdout.destroyed, true);
});

test("a helper that ignores TERM and outlives its leader is killed, and the pipes close", async () => {
  const child = startGroup("sh", ["-c", LEAVES_A_HELPER]);
  assert.equal(await endsWithin(child, 5000), true);
  assert.equal(groupAlive(child), true);
  // The helper is its subshell, or the sleep that subshell has become by then.
  assert.match(await stopGroup(child, { graceMs: 300 }), /^killed after the grace period; outlived it: (sh|sleep)\(\d+\)/);
  assert.equal(groupAlive(child), false);
  assert.equal(child.stdout.destroyed, true);
  assert.equal(child.stderr.destroyed, true);
  assert.match(child.output().toString(), /started/);
});

test("a helper that outlives its leader is named, and stopped with it", async () => {
  const child = startGroup("sh", ["-c", "sleep 30 & exec sleep 30"]);
  await new Promise((done) => setTimeout(done, 200));
  assert.match(await stopGroup(child), /^stopped; outlived it: sleep\(\d+\)$/);
  assert.equal(groupAlive(child), false);
});

test("killGroups kills every group at once, helpers included", async () => {
  const children = [startGroup("sh", ["-c", "(trap '' TERM; sleep 30) & exec sleep 30"]), startGroup("sh", ["-c", LEAVES_A_HELPER])];
  await new Promise((done) => setTimeout(done, 300));
  assert.ok(children.every(groupAlive));
  killGroups(children);
  const until = Date.now() + 2000;
  while (children.some(groupAlive) && Date.now() < until) await new Promise((done) => setTimeout(done, 50));
  assert.deepEqual(children.map(groupAlive), [false, false]);
});

test("stopping a group that is already gone says so", async () => {
  const child = startGroup("sh", ["-c", "exit 0"]);
  await child.ended;
  assert.equal(await stopGroup(child), "already gone");
});

test("a command that cannot start still ends", async () => {
  const child = startGroup("/nonexistent/command", []);
  assert.equal(await endsWithin(child, 2000), true);
  assert.equal(await stopGroup(child), "already gone");
});

// The hang itself: the test's process must exit as soon as it is done with what it
// started, however long a helper of a child would hold the child's pipe.
function secondsToExit(body) {
  const script = `import { endsWithin, startGroup, stopGroup } from ${JSON.stringify(`${here}processes.mjs`)};
${body}`;
  const started = Date.now();
  const run = spawnSync(process.execPath, ["--input-type=module", "-e", script], { timeout: 30_000 });
  assert.equal(run.status, 0, String(run.stderr));
  return (Date.now() - started) / 1000;
}

test("Node exits right after stopping a group whose helper held the pipe", () => {
  const seconds = secondsToExit(`
    const child = startGroup("sh", ["-c", ${JSON.stringify(LEAVES_A_HELPER)}]);
    await endsWithin(child, 5000);
    await stopGroup(child, { graceMs: 300 });
  `);
  assert.ok(seconds < 5, `took ${seconds} s`);
});

test("Node exits right after stopping a group even when a helper left the group with the pipe", () => {
  // setsid puts the helper outside the group, out of reach of the group's signals; it ends
  // by itself after 10 s. Only closing the pipes lets Node go sooner.
  const seconds = secondsToExit(`
    const child = startGroup("sh", ["-c", "setsid sh -c 'sleep 10' & echo started"]);
    await endsWithin(child, 5000);
    await stopGroup(child, { graceMs: 300 });
  `);
  assert.ok(seconds < 5, `took ${seconds} s`);
});

test("Node exits right after stopping a live leader whose helper left the group with the pipe", () => {
  // The leader is still running when stopGroup starts, so this goes through the full stop,
  // ending in its own close of the pipes.
  const seconds = secondsToExit(`
    const child = startGroup("sh", ["-c", "setsid sh -c 'sleep 10' & exec sleep 30"]);
    await new Promise((done) => setTimeout(done, 300));
    await stopGroup(child, { graceMs: 300 });
  `);
  assert.ok(seconds < 5, `took ${seconds} s`);
});

test("both stdout and stderr are kept", async () => {
  const child = startGroup("sh", ["-c", "echo to-stdout; echo to-stderr >&2"]);
  await new Promise((done) => child.on("close", done));
  const output = child.output().toString();
  assert.match(output, /to-stdout/);
  assert.match(output, /to-stderr/);
});

test("waiting on a process that ends early leaves no timer behind", () => {
  const seconds = secondsToExit(`
    const child = startGroup("sh", ["-c", "exit 0"]);
    if (!(await endsWithin(child, 15_000))) throw new Error("still running");
  `);
  assert.ok(seconds < 5, `took ${seconds} s`);
});

test("a WebDriver command that gets no answer gives up at its deadline", { timeout: 10_000 }, async () => {
  const server = createServer(() => {});
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  const base = `http://127.0.0.1:${server.address().port}`;
  const started = Date.now();
  try {
    await assert.rejects(webdriver(base, "DELETE", "/session/x", undefined, 500), { name: "TimeoutError" });
    assert.ok(Date.now() - started < 5000);
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

test("a WebDriver command returns its value, and an error names the command", async () => {
  const server = createServer((req, res) => {
    res.statusCode = req.method === "GET" ? 200 : 404;
    res.end(JSON.stringify({ value: req.method === "GET" ? "ok" : { error: "no such window" } }));
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    assert.equal(await webdriver(base, "GET", "/status"), "ok");
    await assert.rejects(webdriver(base, "DELETE", "/session/x"), /DELETE \/session\/x: .*no such window/);
  } finally {
    server.closeAllConnections();
    server.close();
  }
});
