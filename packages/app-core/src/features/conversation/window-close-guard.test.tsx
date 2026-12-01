// @vitest-environment jsdom
import { createCapabilities, createFixtureTransport, createPreferences, memoryStorage } from "@dewee/core";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { RuntimeProvider } from "../../runtime";
import { discardUnsettled, recordUnsettled } from "./unsettled";
import { WindowCloseGuard } from "./window-close-guard";

/** Renders the guard under a desktop-like host and returns what the host would call on close. */
function setup() {
  let confirm: (() => Promise<boolean>) | null = null;
  let stopped = false;
  const view = render(
    <RuntimeProvider
      runtime={{
        platform: "desktop",
        demo: false,
        transport: createFixtureTransport({}),
        capabilities: createCapabilities({}),
        preferences: createPreferences(memoryStorage(), "en"),
        openExternal: () => {},
        onCloseRequested: (c) => {
          confirm = c;
          return () => {
            stopped = true;
          };
        },
      }}
    >
      <WindowCloseGuard />
    </RuntimeProvider>,
  );
  const requestClose = () => {
    if (!confirm) throw new Error("the guard did not register with the host");
    return confirm();
  };
  return { ...view, requestClose, stopped: () => stopped };
}

const unsent = () =>
  recordUnsettled("conversation", [{ id: "m1", author: { kind: "me", name: "Duy" }, text: "chưa gửi", delivery: "queued" }], false);

afterEach(() => {
  cleanup();
  discardUnsettled();
});

describe("desktop window close", () => {
  it("closes without asking when nothing unsent would be lost", async () => {
    const { requestClose } = setup();
    await expect(requestClose()).resolves.toBe(true);
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("asks first with the count; Stay keeps the window open", async () => {
    unsent();
    const { requestClose } = setup();
    let answer: Promise<boolean> = Promise.resolve(true);
    act(() => {
      answer = requestClose();
    });
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText(/Unsent messages on this device: 1\./)).toBeTruthy();
    fireEvent.click(within(dialog).getByRole("button", { name: "Stay" }));
    await expect(answer).resolves.toBe(false);
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("closes only after the user chooses to discard", async () => {
    unsent();
    const { requestClose } = setup();
    let answer: Promise<boolean> = Promise.resolve(false);
    act(() => {
      answer = requestClose();
    });
    fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Discard and close" }));
    await expect(answer).resolves.toBe(true);
  });

  it("stops listening and never leaves the host waiting once it unmounts", async () => {
    unsent();
    const { requestClose, unmount, stopped } = setup();
    let answer: Promise<boolean> = Promise.resolve(true);
    act(() => {
      answer = requestClose();
    });
    unmount();
    await expect(answer).resolves.toBe(false);
    expect(stopped()).toBe(true);
  });
});
