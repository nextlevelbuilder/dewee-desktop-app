// A GTK 3 window of a process of its own, so a real toolkit publishes a real accessibility tree:
// the Linux provider self-test's fixture. It answers one JSON line per command, which is how the
// harness reads back what the agent changed.
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { start, stop, waitFor } from "./util.mjs";

const FIXTURE = fileURLToPath(new URL("../../../../crates/provider-linux/examples/parity/elements-fixture.py", import.meta.url));

export async function startGtkApp({ env, log, title, x, y, role = "app" }) {
  // The system's Python, the one `python3-gi` is installed for.
  const python = process.env.DEWEE_E2E_PYTHON ?? "/usr/bin/python3";
  const child = start(python, ["-I", FIXTURE, role, title, String(x), String(y)], {
    env: { ...env, GTK_IM_MODULE: "gtk-im-context-simple" },
    log,
    pipeStdout: true,
    pipeStdin: true,
  });
  const lines = [];
  createInterface({ input: child.stdout }).on("line", (line) => lines.push(JSON.parse(line)));
  const answer = (what) =>
    waitFor(what, () => {
      if (!lines.length && child.exitCode !== null) throw new Error(`the GTK window exited with ${child.exitCode}; see ${log}`);
      return lines.shift();
    });
  await answer("the GTK window (python3-gi, GTK 3)");
  return {
    /** The window's fields and counters as the toolkit has them now. */
    state() {
      child.stdin.write('{"cmd":"state"}\n');
      return answer("the window's state");
    },
    close: () => stop(child),
  };
}
