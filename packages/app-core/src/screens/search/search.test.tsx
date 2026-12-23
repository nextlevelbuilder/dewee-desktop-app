// @vitest-environment jsdom
import { type FeatureId, type GateReason, RpcError } from "@dewee/core";
import { act, cleanup, fireEvent, screen, within } from "@testing-library/react";
import { useLocation, useNavigate } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type Handlers, renderScreen } from "../../features/agents/screen-test-harness";
import { signOutAccount, verifiedKey } from "../../features/conversation/verified-key";
import { SignInAdapterProvider } from "../../features/start/sign-in-adapter";
import type { SignedInAccount } from "../../features/start/sign-in-flow";
import { createFakeAdapter, TEST_ACCOUNT } from "../../features/start/test-runtime.test-utils";
import { useSession } from "../../shell/session";
import SearchScreen from ".";
import {
  clearRecentSearches,
  MAX_RECENT_LISTS,
  MAX_RECENT_SEARCHES,
  RECENT_SEARCHES_PART,
  recentSearches,
  rememberSearch,
} from "./recent-searches";
import { SEARCH_DEBOUNCE_MS } from "./use-workspace-search";

/** Where the app went: the route renders the screen and this probe at every path. */
function Probe() {
  const { pathname, search } = useLocation();
  return <output data-testid="at">{`${pathname}${search}`}</output>;
}

const LIVE = { search: "live", chat: "live" } as const;
const show = (
  handlers: Handlers,
  path = "/search",
  options: { live?: boolean; locale?: "en" | "vi"; reasons?: Partial<Record<FeatureId, GateReason>> } = {},
) =>
  renderScreen(
    <>
      <SearchScreen />
      <Probe />
    </>,
    {
      handlers,
      path,
      route: "*",
      capabilities: options.live === false ? { chat: "live" } : LIVE,
      reasons: options.reasons,
      locale: options.locale,
    },
  );
const searches = (request: { mock: { calls: unknown[][] } }) => request.mock.calls.filter((c) => c[0] === "search.query").map((c) => c[1]);
const box = () => screen.getByRole("searchbox") as HTMLInputElement;
const type = (value: string) => fireEvent.change(box(), { target: { value } });
const at = () => screen.getByTestId("at").textContent;

const seg = (text: string, match = false) => ({ text, match });
const section = (scope: string, status: string, results: unknown[] = [], extra: Record<string, unknown> = {}) => ({
  scope,
  status,
  total: results.length,
  total_capped: false,
  results,
  ...extra,
});
const DOC = "0b6c1f2a-3d4e-4f50-8a1b-2c3d4e5f6a7b";
const TASK = "1a2b3c4d-5e6f-4a1b-9c2d-3e4f5a6b7c8d";
const TEAM = "9f8e7d6c-5b4a-4c3d-8e2f-1a0b9c8d7e6f";
const doc = { id: DOC, kind: "knowledge_document", title: [seg("Báo giá "), seg("Đà Nẵng", true)], updated_at: "2026-12-15T08:00:00Z" };
const task = {
  id: "2b3c4d5e-6f7a-4b8c-9d0e-1f2a3b4c5d6e",
  kind: "task",
  title: [seg("Gửi báo giá", true)],
  snippet: [seg("cho khách "), seg("Đà Nẵng", true)],
};
const teamTask = { id: TASK, kind: "team_task", title: [seg("Team báo giá", true)], open: { team_id: TEAM } };
const agent = { id: "uuid-agent", kind: "agent", title: [seg("Sales", true)], open: { agent_key: "sales-bot" } };
const lost = { id: "tt-2", kind: "team_task", title: [seg("No team hint", true)] };
const answer = (...sections: unknown[]) => ({ sections });

/** Moves to another search, and back, from outside the search box. */
function Elsewhere() {
  const navigate = useNavigate();
  return (
    <>
      <button type="button" onClick={() => navigate("/search?q=outside")}>
        outside
      </button>
      <button type="button" onClick={() => navigate(-1)}>
        back
      </button>
    </>
  );
}

