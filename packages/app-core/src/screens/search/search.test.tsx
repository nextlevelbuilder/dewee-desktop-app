// @vitest-environment jsdom
import { type FeatureId, type GateReason, RpcError } from "@dewee/core";
import { act, cleanup, fireEvent, screen, within } from "@testing-library/react";
import { useLocation } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type Handlers, renderScreen } from "../../features/agents/screen-test-harness";
import { useSession } from "../../shell/session";
import SearchScreen from ".";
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
});
