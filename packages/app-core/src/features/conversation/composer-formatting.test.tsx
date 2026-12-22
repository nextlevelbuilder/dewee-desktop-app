// @vitest-environment jsdom
import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useSession } from "../../shell/session";
import { onMac } from "../../shell/shortcut-platform.test-utils";
import { createTestRuntime, renderScreen, TEST_ACCOUNT } from "../start/test-runtime.test-utils";
import { Composer } from "./composer";
import { discardUnsettled } from "./unsettled";

afterEach(() => {
  cleanup();
  discardUnsettled();
  Reflect.deleteProperty(document, "execCommand");
});

let onSend: ReturnType<typeof vi.fn<(text: string) => void>>;
beforeEach(() => {
  onSend = vi.fn();
  useSession.getState().setSession(TEST_ACCOUNT.user, TEST_ACCOUNT.workspace);
});

function show(locale: "en" | "vi" = "en") {
  const { runtime } = createTestRuntime({ demo: false, locale });
  renderScreen(runtime, <Composer draftKey="room:format" placeholder="Message" onSend={(text) => onSend(text)} />, "/");
}
const box = () => screen.getByRole("textbox") as HTMLTextAreaElement;
function write(text: string, start = 0, end = text.length) {
  fireEvent.change(box(), { target: { value: text } });
  box().focus();
  box().setSelectionRange(start, end);
}
const open = () => fireEvent.click(screen.getByRole("button", { name: "Aa, Text formatting" }));
const button = (name: string) => within(screen.getByRole("toolbar")).getByRole("button", { name });

