// @vitest-environment jsdom
import { createCapabilities, createFixtureTransport, createPreferences, type Locale, memoryStorage } from "@dewee/core";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RuntimeProvider } from "../../runtime";
import { useSession } from "../../shell/session";
import { type ConversationModel, ConversationView } from "./conversation-view";
import { SelectButton } from "./select-messages";
import type { ChatMessage } from "./types";

// Some of these draw hundreds of rows, which takes seconds on a busy machine.
vi.setConfig({ testTimeout: 30_000 });

const A = { id: "ws-a", name: "A" };
const signIn = (user = "me", workspace = A) => useSession.getState().setSession({ id: user, name: "Duy" }, workspace);
const writeText = vi.fn<(text: string) => Promise<void>>();

beforeEach(() => {
  signIn();
  writeText.mockReset().mockResolvedValue(undefined);
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  Reflect.deleteProperty(navigator, "clipboard");
});

const msg = (n: number, over: Partial<ChatMessage> = {}): ChatMessage => ({
  id: `m${n}`,
  author: { kind: "person", name: "Mai" },
  text: `Message ${n}`,
  ...over,
});
const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => msg(from + i));
const noop = () => {};

function view(
  messages: ChatMessage[],
  conversation = "room:1",
  locale: Locale = "en",
  historyStatus: ConversationModel["historyStatus"] = "success",
) {
  const model: ConversationModel = {
    messages,
    run: null,
    connection: "connected",
    historyStatus,
    reloadHistory: noop,
    stopError: false,
    send: noop,
    stop: noop,
    retryRun: noop,
    dismissRun: noop,
  };
  return (
    <RuntimeProvider
      runtime={{
        platform: "web",
        demo: false,
        transport: createFixtureTransport({}),
        capabilities: createCapabilities({ chat: "live" }),
        preferences: createPreferences(memoryStorage(), locale),
        openExternal: noop,
      }}
    >
      <MemoryRouter>
        <ConversationView
          label="Messages"
          model={model}
          header={<SelectButton />}
          agentName="Agent"
          names={[]}
          draftKey={conversation}
          placeholder="Write"
          emptyBody=""
        />
      </MemoryRouter>
    </RuntimeProvider>
  );
}

const button = () => screen.getByRole("button", { name: "Select messages to copy" });
const boxes = () => screen.queryAllByRole<HTMLInputElement>("checkbox");
const boxOf = (n: number) => document.querySelector<HTMLInputElement>(`li[data-row="m${n}"] input[type=checkbox]`) as HTMLInputElement;
const bar = () => screen.queryByRole("region", { name: "Selected messages" });
const copy = () => fireEvent.click(within(bar() as HTMLElement).getByRole("button", { name: "Copy" }));
const said = () => (bar() as HTMLElement).textContent;

