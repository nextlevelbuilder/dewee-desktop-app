// @vitest-environment jsdom
import { createCapabilities, createFixtureTransport, createPreferences, type Locale, memoryStorage } from "@dewee/core";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import type { ComponentProps } from "react";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RuntimeProvider } from "../../runtime";
import { useSession } from "../../shell/session";
import { RoomSidebar } from "./room-sidebar";
import { filterMatches } from "./sidebar-filter";

const NAMES = ["Báo giá Đông Á", "# kỹ-thuật", "Weekly report"];
const entries = NAMES.map((label, i) => ({ id: `s${i}`, label, href: `/chat/s${i}` }));
const more = { loading: false, failed: false, load: vi.fn() };
const A = { id: "ws-a", name: "A" };

function sidebar(over: Partial<ComponentProps<typeof RoomSidebar>> = {}, locale: Locale = "en") {
  return (
    <RuntimeProvider
      runtime={{
        platform: "web",
        demo: false,
        transport: createFixtureTransport({}),
        capabilities: createCapabilities({ chat: "live" }),
        preferences: createPreferences(memoryStorage(), locale),
        openExternal: () => {},
      }}
    >
      <MemoryRouter>
        <RoomSidebar
          title="Conversations"
          entries={entries}
          status="success"
          onRetry={() => {}}
          agents={[{ id: "a1", name: "Trợ lý Đặt hàng" }]}
          agentsStatus="success"
          onRetryAgents={() => {}}
          {...over}
        />
        <textarea aria-label="Composer" />
      </MemoryRouter>
    </RuntimeProvider>
  );
}

const field = () => screen.getByRole<HTMLInputElement>("searchbox", { name: "Filter conversations and agents" });
const type = (value: string) => fireEvent.change(field(), { target: { value } });
const composer = () => screen.getByRole("textbox", { name: "Composer" });
/** The key as a US keyboard sends it: Shift+2 types "@". */
const press = (target: Element = document.activeElement ?? document.body) =>
  fireEvent.keyDown(target, { key: "@", code: "Digit2", ctrlKey: true, shiftKey: true });
const pressEscape = () => fireEvent.keyDown(document.activeElement as Element, { key: "Escape" });
const shown = () => NAMES.filter((name) => screen.queryByRole("link", { name }));
const status = () => document.querySelector("aside > [role=status]")?.textContent;

beforeEach(() => useSession.getState().setSession({ id: "me", name: "Duy" }, A));
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("filterMatches", () => {
  it.each([
    ["Báo giá Đông Á", "bao gia dong a"],
    ["Báo giá Đông Á", "ĐÔNG"],
    ["Dong bo kho", "đồng bộ"],
    ["Báo giá Đông Á".normalize("NFD"), "giá đông"],
    ["Báo giá", "báo giá".normalize("NFD")],
    ["# kỹ-thuật", "ky thuat"],
    ["# kỹ-thuật", "kỹ-th"],
    ["# kỹ-thuật", "#"],
    ["C++ review", "c++"],
  ])("finds %s by %s", (name, typed) => expect(filterMatches(name, typed)).toBe(true));

  it.each([
    ["# kỹ-thuật", "kế toán"],
    ["Weekly report", "?"],
    ["Báo giá", "gia bao"],
  ])("does not find %s by %s", (name, typed) => expect(filterMatches(name, typed)).toBe(false));
});

