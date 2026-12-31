// A real X11 session: Xvfb, a window manager and one terminal that writes every line typed into
// it (and each mouse button press, as the terminal reports it) to a file, so both can be read
// back. `xdotool` goes through XTEST, which the broker does not count as the person's own input.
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
  // Without -noreset the server resets when its last client leaves, as the first `xdotool` does,
  // and a window manager that connects meanwhile cannot open the display.
  start("Xvfb", [display, "-screen", "0", `${SCREEN.width}x${SCREEN.height}x24`, "-nolisten", "tcp", "-noreset"], {
    env,
    log: `${logDir}/xvfb.log`,
  });
  const session = { ...env, DISPLAY: display };
  const x = async (...args) => (await run("xdotool", args, { env: session })).stdout.trim();
  await waitFor("the X server", () => x("getmouselocation"));
  start("openbox", [], { env: session, log: `${logDir}/openbox.log` });
  // A window mapped while the window manager is still starting can stay off the screen.
  await waitFor("the window manager", () => x("get_desktop"));

  const typed = `${workDir}/typed.txt`;
  // The printf also turns on mouse reporting, so a click that reaches the window is read back.
  start(
    "xterm",
    [
      "-u8",
      "-T",
      TITLE,
      "-geometry",
      "80x20+300+200",
      "-e",
      "sh",
      "-c",
      'stty -echo; printf "\\033[?1000hready\\n"; exec cat >> "$0"',
      typed,
    ],
    { env: session, log: `${logDir}/xterm.log` },
  );
  const window = await waitFor(
    "the target window on screen",
    async () => (await x("search", "--onlyvisible", "--name", TITLE)).split("\n")[0],
  );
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
