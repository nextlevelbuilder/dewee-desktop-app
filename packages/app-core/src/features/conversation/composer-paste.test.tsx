// @vitest-environment jsdom
import { MAX_MEDIA_FILES } from "@dewee/core";
import { cleanup, fireEvent, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useSession } from "../../shell/session";
import { createTestRuntime, renderScreen, TEST_ACCOUNT } from "../start/test-runtime.test-utils";
import { Composer } from "./composer";
import { isSnippet, pasteLinkEdit, snippetName } from "./composer-paste";
import { discardUnsettled } from "./unsettled";

afterEach(() => {
  cleanup();
  discardUnsettled();
});

beforeEach(() => useSession.getState().setSession(TEST_ACCOUNT.user, TEST_ACCOUNT.workspace));

const apply = (value: string, start: number, end: number, url: string) => {
  const e = pasteLinkEdit(value, start, end, url);
  return e && value.slice(0, e.from) + e.text + value.slice(e.to);
};

describe("an address pasted over selected words", () => {
  it("links them, also in Vietnamese and inside a list", () => {
    expect(apply("read the docs now", 5, 13, "https://example.com/a")).toBe("read [the docs](https://example.com/a) now");
    expect(apply("- xem tài liệu", 6, 14, " https://example.com\n")).toBe("- xem [tài liệu](https://example.com)");
    expect(apply("wiki", 0, 4, "https://en.wikipedia.org/wiki/A_(b)")).toBe("[wiki](https://en.wikipedia.org/wiki/A_%28b%29)");
  });

  it.each([
    ["nothing is selected", "words", 2, 2, "https://example.com"],
    ["the paste is not an address", "words", 0, 5, "see https://example.com"],
    ["the address runs a script", "words", 0, 5, "javascript:alert(1)"],
    ["the selection is an address", "https://a.example", 0, 17, "https://example.com"],
    ["the selection is in a code block", "```\nwords\n```", 4, 9, "https://example.com"],
    ["the selection has two lines", "one\ntwo", 0, 7, "https://example.com"],
  ])("pastes as usual when %s", (_why, value, start, end, url) => {
    expect(pasteLinkEdit(value, start, end, url)).toBeNull();
  });
});

describe("a long paste", () => {
  it("counts as long past 2,000 characters or 40 lines, and not at them", () => {
    expect(isSnippet("a".repeat(2000))).toBe(false);
    expect(isSnippet("a".repeat(2001))).toBe(true);
    expect(isSnippet("a\r\n".repeat(40))).toBe(false);
    expect(isSnippet("a\n".repeat(41))).toBe(true);
    expect(snippetName(["snippet.txt", "snippet-2.txt"])).toBe("snippet-3.txt");
  });

  const upload = vi.fn((_: unknown) => new Promise<never>(() => {}));
  function show(locale: "en" | "vi" = "en", attachments = true) {
    upload.mockClear();
    const { runtime } = createTestRuntime({ demo: false, locale });
    runtime.transport = { ...runtime.transport, request: <T,>(_: string, params?: unknown) => upload(params) as Promise<T> };
    runtime.capabilities = { get: (id) => (id === "attachments" && attachments ? "live" : "gated"), subscribe: () => () => {} };
    renderScreen(runtime, <Composer draftKey="room:paste" placeholder="Message" onSend={() => {}} />, "/");
  }
  const box = () => screen.getByRole("textbox") as HTMLTextAreaElement;
  /** The paste event, then what the browser does with it unless it was stopped. */
  function paste(words: string, value: string) {
    const clipboardData = { files: [], types: ["text/plain"], getData: () => words };
    if (fireEvent.paste(box(), { clipboardData })) fireEvent.change(box(), { target: { value } });
  }
  const long = "line\n".repeat(50);
  const attach = () => screen.queryByRole("button", { name: "Attach as a file" });

  it("stays in the field, and moves to a text file on request", async () => {
    show();
    paste(long, `see ${long}`);
    expect(box().value).toBe(`see ${long}`);
    expect(screen.getByText("Long text pasted (50 lines).")).toBeTruthy();
    fireEvent.click(attach() as HTMLElement);
    expect(box().value).toBe("see ");
    expect(screen.getByText("snippet.txt")).toBeTruthy();
    expect(attach()).toBeNull();
    const { file, fileName } = (upload.mock.calls[0] ?? [])[0] as { file: File; fileName: string };
    expect([fileName, file.type, await file.text()]).toEqual(["snippet.txt", "text/plain", long]);
  });

  it("keeps the pasted text, and offers no file, once the message holds all the files it can", () => {
    show();
    paste(long, long);
    const files = Array.from({ length: MAX_MEDIA_FILES }, (_, i) => new File(["x"], `f${i}.txt`, { type: "text/plain" }));
    fireEvent.paste(box(), { clipboardData: { files, types: ["Files"], getData: () => "" } });
    expect(screen.getByText(`f${MAX_MEDIA_FILES - 1}.txt`)).toBeTruthy();
    expect(attach()).toBeNull();
    expect(box().value).toBe(long);
    // Room made again, the offer is back.
    fireEvent.click(screen.getByRole("button", { name: /^(Remove|Stop uploading) f0\.txt/ }));
    fireEvent.click(attach() as HTMLElement);
    expect(box().value).toBe("");
    expect(screen.getByText("snippet.txt")).toBeTruthy();
  });

  it("stays as text when kept, and says so in Vietnamese too", () => {
    show("vi");
    paste(long, long);
    expect(screen.getByText("Bạn vừa dán một đoạn dài (50 dòng).")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Giữ nguyên chữ" }));
    expect(box().value).toBe(long);
    expect(screen.queryByRole("button", { name: "Đính kèm thành tệp" })).toBeNull();
  });

  it("withdraws the offer once the pasted text is changed", () => {
    show();
    paste(long, long);
    fireEvent.change(box(), { target: { value: "shorter" } });
    expect(attach()).toBeNull();
  });

  it("offers nothing for a short paste, a plain paste, or where files are off", () => {
    show();
    paste("short", "short");
    expect(attach()).toBeNull();
    fireEvent.keyDown(box(), { key: "V", ctrlKey: true, shiftKey: true });
    paste(long, long);
    expect(attach()).toBeNull();
    cleanup();
    discardUnsettled();
    show("en", false);
    paste(long, long);
    expect(attach()).toBeNull();
  });

  it("links selected words with a pasted address, unless the paste is plain", () => {
    show();
    fireEvent.change(box(), { target: { value: "the docs" } });
    box().setSelectionRange(0, 8);
    paste("https://example.com", "unused");
    expect(box().value).toBe("[the docs](https://example.com)");
    fireEvent.change(box(), { target: { value: "the docs" } });
    box().setSelectionRange(0, 8);
    fireEvent.keyDown(box(), { key: "V", metaKey: true, shiftKey: true });
    paste("https://example.com", "https://example.com");
    expect(box().value).toBe("https://example.com");
  });
});