describe("the conversation list's filter", () => {
  it("narrows conversations and agents without accents, and says how many matched", () => {
    render(sidebar());
    type("dong");
    expect(shown()).toEqual(["Báo giá Đông Á"]);
    expect(screen.queryByRole("navigation", { name: "Agents" })).toBeNull();
    expect(status()).toBe("1 match");
    type("dat hang");
    expect(within(screen.getByRole("navigation", { name: "Agents" })).getByRole("link", { name: /Trợ lý Đặt hàng/ })).toBeTruthy();
    // Said without the query, so typing on does not read it out again with every key.
    expect(status()).toBe("No conversation matches. 1 match");
    type("  ");
    expect(shown()).toEqual(NAMES);
    expect(status()).toBe("");
  });

  it("claims only the loaded conversations were searched while more can be loaded", () => {
    const view = render(sidebar({ more }));
    type("zalo");
    const list = screen.getByRole("navigation", { name: "Conversations" });
    expect(within(list).getByText(/^No loaded conversation matches “zalo”\. Only the conversations loaded so far/)).toBeTruthy();
    fireEvent.click(within(list).getByRole("button", { name: "Show more" }));
    expect(more.load).toHaveBeenCalledOnce();
    // The rest arrived: now all of them were searched.
    view.rerender(sidebar());
    expect(within(list).getByText("No conversation matches “zalo”.")).toBeTruthy();
    view.rerender(sidebar({ entries: [...entries, { id: "s9", label: "Zalo OA", href: "/chat/s9" }] }));
    expect(within(list).getByRole("link", { name: "Zalo OA" })).toBeTruthy();
    expect(within(list).queryByText(/matches “zalo”/)).toBeNull();
  });

  it("keeps focus in the list when the last page arrives and the filter hides it all", () => {
    const view = render(sidebar({ more }));
    type("zalo");
    screen.getByRole("button", { name: "Show more" }).focus();
    view.rerender(sidebar());
    expect(document.activeElement).toBe(field());
  });

  it("does not claim nothing matched when the list itself could not be read", () => {
    render(sidebar({ entries: [], status: "error", error: new Error("socket closed") }));
    type("zalo");
    expect(screen.getByRole("alert").textContent).toContain("Couldn't load conversations.");
    expect(status()).toContain("Only the conversations loaded so far were searched");
  });

  it("opens from the message field by its key, and Escape clears it and goes back there", () => {
    render(sidebar());
    composer().focus();
    expect(press()).toBe(false);
    expect(document.activeElement).toBe(field());
    type("bao");
    expect(shown()).toEqual(["Báo giá Đông Á"]);
    expect(pressEscape()).toBe(false);
    expect(field().value).toBe("");
    expect(shown()).toEqual(NAMES);
    expect(document.activeElement).toBe(composer());
  });

  it("goes back from a result too, and stays in the field when there is nowhere to go back to", () => {
    render(sidebar());
    composer().focus();
    press();
    type("bao");
    screen.getByRole("link", { name: "Báo giá Đông Á" }).focus();
    pressEscape();
    expect(field().value).toBe("");
    expect(document.activeElement).toBe(composer());

    composer().blur();
    press(document.body);
    type("bao");
    pressEscape();
    expect(field().value).toBe("");
    expect(document.activeElement).toBe(field());
    // Nothing left to clear: the key is free for whatever else is open.
    expect(pressEscape()).toBe(true);
  });

  it("leaves Escape to an input method that is composing, and its key to an open dialog", () => {
    render(sidebar());
    type("bao");
    field().focus();
    fireEvent.keyDown(field(), { key: "Escape", isComposing: true });
    expect(field().value).toBe("bao");
    composer().focus();
    const dialog = document.createElement("div");
    dialog.setAttribute("aria-modal", "true");
    document.body.append(dialog);
    expect(press()).toBe(true);
    expect(document.activeElement).toBe(composer());
    dialog.remove();
  });

  it("offers a clear button only while something is typed", () => {
    render(sidebar());
    expect(screen.queryByRole("button", { name: "Clear the filter (Esc)" })).toBeNull();
    type("bao");
    fireEvent.click(screen.getByRole("button", { name: "Clear the filter (Esc)" }));
    expect(shown()).toEqual(NAMES);
    expect(document.activeElement).toBe(field());
  });

  it.each([
    ["the workspace changes", () => useSession.getState().setSession({ id: "me", name: "Duy" }, { id: "ws-b", name: "B" })],
    ["the account changes", () => useSession.getState().setSession({ id: "you", name: "Mai" }, A)],
    ["the person signs out", () => useSession.getState().setSession(null, null)],
  ])("forgets what was typed when %s", (_, change) => {
    render(sidebar());
    type("bao");
    act(change);
    expect(field().value).toBe("");
    act(() => useSession.getState().setSession({ id: "me", name: "Duy" }, A));
    expect(field().value).toBe("");
  });

  it("reads in Vietnamese", () => {
    render(sidebar({ more }, "vi"));
    fireEvent.change(screen.getByRole("searchbox", { name: "Lọc cuộc trò chuyện và agent" }), { target: { value: "zalo" } });
    expect(status()).toBe("Không có cuộc trò chuyện đã tải nào khớp. Chỉ tìm trong các cuộc trò chuyện đã tải.");
  });

  it("is absent while there is nothing to filter", () => {
    render(sidebar({ entries: [], agents: [] }));
    expect(screen.queryByRole("search")).toBeNull();
  });
});
