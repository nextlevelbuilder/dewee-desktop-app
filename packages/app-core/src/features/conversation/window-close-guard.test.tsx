// @vitest-environment jsdom
import { createCapabilities, createFixtureTransport, createPreferences, memoryStorage } from "@dewee/core";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { RuntimeProvider } from "../../runtime";
import { writeDraft } from "./drafts";
import { discardUnsettled, recordUnsettled } from "./unsettled";
import { WindowCloseGuard } from "./window-close-guard";

/** Renders the guard under a desktop-like host and returns what the host would call on close. */
function setup(locale: "en" | "vi" = "en") {
  let confirm: (() => Promise<boolean>) | null = null;
  let stopped = false;
  const reports: (string | null)[] = [];
  const view = render(
    <RuntimeProvider
      runtime={{
        platform: "desktop",
        demo: false,
        transport: createFixtureTransport({}),
        capabilities: createCapabilities({}),
        preferences: createPreferences(memoryStorage(), locale),
        openExternal: () => {},
        onCloseRequested: (c) => {
          confirm = c;
          return () => {
            stopped = true;
          };
        },
        reportUnsent: (reason) => {
          reports.push(reason);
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
  return { ...view, requestClose, stopped: () => stopped, reports };
}

const unsent = () =>
  recordUnsettled("conversation", [{ id: "m1", author: { kind: "me", name: "Duy" }, text: "chưa gửi", delivery: "queued" }], false);

const draft = () => writeDraft(null, "scope|room:s-1", "nháp");

afterEach(() => {
  cleanup();
  discardUnsettled();
  writeDraft(null, "scope|room:s-1", "");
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
    expect(within(dialog).getByText(/This device has 1 unsent message\./)).toBeTruthy();
    fireEvent.click(within(dialog).getByRole("button", { name: "Stay" }));
    await expect(answer).resolves.toBe(false);
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("asks about drafts too, counted the same way as everywhere else", async () => {
    draft();
    const { requestClose } = setup();
    let answer: Promise<boolean> = Promise.resolve(true);
    act(() => {
      answer = requestClose();
    });
    expect(
      within(await screen.findByRole("dialog")).getByText(
        "This device has 1 draft. It's kept only while Dewee is open, so closing discards it, and it can't be recovered.",
      ),
    ).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Stay" }));
    await expect(answer).resolves.toBe(false);

    unsent();
    act(() => {
      answer = requestClose();
    });
    expect(
      within(await screen.findByRole("dialog")).getByText(
        "This device has 1 unsent message and 1 draft. They're kept only while Dewee is open, so closing discards them, and they can't be recovered.",
      ),
    ).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Stay" }));
    await expect(answer).resolves.toBe(false);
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

describe("unsent work reported to the desktop host", () => {
  it("reports each change, in the app's words, and nothing unsent as null", () => {
    const { reports } = setup();
    expect(reports).toEqual([null]);
    act(() => draft());
    expect(reports.at(-1)).toBe("Dewee has 1 draft that would be lost.");
    act(() => unsent());
    expect(reports.at(-1)).toBe("Dewee has 1 unsent message and 1 draft that would be lost.");
    act(() => {
      discardUnsettled();
      writeDraft(null, "scope|room:s-1", "");
    });
    expect(reports.at(-1)).toBeNull();
  });

  it("uses the app's language", () => {
    draft();
    const { reports } = setup("vi");
    expect(reports.at(-1)).toBe("Dewee còn 1 bản nháp sẽ bị mất.");
  });

  it("reports nothing unsent once it unmounts, since nothing is left to ask", () => {
    unsent();
    const { reports, unmount } = setup();
    expect(reports.at(-1)).toBe("Dewee has 1 unsent message that would be lost.");
    unmount();
    expect(reports.at(-1)).toBeNull();
  });
});
