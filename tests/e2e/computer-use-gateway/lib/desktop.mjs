// A real X11 session: Xvfb, a window manager and one terminal that writes every line typed into
// it to a file, so what reached the screen can be read back. `xdotool` goes through XTEST, which
// the broker does not count as the person's own input.
import { execFile } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { promisify } from "node:util";
import { start, waitFor } from "./util.mjs";

const run = promisify(execFile);
export const SCREEN = { width: 1280, height: 800 };
const TITLE = "dewee-e2e-target";

export async function startDesktop({ workDir, logDir, env }) {
  const display = process.env.DEWEE_E2E_DISPLAY ?? ":97";
  if (existsSync(`/tmp/.X11-unix/X${display.slice(1)}`)) throw new Error(`display ${display} is already in use`);
  start("Xvfb", [display, "-screen", "0", `${SCREEN.width}x${SCREEN.height}x24`, "-nolisten", "tcp"], {
    env,
    log: `${logDir}/xvfb.log`,
  });
  const session = { ...env, DISPLAY: display };
  const x = async (...args) => (await run("xdotool", args, { env: session })).stdout.trim();
  await waitFor("the X server", () => x("getmouselocation"));
  start("openbox", [], { env: session, log: `${logDir}/openbox.log` });

  const typed = `${workDir}/typed.txt`;
  start(
    "xterm",
    ["-u8", "-T", TITLE, "-geometry", "80x20+300+200", "-e", "sh", "-c", 'stty -echo; printf "ready\\n"; exec cat >> "$0"', typed],
    { env: session, log: `${logDir}/xterm.log` },
  );
  const window = await waitFor("the target window", async () => (await x("search", "--name", TITLE)).split("\n")[0]);
  await waitFor("the target shell", () => existsSync(typed));

  async function geometry() {
    const out = await x("getwindowgeometry", "--shell", window);
    const value = (key) => Number(new RegExp(`^${key}=(-?\\d+)$`, "m").exec(out)[1]);
    return { x: value("X"), y: value("Y"), width: value("WIDTH"), height: value("HEIGHT") };
  }

  return {
    display,
    env: session,
    window,
    x,
    geometry,
    pointer: async () => {
      const out = await x("getmouselocation", "--shell");
      return { x: Number(/^X=(\d+)$/m.exec(out)[1]), y: Number(/^Y=(\d+)$/m.exec(out)[1]) };
    },
    focused: async () => (await x("getwindowfocus")) === window,
    /** Takes the keyboard away from the target, so only a real click gives it back. */
    async blur() {
      await x("mousemove", "5", "5");
      await x("windowminimize", window);
      await x("windowmap", window);
      await x("windowraise", window);
    },
    typed: () => (existsSync(typed) ? readFileSync(typed, "utf8") : ""),
  };
}