describe("Search screen with the workspace search", () => {
  const flush = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
  beforeEach(() => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    useSession.getState().setSession({ id: "me-1", name: "An" }, { id: "ws-1", name: "Acme" });
  });
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  it("sends nothing while the server does not offer search, and still matches commands", async () => {
    const { request } = show({ "search.query": () => answer() }, "/search", { live: false });
    type("conversation");
    await flush(SEARCH_DEBOUNCE_MS * 2);
    expect(searches(request)).toEqual([]);
    expect(screen.getByRole("link", { name: /^Start a new conversation/ }).getAttribute("href")).toBe("/chat/new");
  });

  it("waits for typing to pause and sends the normalized query once, for every section", async () => {
    const { request } = show({ "search.query": () => answer(section("knowledge", "ok", [doc])) });
    type("  da");
    type(`  ${"da nang".normalize("NFD")} `);
    await flush(SEARCH_DEBOUNCE_MS - 50);
    expect(searches(request)).toEqual([]);
    await flush(100);
    expect(searches(request)).toEqual([{ q: "da nang", scopes: ["knowledge", "tasks", "team_tasks", "agents"] }]);
  });

  it("shows the server's highlights as sent, without matching again here", async () => {
    show({ "search.query": () => answer(section("knowledge", "ok", [doc]), section("tasks", "ok", [task])) }, "/search?q=da%20nang");
    await flush(SEARCH_DEBOUNCE_MS + 50);
    const marks = [...document.querySelectorAll("mark.hl")].map((m) => m.textContent);
    expect(marks).toEqual(["Đà Nẵng", "Gửi báo giá", "Đà Nẵng"]);
    expect(screen.getByRole("link", { name: /Báo giá Đà Nẵng/ }).getAttribute("href")).toBe(`/knowledge/${DOC}`);
  });

  it("explains each section's state, with no count for a section this person may not search", async () => {
    const { request } = show(
      {
        "search.query": (params) =>
          (params as { scopes: string[] }).scopes.length === 1
            ? answer(section("team_tasks", "ok", [teamTask]))
            : answer(
                section("knowledge", "forbidden", [], { total: 9 }),
                section("tasks", "partial", [task], { total: 1000, total_capped: true }),
                section("team_tasks", "timeout"),
                section("agents", "off"),
              ),
      },
      "/search?q=bao%20gia",
    );
    await flush(SEARCH_DEBOUNCE_MS + 50);
    const region = (name: string) => within(screen.getByRole("region", { name }));
    expect(region("Knowledge").getByText("You don't have access to search this")).toBeTruthy();
    expect(region("Knowledge").queryByRole("link", { name: "Sign in again" })).toBeNull();
    expect(screen.queryByText("9")).toBeNull();
    expect(screen.getByText("1000+")).toBeTruthy();
    expect(region("Your tasks").getByText("Some results couldn't be loaded")).toBeTruthy();
    expect(region("Team tasks").getByText("Couldn't search this right now")).toBeTruthy();
    // A partial section keeps what arrived.
    expect(screen.getByRole("link", { name: /Gửi báo giá/ })).toBeTruthy();
    expect(region("Agents").getByText("Search here is off on this server")).toBeTruthy();
    // Try again asks the failed section alone, from its first page.
    const timedOut = screen.getByRole("region", { name: "Team tasks" });
    fireEvent.click(timedOut.querySelector("button") as HTMLButtonElement);
    await flush(50);
    expect(searches(request).at(-1)).toEqual({ q: "bao gia", scopes: ["team_tasks"] });
    expect(screen.getByRole("link", { name: /Team báo giá/ }).getAttribute("href")).toBe(`/tasks/${TASK}?team=${TEAM}`);
  });

  it("reads one section further with its cursor and the same query", async () => {
    const { request } = show(
      {
        "search.query": (params) =>
          (params as { cursor?: string }).cursor
            ? answer(section("agents", "ok", [{ ...agent, id: "uuid-2", title: [seg("Support", true)], open: { agent_key: "support" } }]))
            : answer(section("agents", "ok", [agent], { total: 2, next_cursor: "c-1" })),
      },
      "/search?q=sa&scope=people",
    );
    await flush(SEARCH_DEBOUNCE_MS + 50);
    expect(searches(request)).toEqual([{ q: "sa", scopes: ["agents"] }]);
    fireEvent.click(screen.getByRole("button", { name: "Show more" }));
    await flush(50);
    expect(searches(request).at(-1)).toEqual({ q: "sa", scopes: ["agents"], cursor: "c-1" });
    expect(screen.getByRole("link", { name: /Support/ }).getAttribute("href")).toBe("/agents/support");
    expect(screen.queryByRole("button", { name: "Show more" })).toBeNull();
    expect(document.activeElement).toBe(box());
  });

  it("opens results from the keyboard by their own target, an agent by its key, and never guesses one", async () => {
    show({ "search.query": () => answer(section("team_tasks", "ok", [lost]), section("agents", "ok", [agent])) }, "/search?q=sales");
    await flush(SEARCH_DEBOUNCE_MS + 50);
    expect(screen.getByText("Can't be opened here")).toBeTruthy();
    fireEvent.keyDown(box(), { key: "Enter" });
    expect(at()).toBe("/search?q=sales");
    fireEvent.keyDown(box(), { key: "ArrowDown" });
    fireEvent.keyDown(box(), { key: "Enter" });
    expect(at()).toBe("/agents/sales-bot");
  });

  it("asks for at least 2 characters and sends nothing shorter", async () => {
    const { request } = show({ "search.query": () => answer() });
    type(" đ ");
    await flush(SEARCH_DEBOUNCE_MS * 2);
    expect(screen.getByText("Type at least 2 characters")).toBeTruthy();
    expect(searches(request)).toEqual([]);
  });

  /**
   * Keys as a browser sends them: each one edits what the box holds at that moment, and nothing
   * waits for the app between two of them (`act` would, and so hide a box that falls behind).
   */
  const burst = async (keys: string, first?: () => void) => {
    const env = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean };
    const before = env.IS_REACT_ACT_ENVIRONMENT;
    const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    env.IS_REACT_ACT_ENVIRONMENT = false;
    try {
      first?.();
      for (const key of keys) {
        setValue?.call(box(), box().value + key);
        box().dispatchEvent(new Event("input", { bubbles: true }));
      }
    } finally {
      env.IS_REACT_ACT_ENVIRONMENT = before;
    }
    await flush(0);
  };

  it("keeps every letter typed faster than the address follows", async () => {
    show({}, "/search", { live: false });
    await burst("báo giá");
    expect(box().value).toBe("báo giá");
    await flush(SEARCH_DEBOUNCE_MS);
    expect(box().value).toBe("báo giá");
    expect(new URLSearchParams(at()?.split("?")[1]).get("q")).toBe("báo giá");
  });

  it("keeps the text just typed when a chip is chosen right after it", async () => {
    show({}, "/search", { live: false });
    await burst("sale");
    fireEvent.click(screen.getByRole("button", { name: "Tasks" }));
    await flush(0);
    expect(box().value).toBe("sale");
    expect(at()).toBe("/search?q=sale&scope=tasks");
  });

  it("keeps a chip chosen right before the next letters", async () => {
    show({}, "/search", { live: false });
    await burst("sa", () => screen.getByRole("button", { name: "Tasks" }).click());
    await burst("le");
    expect(box().value).toBe("sale");
    expect(at()).toBe("/search?q=sale&scope=tasks");
  });

  it("follows the address when it changes from outside the box", async () => {
    renderScreen(
      <>
        <SearchScreen />
        <Elsewhere />
      </>,
      { handlers: {}, path: "/search", route: "*", capabilities: { chat: "live" } },
    );
    type("typed");
    fireEvent.click(screen.getByRole("button", { name: "outside" }));
    expect(box().value).toBe("outside");
    fireEvent.click(screen.getByRole("button", { name: "back" }));
    await flush(50);
    expect(box().value).toBe("typed");
  });

  it("sends nothing while an input method is composing", async () => {
    const { request } = show({ "search.query": () => answer() });
    fireEvent.compositionStart(box());
    type("vie");
    await flush(SEARCH_DEBOUNCE_MS * 2);
    expect(searches(request)).toEqual([]);
    // Enter confirms the composition, not a result.
    fireEvent.keyDown(box(), { key: "Enter", isComposing: true });
    type("việt");
    fireEvent.compositionEnd(box());
    await flush(SEARCH_DEBOUNCE_MS + 50);
    expect(searches(request)).toEqual([{ q: "việt", scopes: ["knowledge", "tasks", "team_tasks", "agents"] }]);
  });

  it("drops results on a workspace switch and asks the new workspace", async () => {
    const { request } = show({ "search.query": () => answer(section("knowledge", "ok", [doc])) }, "/search?q=bao%20gia");
    await flush(SEARCH_DEBOUNCE_MS + 50);
    expect(screen.getByRole("link", { name: /Báo giá/ })).toBeTruthy();
    act(() => useSession.getState().setSession({ id: "me-1", name: "An" }, { id: "ws-2", name: "Other" }));
    expect(screen.queryByRole("link", { name: /Báo giá/ })).toBeNull();
    await flush(50);
    expect(searches(request)).toHaveLength(2);
  });

  it("removes results a recheck refuses, and never sends a failed search again by itself", async () => {
    let refuse = false;
    const { request } = show(
      {
        "search.query": () => {
          if (refuse) throw new RpcError({ code: "PERMISSION_DENIED", message: "No.", details: { relayCode: "forbidden" } });
          return answer(section("knowledge", "ok", [doc]));
        },
      },
      "/search?q=bao%20gia",
    );
    await flush(SEARCH_DEBOUNCE_MS + 50);
    expect(screen.getByRole("link", { name: /Báo giá/ })).toBeTruthy();
    refuse = true;
    await flush(60_000);
    expect(screen.queryByRole("link", { name: /Báo giá/ })).toBeNull();
    const sent = searches(request).length;
    await flush(5 * 60_000);
    expect(searches(request)).toHaveLength(sent);
  });

  it("does not send a search that failed with 503 again by itself", async () => {
    const { request } = show(
      {
        "search.query": () => {
          throw new RpcError({ code: "UNAVAILABLE", message: "Down.", retryable: true });
        },
      },
      "/search?q=bao%20gia",
    );
    await flush(SEARCH_DEBOUNCE_MS + 30_000);
    expect(searches(request)).toHaveLength(1);
    expect(screen.getByRole("button", { name: /Try again/ })).toBeTruthy();
  });

  it("says message search is not offered yet, and searches nothing for it", async () => {
    const { request } = show({ "search.query": () => answer() }, "/search?q=bao%20gia&scope=messages");
    await flush(SEARCH_DEBOUNCE_MS * 2);
    expect(screen.getByText("Message search isn't available yet")).toBeTruthy();
    expect(searches(request)).toEqual([]);
  });

  it("asks only the task sections from the Tasks chip and names them in Vietnamese", async () => {
    const { request } = show(
      { "search.query": () => answer(section("tasks", "ok", []), section("team_tasks", "forbidden")) },
      "/search?q=bao%20gia&scope=tasks",
      { locale: "vi" },
    );
    await flush(SEARCH_DEBOUNCE_MS + 50);
    expect(searches(request)).toEqual([{ q: "bao gia", scopes: ["tasks", "team_tasks"] }]);
    expect(within(screen.getByRole("region", { name: "Công việc của bạn" })).getByText("Không có kết quả")).toBeTruthy();
    expect(
      within(screen.getByRole("region", { name: "Công việc của nhóm" })).getByText("Bạn không có quyền tìm trong mục này"),
    ).toBeTruthy();
  });

  it("shows server text as isolated text: no bidi override reorders a row and markup stays text", async () => {
    const spoof = { id: TASK, kind: "task", title: [seg("invoice\u202Efdp", true), seg(".exe")], snippet: [seg("<b>bold</b>\nnext")] };
    show({ "search.query": () => answer(section("tasks", "ok", [spoof])) }, "/search?q=invoice");
    await flush(SEARCH_DEBOUNCE_MS + 50);
    const link = screen.getByRole("link", { name: /invoicefdp\.exe/ });
    expect(link.textContent).not.toMatch(/\u202E/);
    expect(link.querySelector("b")).toBeNull();
    expect(link.textContent).toContain("<b>bold</b> next");
    for (const text of link.querySelectorAll("[dir=auto]")) expect((text as HTMLElement).style.unicodeBidi).toBe("isolate");
    expect(link.querySelectorAll("[dir=auto]")).toHaveLength(2);
  });

  it("never says there are no results before the search for what was typed is sent", async () => {
    const { request } = show({ "search.query": () => answer(section("knowledge", "ok", [doc])) });
    type("zzqx");
    await flush(100);
    expect(searches(request)).toEqual([]);
    expect(screen.queryByText(/No results/)).toBeNull();
    expect(screen.getAllByRole("status").map((s) => s.textContent)).toContain("Searching…");
    await flush(SEARCH_DEBOUNCE_MS + 50);
    expect(searches(request)).toHaveLength(1);
    await flush(50);
    expect(screen.getByRole("link", { name: /Báo giá/ })).toBeTruthy();
  });

  it("offers to sign in again for a section this sign-in does not cover", async () => {
    show({ "search.query": () => answer(section("knowledge", "forbidden"), section("tasks", "ok", [])) }, "/search?q=bao%20gia", {
      reasons: { knowledge: "scope-required" },
    });
    await flush(SEARCH_DEBOUNCE_MS + 50);
    const knowledge = within(screen.getByRole("region", { name: "Knowledge" }));
    expect(knowledge.getByText("Your sign-in doesn't include this. Sign in again to search it.")).toBeTruthy();
    fireEvent.click(knowledge.getByRole("link", { name: "Sign in again" }));
    expect(at()).toBe("/login");
  });

  it("offers to sign in again when the search itself needs a scope this sign-in lacks", async () => {
    const { request } = show(
      {
        "search.query": () => {
          throw new RpcError({ code: "PERMISSION_DENIED", message: "No.", details: { relayCode: "scope_required" } });
        },
      },
      "/search?q=bao%20gia",
    );
    await flush(SEARCH_DEBOUNCE_MS + 50);
    expect(screen.getByText("Your sign-in doesn't include this")).toBeTruthy();
    expect(screen.getByRole("link", { name: "Sign in again" })).toBeTruthy();
    expect(searches(request)).toHaveLength(1);
  });

  it("asks for 2 characters only under a chip the server searches", async () => {
    show({ "search.query": () => answer() }, "/search?q=r&scope=commands");
    await flush(SEARCH_DEBOUNCE_MS * 2);
    expect(screen.queryByText("Type at least 2 characters")).toBeNull();
  });

  it("does not open an older search's result with Enter while the new text is still to be sent", async () => {
    show({ "search.query": () => answer(section("agents", "ok", [agent])) }, "/search?q=sales");
    await flush(SEARCH_DEBOUNCE_MS + 50);
    type("zzqx");
    fireEvent.keyDown(box(), { key: "Enter" });
    expect(at()).toBe("/search?q=zzqx");
  });

  it("leaves the Enter that confirms a composition in WebKit alone", async () => {
    show({ "search.query": () => answer(section("agents", "ok", [agent])) }, "/search?q=sales");
    await flush(SEARCH_DEBOUNCE_MS + 50);
    fireEvent.keyDown(box(), { key: "Enter", keyCode: 229 });
    expect(at()).toBe("/search?q=sales");
  });

  it("leaves the Escape that cancels a composition to the input method", () => {
    show({ "search.query": () => answer() }, "/search?q=sales");
    fireEvent.keyDown(box(), { key: "Escape", isComposing: true });
    fireEvent.keyDown(box(), { key: "Escape", keyCode: 229 });
    expect(at()).toBe("/search?q=sales");
    fireEvent.keyDown(box(), { key: "Escape" });
    expect(at()).toBe("/search");
  });

  it("clears the search with Escape from a chip too", async () => {
    show({ "search.query": () => answer() }, "/search?q=sales");
    const chip = screen.getByRole("button", { name: "Tasks" });
    chip.focus();
    fireEvent.keyDown(chip, { key: "Escape" });
    expect(at()).toBe("/search");
    expect(document.activeElement).toBe(box());
  });
});

