// @vitest-environment jsdom
import { type FeatureId, type GateReason, NoAnswerError, RpcError } from "@dewee/core";
import { act, cleanup, fireEvent, screen, within } from "@testing-library/react";
import { useLocation, useNavigate } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type Handlers, renderScreen } from "../../features/agents/screen-test-harness";
import { announceSignOut, signOutAccount, verifiedKey } from "../../features/conversation/verified-key";
import { SignInAdapterProvider } from "../../features/start/sign-in-adapter";
import type { SignedInAccount } from "../../features/start/sign-in-flow";
import { createFakeAdapter, TEST_ACCOUNT } from "../../features/start/test-runtime.test-utils";
import { type DockApp, useDock } from "../../shell/mini-app-dock";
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
import { RECHECK_FURTHER_READS, SEARCH_DEBOUNCE_MS } from "./use-workspace-search";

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

  it("leaves the page with a second Escape", () => {
    show({ "search.query": () => answer() }, "/search?q=sales");
    fireEvent.keyDown(box(), { key: "Escape" });
    expect(at()).toBe("/search");
    fireEvent.keyDown(box(), { key: "Escape" });
    expect(at()).toBe("/");
  });

  it.each([
    ["en", "open the conversation where the file was shared", /Search messages/],
    ["vi", "hãy mở cuộc trò chuyện đã chia sẻ tệp đó", /trong tin nhắn/],
  ] as const)("points to the conversation for a file, not to message search (%s)", (locale, advice, wrong) => {
    show({}, "/search?scope=files", { locale });
    expect(screen.getByText(new RegExp(advice))).toBeTruthy();
    expect(screen.queryByText(wrong)).toBeNull();
  });

  describe("rechecks", () => {
    const RECHECK_MS = 60_000;
    const named = (name: string) => ({ id: `id-${name}`, kind: "agent", title: [seg(name)], open: { agent_key: name.toLowerCase() } });
    const GONE = "Some results are no longer in this list: they changed, were removed, or you no longer have access.";
    const names = () => [...screen.getByRole("region", { name: "Agents" }).querySelectorAll("a.list-i")].map((a) => a.getAttribute("href"));
    const hrefs = (...list: string[]) => list.map((n) => `/agents/${n.toLowerCase()}`);

    /** A server listing `all` in order, `size` at a time unless asked otherwise; the cursor names the last one listed. */
    function server(...start: string[]) {
      const state = { all: start, size: 2, fail: null as null | ((params: Params) => unknown) };
      type Params = { cursor?: string; limit?: number };
      const handler = (raw: unknown) => {
        const params = raw as Params;
        const failed = state.fail?.(params);
        if (failed) return failed;
        // As the real cursor, it holds a place in the order, not a count, so a removal before it shifts nothing.
        const from = params.cursor ? Number(params.cursor) : -1;
        const left = state.all.map((name) => ({ name, place: start.indexOf(name) })).filter((x) => x.place > from);
        const page = left.slice(0, params.limit ?? state.size);
        const next = left.length > page.length ? { next_cursor: String(page.at(-1)?.place) } : {};
        return answer(
          section(
            "agents",
            "ok",
            page.map((x) => named(x.name)),
            { total: state.all.length, ...next },
          ),
        );
      };
      return { state, handlers: { "search.query": handler } as Handlers };
    }
    const more = async () => {
      fireEvent.click(screen.getByRole("button", { name: "Show more" }));
      await flush(50);
    };

    it("lists what Show more added again, and drops an added result the server no longer returns", async () => {
      const { state, handlers } = server("Ann", "Bob", "Cat", "Dan", "Eve");
      const { request } = show(handlers, "/search?q=sa&scope=people");
      await flush(SEARCH_DEBOUNCE_MS + 50);
      await more();
      expect(names()).toEqual(hrefs("Ann", "Bob", "Cat", "Dan"));
      state.all = ["Ann", "Bob", "Dan", "Eve"];
      await flush(RECHECK_MS);
      // One further request, for as many results as were added, from the fresh cursor.
      expect(searches(request).slice(2)).toEqual([
        { q: "sa", scopes: ["agents"] },
        { q: "sa", scopes: ["agents"], limit: 2, cursor: "1" },
      ]);
      expect(names()).toEqual(hrefs("Ann", "Bob", "Dan", "Eve"));
      // The page becoming visible again keeps the same rule.
      state.all = ["Ann", "Bob", "Eve"];
      act(() => void window.dispatchEvent(new Event("visibilitychange")));
      await flush(50);
      expect(names()).toEqual(hrefs("Ann", "Bob", "Eve"));
      expect(screen.getByText(GONE)).toBeTruthy();
    });

    it("starts from the first page again when the person comes back to an earlier search", async () => {
      const { handlers } = server("Ann", "Bob", "Cat", "Dan", "Eve");
      const { request } = show(handlers, "/search?q=sa&scope=people");
      await flush(SEARCH_DEBOUNCE_MS + 50);
      await more();
      expect(names()).toEqual(hrefs("Ann", "Bob", "Cat", "Dan"));
      type("sale");
      await flush(SEARCH_DEBOUNCE_MS + 50);
      const sent = searches(request).length;
      type("sa");
      await flush(SEARCH_DEBOUNCE_MS + 50);
      // The answer to a typed search lands after the wait that sends it.
      await flush(50);
      expect(searches(request).slice(sent)).toEqual([{ q: "sa", scopes: ["agents"] }]);
      expect(names()).toEqual(hrefs("Ann", "Bob"));
    });

    it("changes nothing on screen until the whole recheck has answered", async () => {
      const { state, handlers } = server("Ann", "Bob", "Cat", "Dan");
      let hold: Promise<void> | null = null;
      let release = () => {};
      const slow: Handlers = {
        "search.query": async (params) => {
          if ((params as { cursor?: string }).cursor) await hold;
          return (handlers["search.query"] as (p: unknown) => unknown)(params);
        },
      };
      show(slow, "/search?q=sa&scope=people");
      await flush(SEARCH_DEBOUNCE_MS + 50);
      await more();
      state.all = ["Bob", "Cat", "Dan"];
      hold = new Promise((resolve) => {
        release = resolve;
      });
      await flush(RECHECK_MS);
      expect(names()).toEqual(hrefs("Ann", "Bob", "Cat", "Dan"));
      release();
      await flush(50);
      expect(names()).toEqual(hrefs("Bob", "Cat", "Dan"));
    });

    it("keeps a page that Show more reads while a recheck is running", async () => {
      const { handlers } = server("Ann", "Bob", "Cat", "Dan");
      let hold: Promise<void> | null = null;
      let release = () => {};
      const slow: Handlers = {
        "search.query": async (params) => {
          if (!(params as { cursor?: string }).cursor) await hold;
          return (handlers["search.query"] as (p: unknown) => unknown)(params);
        },
      };
      show(slow, "/search?q=sa&scope=people");
      await flush(SEARCH_DEBOUNCE_MS + 50);
      hold = new Promise((resolve) => {
        release = resolve;
      });
      await flush(RECHECK_MS);
      await more();
      expect(names()).toEqual(hrefs("Ann", "Bob", "Cat", "Dan"));
      release();
      await flush(50);
      expect(names()).toEqual(hrefs("Ann", "Bob", "Cat", "Dan"));
    });

    it("puts added results back behind Show more when they cannot be read again, and says so", async () => {
      const { state, handlers } = server("Ann", "Bob", "Cat", "Dan");
      const { request } = show(handlers, "/search?q=sa&scope=people");
      await flush(SEARCH_DEBOUNCE_MS + 50);
      await more();
      state.fail = (params) => {
        if (params.cursor) throw new RpcError({ code: "RESOURCE_EXHAUSTED", message: "Slow down.", retryable: true });
      };
      const sent = searches(request).length;
      await flush(RECHECK_MS);
      expect(searches(request)).toHaveLength(sent + 2);
      expect(names()).toEqual(hrefs("Ann", "Bob"));
      expect(screen.getByText("More results couldn't be loaded")).toBeTruthy();
      // They may well still be there, so nothing says they went away.
      expect(screen.queryByText(GONE)).toBeNull();
      state.fail = null;
      await more();
      expect(names()).toEqual(hrefs("Ann", "Bob", "Cat", "Dan"));
      expect(screen.queryByText("More results couldn't be loaded")).toBeNull();
    });

    it("withdraws all results when Show more is refused, even if an older recheck finishes later", async () => {
      const first = answer(section("knowledge", "ok", [doc]), section("agents", "ok", [named("Ann")], { next_cursor: "next" }));
      let release = () => {};
      let recheck = false;
      const { request } = show(
        {
          "search.query": (params) => {
            if ((params as { cursor?: string }).cursor)
              throw new RpcError({ code: "PERMISSION_DENIED", message: "No.", details: { relayCode: "forbidden" } });
            if (!recheck) return first;
            return new Promise((resolve) => {
              release = () => resolve(first);
            });
          },
        },
        "/search?q=sa",
      );
      await flush(SEARCH_DEBOUNCE_MS + 50);
      expect(names()).toEqual(hrefs("Ann"));
      expect(screen.getByRole("link", { name: /Báo giá/ })).toBeTruthy();
      recheck = true;
      await flush(RECHECK_MS);
      expect(searches(request)).toHaveLength(2);
      await more();
      expect(screen.getByText("You don't have access to this")).toBeTruthy();
      expect(screen.queryByRole("region", { name: "Agents" })).toBeNull();
      expect(screen.queryByRole("link", { name: /Báo giá/ })).toBeNull();
      release();
      await flush(RECHECK_MS * 2);
      expect(screen.getByText("You don't have access to this")).toBeTruthy();
      expect(searches(request)).toHaveLength(3);
      type("other");
      recheck = false;
      await flush(SEARCH_DEBOUNCE_MS + 50);
      await flush(50);
      expect(names()).toEqual(hrefs("Ann"));
    });

    it("withdraws the first page too when a recheck's further request loses the search scope", async () => {
      const { state, handlers } = server("Ann", "Bob", "Cat", "Dan");
      show(handlers, "/search?q=sa&scope=people");
      await flush(SEARCH_DEBOUNCE_MS + 50);
      await more();
      expect(names()).toEqual(hrefs("Ann", "Bob", "Cat", "Dan"));
      state.fail = (params) => {
        if (params.cursor) throw new RpcError({ code: "PERMISSION_DENIED", message: "No.", details: { relayCode: "scope_required" } });
      };
      await flush(RECHECK_MS);
      expect(screen.getByRole("link", { name: "Sign in again" })).toBeTruthy();
      expect(screen.queryByRole("region", { name: "Agents" })).toBeNull();
    });

    it("ends paging without withdrawing results when Show more sends an expired cursor", async () => {
      const { state, handlers } = server("Ann", "Bob", "Cat");
      show(handlers, "/search?q=sa&scope=people");
      await flush(SEARCH_DEBOUNCE_MS + 50);
      state.fail = () => {
        throw new RpcError({ code: "INVALID_REQUEST", message: "Expired cursor." });
      };
      await more();
      expect(names()).toEqual(hrefs("Ann", "Bob"));
      expect(screen.queryByRole("button", { name: "Show more" })).toBeNull();
    });

    it("does not list again what a refused section had, and explains the refusal", async () => {
      const { state, handlers } = server("Ann", "Bob", "Cat", "Dan");
      show(handlers, "/search?q=sa&scope=people");
      await flush(SEARCH_DEBOUNCE_MS + 50);
      await more();
      state.fail = (params) => (params.cursor ? answer(section("agents", "forbidden")) : null);
      await flush(RECHECK_MS);
      expect(names()).toEqual([]);
      expect(screen.getByText("You don't have access to search this")).toBeTruthy();
    });

    it("spends a bounded number of searches on one recheck", async () => {
      const all = Array.from({ length: 40 }, (_, i) => `N${i}`);
      const { state, handlers } = server(...all);
      const { request } = show(handlers, "/search?q=sa&scope=people");
      await flush(SEARCH_DEBOUNCE_MS + 50);
      state.size = 20;
      await more();
      expect(names()).toHaveLength(22);
      // A server that answers one result at a time however many are asked for.
      state.fail = (params) => {
        const from = params.cursor ? Number(params.cursor) + 1 : 0;
        return answer(section("agents", "ok", [named(all[from] as string)], { total: 40, next_cursor: String(from) }));
      };
      const sent = searches(request).length;
      await flush(RECHECK_MS);
      expect(searches(request)).toHaveLength(sent + 1 + RECHECK_FURTHER_READS);
      expect(names()).toHaveLength(1 + RECHECK_FURTHER_READS);
      expect(screen.getByRole("button", { name: "Show more" })).toBeTruthy();
    });

    it("says so when one result leaves an otherwise good recheck, and takes it back when it returns", async () => {
      const { state, handlers } = server("Ann", "Bob");
      show(handlers, "/search?q=sa&scope=people");
      await flush(SEARCH_DEBOUNCE_MS + 50);
      const live = within(screen.getByRole("region", { name: "Agents" })).getByRole("status");
      expect(live.getAttribute("aria-live")).toBe("polite");
      expect(live.textContent).toBe("");
      state.all = ["Ann"];
      await flush(RECHECK_MS);
      expect(names()).toEqual(hrefs("Ann"));
      // Written into the region that was already there, so it is announced; it stays until something changes.
      expect(live.textContent).toBe(GONE);
      await flush(RECHECK_MS);
      expect(live.isConnected && live.textContent).toBe(GONE);
      state.all = ["Ann", "Bob"];
      await flush(RECHECK_MS);
      expect(names()).toEqual(hrefs("Ann", "Bob"));
      expect(live.textContent).toBe("");
    });

    it("keeps the section to explain itself when every result left it, in Vietnamese", async () => {
      const { state, handlers } = server("Ann");
      show(handlers, "/search?q=sa&scope=people", { locale: "vi" });
      await flush(SEARCH_DEBOUNCE_MS + 50);
      state.all = [];
      await flush(RECHECK_MS);
      const agents = within(screen.getByRole("region", { name: "Agent" }));
      expect(agents.getByText("Không có kết quả")).toBeTruthy();
      expect(
        agents.getByText("Một số kết quả không còn trong danh sách: chúng đã thay đổi, đã bị xoá, hoặc bạn không còn quyền truy cập."),
      ).toBeTruthy();
      // Another search starts without the notice.
      type("khác");
      await flush(SEARCH_DEBOUNCE_MS + 50);
      expect(screen.queryByText(/không còn trong danh sách/)).toBeNull();
    });

    it("does not say a result went away while it may only have moved behind Show more", async () => {
      const { state, handlers } = server("Ann", "Bob", "Cat");
      show(handlers, "/search?q=sa&scope=people");
      await flush(SEARCH_DEBOUNCE_MS + 50);
      state.fail = (params) =>
        params.cursor
          ? answer(section("agents", "ok", [named("Bob")], { total: 3 }))
          : answer(section("agents", "ok", [named("Ann"), named("Cat")], { total: 3, next_cursor: "later" }));
      await flush(RECHECK_MS);
      expect(names()).toEqual(hrefs("Ann", "Cat"));
      expect(screen.queryByText(GONE)).toBeNull();
      await more();
      expect(names()).toEqual(hrefs("Ann", "Cat", "Bob"));
      await flush(RECHECK_MS);
      expect(screen.queryByText(GONE)).toBeNull();
    });
  });

  describe("when the browser comes back online", () => {
    const online = async () => {
      act(() => void window.dispatchEvent(new Event("online")));
      await flush(50);
    };
    const failing = (error: (() => Error) | null) => {
      const state = { error };
      const handlers: Handlers = {
        "search.query": () => {
          if (state.error) throw state.error();
          return answer(section("agents", "ok", [agent]));
        },
      };
      return { state, ...show(handlers, "/search?q=sales") };
    };

    it("sends a search nobody answered once more, and shows its results", async () => {
      const { state, request } = failing(() => new NoAnswerError());
      await flush(SEARCH_DEBOUNCE_MS + 50);
      expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
      state.error = null;
      await online();
      expect(searches(request)).toHaveLength(2);
      expect(screen.getByRole("link", { name: /Sales/ })).toBeTruthy();
      // Results on screen are only read again on their own timer.
      await online();
      expect(searches(request)).toHaveLength(2);
    });

    it("sends it only once until the person asks again", async () => {
      const { request } = failing(() => new NoAnswerError());
      await flush(SEARCH_DEBOUNCE_MS + 50);
      await online();
      await online();
      await online();
      expect(searches(request)).toHaveLength(2);
      fireEvent.click(screen.getByRole("button", { name: "Try again" }));
      await flush(50);
      expect(searches(request)).toHaveLength(3);
      await online();
      await online();
      expect(searches(request)).toHaveLength(4);
    });

    it.each([
      ["a refusal", { code: "PERMISSION_DENIED", message: "No.", details: { relayCode: "forbidden" } }],
      ["a rate limit", { code: "RESOURCE_EXHAUSTED", message: "Slow down.", retryable: true, retryAfterMs: 1000 }],
      ["a failing server", { code: "UNAVAILABLE", message: "Down.", retryable: true }],
    ])("does not send a search again after %s", async (_, shape) => {
      const { request } = failing(() => new RpcError(shape));
      await flush(SEARCH_DEBOUNCE_MS + 50);
      await online();
      await flush(5_000);
      expect(searches(request)).toHaveLength(1);
    });

    it("leaves results that a recheck could not reach to their timer", async () => {
      const { state, request } = failing(null);
      await flush(SEARCH_DEBOUNCE_MS + 50);
      state.error = () => new NoAnswerError();
      await flush(60_000);
      expect(searches(request)).toHaveLength(2);
      expect(screen.getByRole("link", { name: /Sales/ })).toBeTruthy();
      await online();
      expect(searches(request)).toHaveLength(2);
    });
  });

  describe("the side panel shortcut", () => {
    const KHO: DockApp = { id: "kho", name: "Kho Sales", mono: "KHO", trust: "official", href: "/apps/kho" };
    const hint = () => screen.queryByText(/side panel/);
    beforeEach(() => useDock.setState({ apps: [KHO] }));
    afterEach(() => useDock.setState({ apps: [] }));

    it.each(["metaKey", "ctrlKey"] as const)("opens a mini-app beside the conversation with %s+Enter", async (key) => {
      show({ "search.query": () => answer(section("agents", "ok", [])) }, "/search?q=kho&scope=apps");
      await flush(SEARCH_DEBOUNCE_MS + 50);
      expect(hint()).toBeTruthy();
      fireEvent.keyDown(box(), { key: "Enter", [key]: true });
      expect(at()).toBe("/chat?app=kho");
    });

    it.each(["metaKey", "ctrlKey"] as const)(
      "opens a result without a panel as its page with %s+Enter, and offers no panel",
      async (key) => {
        show({ "search.query": () => answer(section("agents", "ok", [agent])) }, "/search?q=sales");
        await flush(SEARCH_DEBOUNCE_MS + 50);
        expect(hint()).toBeNull();
        fireEvent.keyDown(box(), { key: "ArrowDown" });
        expect(hint()).toBeTruthy();
        fireEvent.keyDown(box(), { key: "ArrowUp" });
        fireEvent.keyDown(box(), { key: "Enter", [key]: true });
        expect(at()).toBe("/agents/sales-bot");
      },
    );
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

  it("remembers nothing from a screen of before the sign-out, and does again once signed in", async () => {
    const { switchTo } = open("/search?q=before");
    await flush(SEARCH_DEBOUNCE_MS);
    await act(async () => {
      void announceSignOut(TEST_ACCOUNT);
      fireEvent.keyDown(box(), { key: "Enter" });
      useSession.getState().setSession(null, null);
    });
    expect(recentSearches(HOME)).toEqual([]);
    switchTo(TEST_ACCOUNT);
    type("after");
    await flush(SEARCH_DEBOUNCE_MS);
    fireEvent.keyDown(box(), { key: "Enter" });
    expect(recentSearches(HOME)).toEqual(["after"]);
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