describe("composer formatting", () => {
  it("formats from the keyboard, keeps the selection, and sends what it wrote", () => {
    show();
    write("hello world", 0, 5);
    const allowed = fireEvent.keyDown(box(), { key: "b", ctrlKey: true });
    expect(allowed).toBe(false);
    expect(box().value).toBe("**hello** world");
    expect([box().selectionStart, box().selectionEnd]).toEqual([2, 7]);
    fireEvent.keyDown(box(), { key: "Enter" });
    expect(onSend).toHaveBeenCalledWith("**hello** world");
  });

  it("uses Command on macOS and leaves Control alone", () => {
    onMac();
    show();
    write("hello");
    expect(fireEvent.keyDown(box(), { key: "b", ctrlKey: true })).toBe(true);
    expect(box().value).toBe("hello");
    fireEvent.keyDown(box(), { key: "b", metaKey: true });
    expect(box().value).toBe("**hello**");
  });

  it("leaves the browser its own keys, and formats once while a key is held", () => {
    show();
    write("hello");
    expect(fireEvent.keyDown(box(), { key: "B", ctrlKey: true, shiftKey: true })).toBe(true);
    expect(fireEvent.keyDown(box(), { key: "e", ctrlKey: true })).toBe(true);
    expect(box().value).toBe("hello");
    fireEvent.keyDown(box(), { key: "i", ctrlKey: true });
    expect(fireEvent.keyDown(box(), { key: "i", ctrlKey: true, repeat: true })).toBe(false);
    expect(box().value).toBe("*hello*");
  });

  it("edits through the browser's own typing command, so its undo takes the format back", () => {
    const typed = vi.fn((_: string, __: boolean, text: string) => {
      box().setRangeText(text);
      box().dispatchEvent(new Event("input", { bubbles: true }));
      return true;
    });
    Object.defineProperty(document, "execCommand", { value: typed, configurable: true });
    show();
    write("hello");
    fireEvent.keyDown(box(), { key: "b", ctrlKey: true });
    expect(typed.mock.calls).toEqual([["insertText", false, "**hello**"]]);
    expect(box().value).toBe("**hello**");
  });

  it("neither formats nor sends while a Vietnamese word is being built", () => {
    show();
    write("tiê");
    fireEvent.compositionStart(box());
    expect(fireEvent.keyDown(box(), { key: "b", ctrlKey: true, isComposing: true })).toBe(true);
    expect(fireEvent.keyDown(box(), { key: "Enter", isComposing: true })).toBe(true);
    // WebKit: the key that ended the word, after the word has ended.
    fireEvent.compositionEnd(box());
    expect(fireEvent.keyDown(box(), { key: "Enter", keyCode: 229 })).toBe(true);
    expect(box().value).toBe("tiê");
    expect(onSend).not.toHaveBeenCalled();
  });

  it("formats from a button only after the word being built is finished", async () => {
    show();
    open();
    write("tiê");
    fireEvent.compositionStart(box());
    fireEvent.click(button("Bold"));
    expect(box().value).toBe("tiê");
    expect(document.activeElement).not.toBe(box());
    fireEvent.change(box(), { target: { value: "tiếng" } });
    box().setSelectionRange(0, 5);
    fireEvent.compositionEnd(box());
    await waitFor(() => expect(box().value).toBe("**tiếng**"));
    expect(document.activeElement).toBe(box());
  });

  it("keeps the toolbar closed until asked, then shows what the selection has", () => {
    show();
    expect(screen.queryByRole("toolbar")).toBeNull();
    const toggle = screen.getByRole("button", { name: "Aa, Text formatting" });
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    open();
    expect(toggle.getAttribute("aria-controls")).toBe(screen.getByRole("toolbar").id);
    write("hello");
    // A press never moves focus out of the text field.
    expect(fireEvent.mouseDown(button("Bold"))).toBe(false);
    fireEvent.click(button("Bold"));
    expect(box().value).toBe("**hello**");
    expect(document.activeElement).toBe(box());
    expect(button("Bold").getAttribute("aria-pressed")).toBe("true");
    expect(button("Italic").getAttribute("aria-pressed")).toBe("false");
    expect(button("Bold").getAttribute("aria-keyshortcuts")).toBe("Control+B");
    fireEvent.click(button("Bold"));
    expect(box().value).toBe("hello");
  });

  it("is one tab stop, moved through with arrows, Home and End", () => {
    show();
    open();
    const stops = () =>
      within(screen.getByRole("toolbar"))
        .getAllByRole("button")
        .filter((b) => b.tabIndex === 0);
    expect(stops()).toEqual([button("Bold")]);
    button("Bold").focus();
    const press = (key: string) => fireEvent.keyDown(document.activeElement as Element, { key });
    press("ArrowRight");
    expect(document.activeElement).toBe(button("Italic"));
    press("End");
    expect(document.activeElement).toBe(button("Code block"));
    press("ArrowRight");
    expect(document.activeElement).toBe(button("Bold"));
    press("ArrowLeft");
    expect(stops()).toEqual([button("Code block")]);
    press("Home");
    expect(document.activeElement).toBe(button("Bold"));
  });

  it("says why when a format cannot be used, until the text changes", () => {
    show();
    write("```\ncode\n```", 4, 8);
    fireEvent.keyDown(box(), { key: "b", ctrlKey: true });
    expect(box().value).toBe("```\ncode\n```");
    expect(screen.getByText("Code stays as typed. Select text outside it.")).toBeTruthy();
    fireEvent.change(box(), { target: { value: "code" } });
    expect(screen.queryByText(/Code stays as typed/)).toBeNull();
  });

  it("drops the note when the message is sent", () => {
    show();
    write("```\ncode\n```", 4, 8);
    fireEvent.keyDown(box(), { key: "b", ctrlKey: true });
    expect(screen.getByText(/Code stays as typed/)).toBeTruthy();
    fireEvent.keyDown(box(), { key: "Enter" });
    expect(onSend).toHaveBeenCalled();
    expect(box().value).toBe("");
    expect(screen.queryByText(/Code stays as typed/)).toBeNull();
  });

  it("speaks Vietnamese", () => {
    show("vi");
    fireEvent.click(screen.getByRole("button", { name: "Aa, Định dạng chữ" }));
    expect(button("Chữ đậm").title).toBe("Chữ đậm (Ctrl+B)");
    expect(button("Khối mã")).toBeTruthy();
  });
});
