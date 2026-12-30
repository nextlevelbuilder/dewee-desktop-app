import { describe, expect, it, vi } from "vitest";
import { createDesktopDeepLinks, DEEP_LINK_EVENT } from "./deep-link";

describe("desktop links", () => {
  it("tells the app once it listens and on each host event, and takes the link from the host", async () => {
    let fire = () => {};
    const stop = vi.fn();
    const invoke = vi.fn(async () => null);
    const listen = vi.fn(async (_event: string, handler: (payload: unknown) => void) => {
      fire = () => handler(null);
      return stop;
    });
    const links = createDesktopDeepLinks({ invoke: invoke as never, listen: listen as never });
    const listener = vi.fn();
    const off = links.subscribe(listener);
    await vi.waitFor(() => expect(listener).toHaveBeenCalledTimes(1));
    expect(listen.mock.calls[0]![0]).toBe(DEEP_LINK_EVENT);
    fire();
    expect(listener).toHaveBeenCalledTimes(2);
    await links.take();
    expect(invoke).toHaveBeenCalledWith("deep_link_take");
    off();
    expect(stop).toHaveBeenCalled();
  });
});