describe("Recent searches", () => {
  const flush = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
  const keyOf = (account: SignedInAccount) => verifiedKey(account, RECENT_SEARCHES_PART);
  const OTHER_WS: SignedInAccount = { ...TEST_ACCOUNT, workspace: { id: "ws-other", name: "Other" } };
  const OTHER_PERSON: SignedInAccount = { ...TEST_ACCOUNT, id: "acc-2", user: { id: "u-2", name: "Minh" } };
  const HOME = keyOf(TEST_ACCOUNT);

  function open(path = "/search", locale: "en" | "vi" = "en") {
    const fake = createFakeAdapter({}, { status: "signed-in", account: TEST_ACCOUNT });
    useSession.getState().setSession(TEST_ACCOUNT.user, TEST_ACCOUNT.workspace);
    const shown = renderScreen(
      <SignInAdapterProvider adapter={fake.adapter}>
        <SearchScreen />
        <Probe />
      </SignInAdapterProvider>,
      { handlers: { "search.query": () => answer(section("agents", "ok", [agent])) }, path, route: "*", capabilities: LIVE, locale },
    );
    const switchTo = (account: SignedInAccount) =>
      act(() => {
        fake.setSession({ status: "signed-in", account });
        useSession.getState().setSession(account.user, account.workspace);
      });
    return { ...shown, fake, switchTo };
  }
  const list = (name = "Recent searches") => screen.queryByRole("region", { name });

  beforeEach(() => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    localStorage.clear();
    sessionStorage.clear();
  });
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    for (const a of [TEST_ACCOUNT, OTHER_WS, OTHER_PERSON]) clearRecentSearches(keyOf(a));
  });

  it("remembers a search once one of its results is opened, and searches it again from the keyboard", async () => {
    const { request } = open("/search?q=sales");
    await flush(SEARCH_DEBOUNCE_MS + 50);
    // Text only typed is not kept: it would fill the list with half-typed words.
    expect(recentSearches(HOME)).toEqual([]);
    fireEvent.keyDown(box(), { key: "Enter" });
    expect(at()).toBe("/agents/sales-bot");
    expect(recentSearches(HOME)).toEqual(["sales"]);
    cleanup();
    open();
    expect(within(list() as HTMLElement).getByRole("button", { name: /^sales/ })).toBeTruthy();
    fireEvent.keyDown(box(), { key: "Enter" });
    expect(at()).toBe("/search?q=sales");
    expect(document.activeElement).toBe(box());
    expect(list()).toBeNull();
    expect(searches(request)).toHaveLength(1);
  });

  it("remembers a search whose result was clicked, and not one that only led to a command", async () => {
    open("/search?q=sales");
    await flush(SEARCH_DEBOUNCE_MS + 50);
    fireEvent.click(screen.getByRole("link", { name: /Sales/ }));
    expect(recentSearches(HOME)).toEqual(["sales"]);
    cleanup();
    open("/search?q=settings&scope=commands");
    fireEvent.click(screen.getByRole("link", { name: /Settings/ }));
    expect(recentSearches(HOME)).toEqual(["sales"]);
  });

  it("never shows one workspace's or person's searches in another", () => {
    rememberSearch(HOME, "báo giá");
    const { switchTo } = open();
    expect(list()).toBeTruthy();
    switchTo(OTHER_WS);
    expect(list()).toBeNull();
    switchTo(OTHER_PERSON);
    expect(list()).toBeNull();
    switchTo(TEST_ACCOUNT);
    expect(list()).toBeTruthy();
  });

  it("drops an account's searches in every workspace when it signs out, and no other account's", async () => {
    for (const a of [TEST_ACCOUNT, OTHER_WS, OTHER_PERSON]) rememberSearch(keyOf(a), "báo giá");
    const { fake } = open();
    await act(async () => {
      await signOutAccount(fake.adapter, TEST_ACCOUNT);
    });
    expect(list()).toBeNull();
    expect(recentSearches(HOME)).toEqual([]);
    expect(recentSearches(keyOf(OTHER_WS))).toEqual([]);
    expect(recentSearches(keyOf(OTHER_PERSON))).toEqual(["báo giá"]);
  });

  it("clears the list with its button and says so, in Vietnamese", () => {
    rememberSearch(HOME, "báo giá");
    open("/search", "vi");
    const clearButton = within(list("Tìm gần đây") as HTMLElement).getByRole("button", { name: "Xoá tìm kiếm gần đây" });
    // A real click or Enter leaves focus on the button, which then goes away with the list.
    clearButton.focus();
    expect(document.activeElement).toBe(clearButton);
    fireEvent.click(clearButton);
    expect(list("Tìm gần đây")).toBeNull();
    expect(recentSearches(HOME)).toEqual([]);
    expect(screen.getAllByRole("status").map((s) => s.textContent)).toContain("Đã xoá tìm kiếm gần đây");
    expect(document.activeElement).toBe(box());
  });

  it("keeps a short list, newest first, without repeats, too-short text or keys and tokens", () => {
    for (let i = 0; i < MAX_RECENT_SEARCHES + 3; i++) rememberSearch(HOME, `query ${i}`);
    rememberSearch(HOME, "  QUERY 5 ");
    rememberSearch(HOME, "x");
    // Assembled here so no secret-shaped literal is committed.
    rememberSearch(HOME, `token ${"ghp"}_${"a1".repeat(18)}`);
    rememberSearch(HOME, "a1b2".repeat(6));
    rememberSearch(null, "nobody");
    expect(recentSearches(HOME)).toHaveLength(MAX_RECENT_SEARCHES);
    expect(recentSearches(HOME).slice(0, 3)).toEqual(["QUERY 5", "query 8", "query 7"]);
  });

  it("searches a recent search again when it is clicked", async () => {
    rememberSearch(HOME, "sales");
    const { request } = open();
    fireEvent.click(within(list() as HTMLElement).getByRole("button", { name: /^sales/ }));
    expect(at()).toBe("/search?q=sales");
    expect(document.activeElement).toBe(box());
    await flush(SEARCH_DEBOUNCE_MS + 50);
    expect(searches(request)).toHaveLength(1);
  });

  it("reaches an older recent search with the arrow keys", () => {
    rememberSearch(HOME, "older");
    rememberSearch(HOME, "newer");
    open();
    fireEvent.keyDown(box(), { key: "ArrowDown" });
    fireEvent.keyDown(box(), { key: "Enter" });
    expect(at()).toBe("/search?q=older");
  });

  it("remembers the text Enter is pressed on when nothing can be opened", async () => {
    open("/search?q=zzqx&scope=people");
    await flush(SEARCH_DEBOUNCE_MS + 50);
    type("zzqy");
    // Older results are still listed: Enter keeps what is typed and opens none of them.
    expect(screen.getByRole("link", { name: /Sales/ })).toBeTruthy();
    fireEvent.keyDown(box(), { key: "Enter" });
    expect(recentSearches(HOME)).toEqual(["zzqy"]);
    expect(at()).toBe("/search?q=zzqy&scope=people");
    cleanup();
    // The same key press with no rows on screen yet does the same.
    open("/search?q=zzqz&scope=people");
    expect(screen.queryByRole("link", { name: /Sales/ })).toBeNull();
    fireEvent.keyDown(box(), { key: "Enter" });
    expect(recentSearches(HOME)).toEqual(["zzqz", "zzqy"]);
  });

  it("does not remember the text that led to a command run with Enter", () => {
    open("/search?q=settings&scope=commands");
    fireEvent.keyDown(box(), { key: "Enter" });
    expect(at()).not.toContain("/search");
    expect(recentSearches(HOME)).toEqual([]);
  });

  it("remembers the search a clicked result answers, not newer text still to be sent", async () => {
    open("/search?q=sales");
    await flush(SEARCH_DEBOUNCE_MS + 50);
    type("sales re");
    fireEvent.click(screen.getByRole("link", { name: /Sales/ }));
    expect(recentSearches(HOME)).toEqual(["sales"]);
  });

  it("lists none under the Messages and Files chips, which cannot be searched yet", () => {
    rememberSearch(HOME, "sales");
    for (const scope of ["messages", "files"]) {
      open(`/search?scope=${scope}`);
      expect(list()).toBeNull();
      // Nor can Enter reach one that is not shown.
      fireEvent.keyDown(box(), { key: "Enter" });
      expect(at()).toBe(`/search?scope=${scope}`);
      cleanup();
    }
  });

  it("keeps lists for a limited number of identities and drops the one written longest ago", () => {
    const owners = Array.from({ length: MAX_RECENT_LISTS + 1 }, (_, i) => `owner-${i}`);
    for (const o of owners.slice(0, MAX_RECENT_LISTS)) rememberSearch(o, "one");
    rememberSearch(owners[0] as string, "two");
    rememberSearch(owners[MAX_RECENT_LISTS] as string, "one");
    const kept = owners.filter((o) => recentSearches(o).length > 0);
    for (const o of owners) clearRecentSearches(o);
    expect(kept).toEqual(owners.filter((_, i) => i !== 1));
  });

  it.each([
    "skincare-products",
    "skateboard-accessories",
    "skills-marketplace",
    "sketch-designs-q4",
    "ghostwriter-contracts",
    "pkg-config-settings",
    "sk-hynix-memory-prices",
    "task-internationalization",
    "bao-cao-doanh-thu-quy-4-2026",
    "https://x.vn/bao-cao-2026-quy4",
    "sales@congty-abc2026.com.vn",
    "/home/user/Documents/Q4_2026/BaoCao_v2/T12",
    "https://x.vn/a/b/2026/12/22/p1/e2",
    "https://youtube.com/shorts/dQw4w9WgXcQ",
    "so_do_to_chuc_cua_cong_ty_2026_v2",
    "marketing+sales+support+finance+2026",
  ])("remembers the ordinary search %s", (text) => {
    rememberSearch(HOME, text);
    expect(recentSearches(HOME)).toEqual([text]);
  });

  // Assembled here so no secret-shaped literal is committed.
  const LETTERS = "abcdefghijklmnop";
  it.each([
    ["in brackets", `(${"sk"}-${LETTERS})`],
    ["in a link", `https://u.vn/${"sk"}-${LETTERS}qrs`],
    ["with a named project", `${"sk"}-proj-${LETTERS}`],
    ["with an environment", `key=${"rk"}_live_${LETTERS}`],
    ["of a code host", `${"ghp"}_${LETTERS}`],
    ["of a chat app", `${"xoxb"}-1234567890-${LETTERS}`],
    ["of a cloud account", `${"AKIA"}${LETTERS.toUpperCase()}`],
    ["of a signed session", `Bearer ${"eyJ"}${LETTERS}.${LETTERS}`],
    ["with no known shape", `[${"a1b2".repeat(6)}]`],
    ["divided by slashes", ["aB3dE5gH", "Kq7Rt2Wz", "x9Lm4PvC"].join("/")],
    ["divided by plus signs", ["aB3dE5gH", "Kq7Rt2Wz", "x9Lm4PvC"].join("+")],
    ["divided by underscores", ["aB3dE5gH", "Kq7Rt2Wz", "x9Lm4PvC"].join("_")],
    ["divided by slashes in a link", `https://u.vn/files/${["aB3dE5gH", "Kq7Rt2Wz", "x9Lm4PvC"].join("/")}`],
  ])("leaves out a key %s", (_, text) => {
    rememberSearch(HOME, text);
    expect(recentSearches(HOME)).toEqual([]);
  });

  it("takes a divided run for a key from ten tiny pieces on", () => {
    rememberSearch(HOME, "a1/b2/c3/d4/e5/suffixes");
    expect(recentSearches(HOME)).toEqual([]);
    rememberSearch(HOME, "a1/b2/c3/d4/e/suffixes");
    expect(recentSearches(HOME)).toEqual(["a1/b2/c3/d4/e/suffixes"]);
  });

  it("writes no search text to storage", async () => {
    open("/search?q=sales");
    await flush(SEARCH_DEBOUNCE_MS + 50);
    fireEvent.keyDown(box(), { key: "Enter" });
    expect(recentSearches(HOME)).toEqual(["sales"]);
    expect(JSON.stringify([{ ...localStorage }, { ...sessionStorage }])).not.toContain("sales");
  });
});
