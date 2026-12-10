import { describe, expect, it, vi } from "vitest";
import { followAppMenu, MENU_EVENT } from "./app-menu";
import main from "./main.tsx?raw";

/** A host bridge `listen` that hands every payload to the one handler registered. */
function host() {
  let handler: ((payload: unknown) => void) | undefined;
  const events: string[] = [];
  const unlisten = vi.fn();
  const listen = (<T>(event: string, h: (payload: T) => void) => {
    events.push(event);
    handler = h as (payload: unknown) => void;
    return Promise.resolve(unlisten);
  }) as Parameters<typeof followAppMenu>[0];
  return { listen, events, unlisten, send: (payload: unknown) => handler?.(payload) };
}

describe("app menu actions", () => {
  it("opens the Settings screen for Settings… (Cmd+,)", async () => {
    const h = host();
    const navigate = vi.fn<(path: string) => void>();
    const stop = await followAppMenu(h.listen, navigate);
    expect(h.events).toEqual([MENU_EVENT]);
    expect(MENU_EVENT).toBe("dewee://menu");
    h.send("settings");
    expect(navigate).toHaveBeenCalledExactlyOnceWith("/settings");
    stop();
    expect(h.unlisten).toHaveBeenCalledOnce();
  });

  it("follows no action it does not know, and never a path from the host", async () => {
    const h = host();
    const navigate = vi.fn<(path: string) => void>();
    await followAppMenu(h.listen, navigate);
    for (const payload of ["/settings", "/chat", "toString", "constructor", "", 1, null, { action: "settings" }, ["settings"]]) {
      h.send(payload);
    }
    expect(navigate).not.toHaveBeenCalled();
  });
});

describe("app start", () => {
  it("follows the app menu with the router the app renders", () => {
    const code = main.replace(/\s+/g, "");
    expect(code).toContain('constrouter=createRouter("hash");');
    expect(code).toContain("followAppMenu(hostBridge.listen,(path)=>voidrouter.navigate(path))");
    expect(code).toContain("<Appruntime={runtime}router={router}/>");
  });
});
