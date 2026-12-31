// The real Device Broker, driven as the desktop host drives it: one JSON object per line on its
// stdin and stdout (crates/device-host/src/ipc.rs).
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { start, stop, waitFor } from "./util.mjs";

export function startBroker({ binary, args = [], env, log, transcript }) {
  const child = start(binary, args, { env, log, pipeStdout: true, pipeStdin: true });
  const messages = [];
  let state = null;
  const record = (direction, message) => appendFileSync(transcript, `${JSON.stringify({ t: Date.now(), direction, ...message })}\n`);

  function send(message) {
    record("host", message.type === "connect" ? { ...message, relay_key: "[redacted]" } : message);
    child.stdin.write(`${JSON.stringify(message)}\n`);
  }

  createInterface({ input: child.stdout }).on("line", (line) => {
    const message = JSON.parse(line);
    record("broker", message);
    messages.push(message);
    if (message.type !== "state") return;
    state = message;
    // The desktop host draws its access indicator for every new grant and tells the broker
    // what it shows; no command runs until then. The harness has no window, only the message.
    const grant = message.active_grant;
    send(
      grant
        ? { type: "indicator", grant_id: grant.grant_id, live_grants: grant.live_grants, live_agents: grant.live_agents }
        : { type: "indicator" },
    );
  });

  return {
    child,
    send,
    messages,
    get state() {
      return state;
    },
    /** A position in the message log, to wait only for what comes after it. */
    mark: () => messages.length,
    /** The first message at or after `from` that matches. */
    next(what, match, { from = 0, timeoutMs = 30_000 } = {}) {
      return waitFor(
        what,
        () => {
          const found = messages.slice(from).find(match);
          if (!found && child.exitCode !== null) throw new Error(`the broker exited with ${child.exitCode}`);
          return found;
        },
        { timeoutMs },
      );
    },
    async close() {
      if (child.exitCode === null) send({ type: "shutdown" });
      await Promise.race([child.exited, new Promise((resolve) => setTimeout(resolve, 5_000))]);
      await stop(child);
    },
  };
}