describe("selecting messages", () => {
  it("copies the ticked messages in conversation order, whatever order they were ticked in", async () => {
    render(view([msg(1), msg(2, { author: { kind: "agent", name: "" } }), msg(3, { author: { kind: "me", name: "Duy" } })]));
    expect(boxes()).toHaveLength(0);
    fireEvent.click(button());
    fireEvent.click(boxOf(3));
    fireEvent.click(boxOf(2));
    fireEvent.click(boxOf(1));
    fireEvent.click(boxOf(1));
    expect(said()).toContain("2 messages selected");
    copy();
    await screen.findByText("Copied 2 messages.");
    expect(writeText.mock.calls).toEqual([["Agent: Message 2\n\nDuy: Message 3"]]);
    // Another tick is no longer what was copied.
    fireEvent.click(boxOf(1));
    expect(said()).not.toContain("Copied");
  });

  it("names each checkbox by its author, time and first words, and keeps Copy inert until something is ticked", () => {
    render(view([msg(1, { at: new Date(2026, 11, 21, 14, 5).getTime() })]));
    fireEvent.click(button());
    expect(screen.getByRole("checkbox", { name: "Select message from Mai, 14:05: Message 1" })).toBeTruthy();
    expect(
      within(bar() as HTMLElement)
        .getByRole("button", { name: "Copy" })
        .getAttribute("aria-disabled"),
    ).toBe("true");
    copy();
    expect(writeText).not.toHaveBeenCalled();
  });

  it("ticks and clears a range with Shift", () => {
    render(view(range(1, 6)));
    fireEvent.click(button());
    fireEvent.click(boxOf(5));
    fireEvent.click(boxOf(2), { shiftKey: true });
    expect(boxes().map((b) => b.checked)).toEqual([false, true, true, true, true, false]);
    fireEvent.click(boxOf(4), { shiftKey: true });
    expect(boxes().map((b) => b.checked)).toEqual([false, false, false, false, true, false]);
  });

  it("keeps a selection whose rows are no longer mounted, and copies them all", async () => {
    const shown = render(view(range(1, 1000)));
    fireEvent.click(button());
    fireEvent.click(boxOf(1000));
    fireEvent.click(boxOf(970));
    button().focus();
    // Newer messages take the place of both ticked rows among those mounted.
    shown.rerender(view(range(1, 1400)));
    fireEvent.click(boxOf(1400));
    expect(boxOf(970)).toBeNull();
    expect(said()).toContain("3 messages selected");
    copy();
    await screen.findByText("Copied 3 messages.");
    expect(writeText.mock.calls[0]?.[0]).toBe("Mai: Message 970\n\nMai: Message 1000\n\nMai: Message 1400");
  });

  it("starts at the newest message and gives focus back to its button on Escape or Done", () => {
    render(view(range(1, 3)));
    for (const end of [
      () => fireEvent.keyDown(document.activeElement as Element, { key: "Escape" }),
      () => fireEvent.click(screen.getByRole("button", { name: "Done" })),
    ]) {
      fireEvent.click(button());
      expect(document.activeElement).toBe(boxOf(3));
      expect(button().getAttribute("aria-pressed")).toBe("true");
      end();
      expect(bar()).toBeNull();
      expect(boxes()).toHaveLength(0);
      expect(document.activeElement).toBe(button());
    }
  });

  it("leaves Escape in the message field alone, and the draft with it", () => {
    render(view(range(1, 3)));
    const field = screen.getByPlaceholderText("Write");
    fireEvent.change(field, { target: { value: "draft" } });
    fireEvent.click(button());
    field.focus();
    fireEvent.keyDown(field, { key: "Escape" });
    expect(bar()).not.toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Done" }));
    expect((screen.getByPlaceholderText("Write") as HTMLTextAreaElement).value).toBe("draft");
  });

  it.each([
    ["conversation", () => {}, "room:2"],
    ["workspace", () => signIn("me", { id: "ws-b", name: "B" }), "room:1"],
    ["account", () => signIn("you"), "room:1"],
    ["session, by signing out,", () => useSession.getState().setSession(null, null), "room:1"],
  ])("drops the selection when the %s changes, and does not bring it back", (_, change, conversation) => {
    const messages = range(1, 3);
    const shown = render(view(messages));
    fireEvent.click(button());
    fireEvent.click(boxOf(2));
    act(change);
    shown.rerender(view(messages, conversation));
    expect(bar()).toBeNull();
    expect(boxes()).toHaveLength(0);
    act(() => signIn());
    shown.rerender(view(messages));
    expect(bar()).toBeNull();
    fireEvent.click(button());
    expect(boxes().some((b) => b.checked)).toBe(false);
  });

  it.each([
    ["refuses", () => writeText.mockRejectedValue(new DOMException("denied", "NotAllowedError"))],
    ["is absent", () => Reflect.deleteProperty(navigator, "clipboard")],
  ])("says nothing was copied when the clipboard %s, keeps the selection and offers the text", async (_, broken) => {
    broken();
    render(view(range(1, 3)));
    fireEvent.click(button());
    fireEvent.click(boxOf(2));
    copy();
    expect((await screen.findByRole("alert")).textContent).toMatch(/^Nothing was copied/);
    expect(said()).not.toContain("Copied 1");
    expect(boxOf(2).checked).toBe(true);
    expect(screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Text of the selected messages" }).value).toBe("Mai: Message 2");
  });

  it("says nothing about a copy that ends after the selection changed", async () => {
    let done = () => {};
    writeText.mockImplementation(() => new Promise((resolve) => (done = resolve)));
    render(view(range(1, 3)));
    fireEvent.click(button());
    fireEvent.click(boxOf(2));
    copy();
    fireEvent.click(boxOf(3));
    await act(async () => done());
    expect(said()).not.toContain("Copied");
  });

  it.each([
    ["changes", (m: ChatMessage[]) => m.map((x) => (x.id === "m2" ? { ...x, text: "Edited" } : x))],
    ["is deleted", (m: ChatMessage[]) => m.filter((x) => x.id !== "m2")],
  ])("forgets what it said of a copy once a copied message %s", async (_, change) => {
    const messages = range(1, 3);
    const shown = render(view(messages));
    fireEvent.click(button());
    fireEvent.click(boxOf(2));
    fireEvent.click(boxOf(3));
    copy();
    await screen.findByText("Copied 2 messages.");
    // A message nobody selected changes nothing.
    shown.rerender(view([...messages, msg(4)]));
    expect(said()).toContain("Copied 2");
    shown.rerender(view(change(messages)));
    expect(said()).not.toContain("Copied");
    shown.rerender(view(messages));
    expect(said()).not.toContain("Copied");

    writeText.mockRejectedValue(new DOMException("denied", "NotAllowedError"));
    copy();
    await screen.findByRole("alert");
    shown.rerender(view(change(messages)));
    expect(screen.queryByRole("textbox", { name: "Text of the selected messages" })).toBeNull();
    expect(document.body.innerHTML).not.toContain("Mai: Message 2");
  });

  it("does not take another message that came to a selected one's place in the log for it", () => {
    const shown = render(view([msg(1, { at: 1 }), msg(2, { at: 2 })]));
    fireEvent.click(button());
    fireEvent.click(boxOf(2));
    shown.rerender(view([msg(1, { at: 1 }), msg(2, { at: 9, text: "Another" })]));
    expect(boxOf(2).checked).toBe(false);
    // Said as a count, not as if nothing had been selected.
    expect(said()).toContain("0 messages selected");
  });

  it("keeps a tick on the history copy that took over a message sent here", () => {
    const local = msg(3, { id: "u1", at: 5, author: { kind: "me", name: "Duy" } });
    const shown = render(view([msg(1), local]));
    fireEvent.click(button());
    fireEvent.click(document.querySelector('li[data-row="u1"] input') as HTMLInputElement);
    shown.rerender(view([msg(1), { ...local, id: "m2", at: 7, tookOver: "u1@5" }]));
    expect(boxOf(2).checked).toBe(true);
    expect(said()).toContain("1 message selected");
    fireEvent.click(boxOf(2));
    expect(boxOf(2).checked).toBe(false);
  });

  it("says when a login or key was left out of the copied text", async () => {
    render(view([msg(1, { text: "https://zoom.example/j/1?pwd=abc" }), msg(2)]));
    fireEvent.click(button());
    fireEvent.click(boxOf(2));
    copy();
    await screen.findByText("Copied 1 message.");
    fireEvent.click(boxOf(1));
    copy();
    expect(
      await screen.findByText(
        /^Copied 2 messages\. Some logins and access keys in links were left out\. Check the text before you share it\.$/,
      ),
    ).toBeTruthy();
    writeText.mockRejectedValue(new DOMException("denied", "NotAllowedError"));
    copy();
    expect((await screen.findByRole("alert")).textContent).toContain("Some logins and access keys in links were left out.");
  });

  it("does not take focus from the message field when the log mounts again", () => {
    const shown = render(view(range(1, 3)));
    fireEvent.click(button());
    const field = screen.getByPlaceholderText("Write");
    field.focus();
    shown.rerender(view(range(1, 3), "room:1", "en", "pending"));
    expect(boxes()).toHaveLength(0);
    shown.rerender(view(range(1, 3)));
    expect(boxes()).toHaveLength(3);
    expect(document.activeElement).toBe(field);
  });

  it("uses Escape in the log up before a panel that listens on the window", () => {
    const closed = vi.fn();
    const panel = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !e.defaultPrevented) closed();
    };
    window.addEventListener("keydown", panel);
    try {
      render(view(range(1, 3)));
      fireEvent.click(button());
      fireEvent.keyDown(boxOf(3), { key: "Escape" });
      expect(bar()).toBeNull();
      expect(closed).not.toHaveBeenCalled();
      fireEvent.keyDown(document.activeElement as Element, { key: "Escape" });
      expect(closed).toHaveBeenCalledTimes(1);
    } finally {
      window.removeEventListener("keydown", panel);
    }
  });

  it("never puts a file token on the clipboard", async () => {
    const token = "eyJwIjoiYSJ9.1766460000.abc";
    render(view([msg(1, { text: `Xem /v1/files/ws-9/bao-cao.pdf?ft=${token}` })]));
    fireEvent.click(button());
    fireEvent.click(boxOf(1));
    copy();
    await waitFor(() => expect(writeText).toHaveBeenCalledWith("Mai: Xem bao-cao.pdf"));
  });

  it("reads in Vietnamese", async () => {
    render(view(range(1, 2), "room:1", "vi"));
    fireEvent.click(screen.getByRole("button", { name: "Chọn tin nhắn để sao chép" }));
    fireEvent.click(boxOf(1));
    const region = screen.getByRole("region", { name: "Tin nhắn đã chọn" });
    expect(region.textContent).toContain("Đã chọn 1 tin nhắn");
    fireEvent.click(within(region).getByRole("button", { name: "Sao chép" }));
    expect(await screen.findByText("Đã sao chép 1 tin nhắn.")).toBeTruthy();
  });
});
