// @vitest-environment jsdom
import { DEMO_CAPABILITIES, mapConnectorReconnect, RpcError } from "@dewee/core";
import { focusManager, onlineManager, type QueryClient, useQueryClient } from "@tanstack/react-query";
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type Handlers, renderScreen } from "../../features/agents/screen-test-harness";
import { resetAccountState } from "../../features/start/session-observer";
import type { SignedInAccount } from "../../features/start/sign-in-flow";
import { HELD_RECHECK_MS } from "../../shared/held-read";
import { useSession } from "../../shell/session";
import PluginsScreen from ".";

afterEach(cleanup);

const MCP = "mcp_6f1d2c3b-4a5e-4f60-8a7b-9c0d1e2f3a4b";
const CHANNEL = "channel_0f8e7d6c-5b4a-4392-8170-6f5e4d3c2b1a";
const LIVE = { ...DEMO_CAPABILITIES, plugins: "live" } as const;
const SHEETS = {
  id: MCP,
  kind: "mcp",
  name: "Sheets",
  transport: "streamable-http",
  enabled: true,
  status: "reauthorization_required",
  lastErrorCode: "invalid_grant",
  needsReconnect: true,
};
const ZALO = {
  id: CHANNEL,
  kind: "channel",
  name: "Zalo OA",
  transport: "zalo_oa",
  enabled: true,
  status: "awaiting_consent",
  needsReconnect: false,
};
const SKILLS = { items: [{ name: "pdf", version: "3", source: "workspace", status: "missing_dependencies" }] };
const PACKAGES = { items: [{ name: "pandas", version: "2.2.0", source: "pip", status: "installed" }], unavailableSources: ["npm"] };

const installed = (skills: () => unknown, packages: () => unknown) => (params: unknown) =>
  (params as { kind?: string }).kind === "package" ? packages() : skills();

const show = (handlers: Handlers, capabilities = LIVE) =>
  renderScreen(<PluginsScreen />, { handlers, path: "/plugins", route: "/plugins", capabilities });

const calls = (request: { mock: { calls: unknown[][] } }, method: string) => request.mock.calls.filter((c) => c[0] === method);

/** A refusal as the web host hands it over (`relayCode`) or as the desktop host does (`relay_code`, `status`). */
const refuse = (code: string, relayCode: string) => () => {
  throw new RpcError({ code, message: relayCode, retryable: false, details: { relayCode } });
};
const refuseOnDesktop = (code: string, relayCode: string, status: number) => () => {
  throw new RpcError({ code, message: relayCode, details: { relay_code: relayCode, status } });
};
const noAnswer = () => {
  throw new Error("socket closed");
};
const hang = () => new Promise<never>(() => {});
const section = (name: string) => screen.getByRole("heading", { name }).closest("section") as HTMLElement;
const STALE = "Couldn't refresh. This may be out of date.";

describe("the Connectors screen on a server that serves the connectors group", () => {
  it("shows each connector's status in words, offers Reconnect only where the server says so, and shows no sample data", async () => {
    const { request } = show({
      "connectors.list": () => ({
        connectors: [SHEETS, ZALO, { ...ZALO, id: CHANNEL.replace("0f", "1f"), name: "Bot", status: "exploded" }],
      }),
      "installed.list": installed(
        () => SKILLS,
        () => PACKAGES,
      ),
    });
    const sheets = await screen.findByRole("article", { name: "Sheets" });
    expect(within(sheets).getByText("MCP server · streamable-http")).toBeTruthy();
    expect(within(sheets).getByText("needs sign-in again")).toBeTruthy();
    expect(within(sheets).getByText("Last error: invalid_grant")).toBeTruthy();
    // Live, and named for its connector; the accessible name starts with the visible text.
    const reconnect = within(sheets).getByRole("button", { name: "Reconnect Sheets" });
    expect(reconnect.getAttribute("aria-disabled")).toBeNull();
    expect(reconnect.textContent).toBe("Reconnect");
    expect(reconnect.getAttribute("aria-label")?.startsWith(reconnect.textContent ?? "-")).toBe(true);
    const zalo = screen.getByRole("article", { name: "Zalo OA" });
    expect(within(zalo).getByText("Channel · zalo_oa")).toBeTruthy();
    expect(within(zalo).getByText("waiting for consent")).toBeTruthy();
    expect(within(zalo).queryByRole("button", { name: /Reconnect/ })).toBeNull();
    expect(calls(request, "connectors.reconnect")).toHaveLength(0);
    // A status word this client does not know reads as unknown, never as on.
    expect(within(screen.getByRole("article", { name: "Bot" })).getByText("status unknown")).toBeTruthy();
    // No sample connector, no conformance table (the server reports none).
    expect(screen.queryByText("Google Sheets")).toBeNull();
    expect(screen.queryByText("Conformance")).toBeNull();
    expect(screen.queryByText("DEMO DATA")).toBeNull();
    expect(calls(request, "connectors.list").map((c) => c[1])).toEqual([undefined]);
  });

  it("lists installed skills and packages, and says which package managers could not be listed", async () => {
    const { request } = show({
      "connectors.list": () => ({ connectors: [] }),
      "installed.list": installed(
        () => SKILLS,
        () => PACKAGES,
      ),
    });
    expect(await screen.findByText("No connectors yet")).toBeTruthy();
    const skills = section("Skills");
    expect(await within(skills).findByRole("cell", { name: "pdf" })).toBeTruthy();
    expect(within(skills).getByText("missing dependencies")).toBeTruthy();
    const packages = section("Packages");
    expect(within(packages).getByRole("cell", { name: "pandas" })).toBeTruthy();
    expect(within(packages).getByText(/Couldn't list packages from npm/)).toBeTruthy();
    expect(calls(request, "installed.list").map((c) => c[1])).toEqual([{ kind: "skill" }, { kind: "package" }]);
  });

  it("says when the server listed only part of a list, and when nothing is installed", async () => {
    show({
      "connectors.list": () => ({ connectors: [ZALO], truncated: true }),
      "installed.list": () => ({ items: [] }),
    });
    expect(await screen.findByText("Your server listed only part of this list.")).toBeTruthy();
    expect(await screen.findByText("No skills installed")).toBeTruthy();
    expect(screen.getByText("No packages installed")).toBeTruthy();
  });

  it("refuses one installed kind on its own, without a retry, while the other still shows", async () => {
    const { request } = show({
      "connectors.list": () => ({ connectors: [ZALO] }),
      "installed.list": installed(() => SKILLS, refuseOnDesktop("PERMISSION_DENIED", "forbidden", 403)),
    });
    const packages = section("Packages");
    expect(await within(packages).findByText(/Packages are for members who may install packages/)).toBeTruthy();
    expect(within(packages).queryByRole("button", { name: "Try again" })).toBeNull();
    expect(within(section("Skills")).getByRole("cell", { name: "pdf" })).toBeTruthy();
    expect(calls(request, "installed.list").filter((c) => (c[1] as { kind: string }).kind === "package")).toHaveLength(1);
  });

  it.each([
    [
      "a member who may not manage integrations (web)",
      refuse("PERMISSION_DENIED", "forbidden"),
      /Connectors are for members who may manage integrations/,
    ],
    [
      "a member who may not manage integrations (desktop)",
      refuseOnDesktop("PERMISSION_DENIED", "forbidden", 403),
      /Connectors are for members who may manage integrations/,
    ],
    [
      "a sign-in without the connectors scope (desktop)",
      refuseOnDesktop("PERMISSION_DENIED", "scope_required", 403),
      /You don't have access to this/,
    ],
    ["a sign-in without the connectors scope (web)", refuse("PERMISSION_DENIED", "scope_required"), /You don't have access to this/],
    ["the group switched off (web)", refuse("UNAVAILABLE", "client_unavailable"), /Not available on this server/],
    ["the group switched off (desktop)", refuseOnDesktop("NOT_IMPLEMENTED", "client_unavailable", 404), /Not available on this server/],
  ])("shows the connector list's state for %s, without a retry", async (_name, handler, notice) => {
    const { request } = show({ "connectors.list": handler, "installed.list": handler });
    expect((await screen.findAllByText(notice)).length).toBeGreaterThan(0);
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
    expect(screen.queryByRole("article")).toBeNull();
    expect(calls(request, "connectors.list")).toHaveLength(1);
  });

  it("explains that the list is not available while the server does not report the connectors group on", () => {
    const { request } = show({}, {} as typeof LIVE);
    expect(screen.getByText("Connector list not available yet")).toBeTruthy();
    expect(calls(request, "connectors.list")).toHaveLength(0);
  });
});

describe("Connectors rechecks and withdrawals", () => {
  const flush = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
  beforeEach(() => vi.useFakeTimers({ shouldAdvanceTime: true }));
  afterEach(() => {
    cleanup();
    act(() => onlineManager.setOnline(true));
    vi.useRealTimers();
  });

  function served(first: () => unknown) {
    const state = { answer: first };
    return { state, handler: () => state.answer() };
  }

  function refocus() {
    act(() => {
      focusManager.setFocused(false);
      focusManager.setFocused(true);
    });
  }

  it("reads the open list again every minute, keeps it after a passing failure, and withdraws it for good once refused", async () => {
    const list = served(() => ({ connectors: [SHEETS] }));
    const { request } = show({ "connectors.list": list.handler, "installed.list": () => ({ items: [] }) });
    await flush(50);
    expect(screen.getByRole("article", { name: "Sheets" })).toBeTruthy();
    list.state.answer = () => {
      throw new RpcError({ code: "INTERNAL", message: "Oops.", retryable: false });
    };
    await flush(HELD_RECHECK_MS);
    expect(calls(request, "connectors.list")).toHaveLength(2);
    expect(screen.getByText(STALE)).toBeTruthy();
    expect(screen.getByRole("article", { name: "Sheets" })).toBeTruthy();
    list.state.answer = refuseOnDesktop("PERMISSION_DENIED", "forbidden", 403);
    await flush(HELD_RECHECK_MS);
    expect(calls(request, "connectors.list")).toHaveLength(3);
    expect(screen.queryByRole("article", { name: "Sheets" })).toBeNull();
    // Nothing is held, so the timer stops; a later read nobody answers does not repaint it.
    await flush(HELD_RECHECK_MS * 2);
    expect(calls(request, "connectors.list")).toHaveLength(3);
    list.state.answer = noAnswer;
    refocus();
    await flush(5_000);
    expect(calls(request, "connectors.list").length).toBeGreaterThan(3);
    expect(screen.queryByRole("article", { name: "Sheets" })).toBeNull();
  });

  it("withdraws one installed kind when it is refused while open", async () => {
    const packages = served(() => PACKAGES);
    show({ "connectors.list": () => ({ connectors: [] }), "installed.list": installed(() => SKILLS, packages.handler) });
    await flush(50);
    expect(screen.getByRole("cell", { name: "pandas" })).toBeTruthy();
    packages.state.answer = refuse("PERMISSION_DENIED", "forbidden");
    await flush(HELD_RECHECK_MS);
    expect(screen.queryByRole("cell", { name: "pandas" })).toBeNull();
    expect(screen.getByRole("cell", { name: "pdf" })).toBeTruthy();
  });

  it("waits out a rate limit's longer wait before the next timed read", async () => {
    const list = served(() => ({ connectors: [SHEETS] }));
    const { request } = show({ "connectors.list": list.handler, "installed.list": () => ({ items: [] }) });
    await flush(50);
    list.state.answer = () => {
      throw new RpcError({ code: "RATE_LIMITED", message: "Slow down.", retryable: true, retryAfterMs: 120_000 });
    };
    await flush(HELD_RECHECK_MS);
    expect(calls(request, "connectors.list")).toHaveLength(2);
    await flush(HELD_RECHECK_MS);
    expect(calls(request, "connectors.list")).toHaveLength(2);
    await flush(HELD_RECHECK_MS + 1_000);
    expect(calls(request, "connectors.list")).toHaveLength(3);
  });

  it("shows loading placeholders first, and offers a retry instead of loading forever when offline", async () => {
    show({ "connectors.list": hang, "installed.list": hang });
    await flush(50);
    expect(document.querySelector('[aria-busy="true"]')).toBeTruthy();
    cleanup();
    act(() => onlineManager.setOnline(false));
    show({ "connectors.list": noAnswer, "installed.list": noAnswer });
    await flush(5_000);
    expect(document.querySelector('[aria-busy="true"]')).toBeNull();
    expect(screen.getAllByRole("button", { name: "Try again" })).toHaveLength(3);
  });
});

/** The app root's query client, as the session observer resets it on an account or workspace change. */
let client: QueryClient | undefined;
function CaptureClient() {
  client = useQueryClient();
  return null;
}

describe("Reconnecting a connector", () => {
  const LINK = `https://dewee.example/workspaces/ws_1/mcp/${MCP.slice(4)}?tab=credentials`;
  // The server's handoff life, from when the test runs.
  const ANSWER = { handoffUrl: LINK, expiresAt: new Date(Date.now() + 10 * 60_000).toISOString() };
  const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  afterEach(() => {
    cleanup();
    act(() => onlineManager.setOnline(true));
  });

  function open(reconnect: () => unknown, list: () => unknown = () => ({ connectors: [SHEETS, ZALO] })) {
    const opened: string[] = [];
    const shown = renderScreen(
      <>
        <CaptureClient />
        <PluginsScreen />
      </>,
      {
        handlers: { "connectors.list": list, "connectors.reconnect": reconnect, "installed.list": () => ({ items: [] }) },
        path: "/plugins",
        route: "/plugins",
        capabilities: LIVE,
        openExternal: (url) => void opened.push(url),
      },
    );
    return { ...shown, opened };
  }

  async function confirm() {
    fireEvent.click(await screen.findByRole("button", { name: "Reconnect Sheets" }));
    const dialog = screen.getByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "Open the Dewee console" }));
    return dialog;
  }

  const keysOf = (request: { mock: { calls: unknown[][] } }) =>
    calls(request, "connectors.reconnect").map((c) => (c[1] as { idempotencyKey: string }).idempotencyKey);

  it("names the connector before anything is sent, and Cancel sends nothing", async () => {
    const { request } = open(() => ANSWER);
    fireEvent.click(await screen.findByRole("button", { name: "Reconnect Sheets" }));
    const dialog = screen.getByRole("dialog", { name: "Reconnect Sheets?" });
    expect(within(dialog).getByText(/a workspace owner or admin signs Sheets in again/)).toBeTruthy();
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(calls(request, "connectors.reconnect")).toHaveLength(0);
  });

  it("shows one status region through pending and success, opens the console link once, offers it again, and reads the list again", async () => {
    let release: (value: unknown) => void = () => {};
    const { request, opened } = open(
      () =>
        new Promise((resolve) => {
          release = resolve;
        }),
    );
    const dialog = await confirm();
    // The region is there before anything is pending, and stays the same element throughout.
    const status = within(dialog).getByRole("status");
    expect(await within(status).findByText("Getting the sign-in page…")).toBeTruthy();
    expect(status.getAttribute("aria-busy")).toBe("true");
    // Nothing to press twice while it is pending.
    expect(within(dialog).queryByRole("button")).toBeNull();
    const [sent] = calls(request, "connectors.reconnect");
    expect(sent?.[1]).toEqual({ connectorId: MCP, idempotencyKey: expect.stringMatching(UUID) });
    // A side effect: the screen passes no signal that could withdraw it.
    expect((sent?.[2] as { signal?: unknown } | undefined)?.signal).toBeUndefined();
    const before = calls(request, "connectors.list").length;
    await act(async () => release(ANSWER));
    expect(await within(dialog).findByText("Continue in the Dewee console")).toBeTruthy();
    expect(within(dialog).getByRole("status")).toBe(status);
    expect(status.getAttribute("aria-busy")).toBe("false");
    expect(opened).toEqual([LINK]);
    await waitFor(() => expect(calls(request, "connectors.list").length).toBeGreaterThan(before));
    fireEvent.click(within(dialog).getByRole("button", { name: "Open the Dewee console again" }));
    expect(opened).toEqual([LINK, LINK]);
    expect(calls(request, "connectors.reconnect")).toHaveLength(1);
  });

  it("makes a new key for each confirmed action", async () => {
    const { request } = open(() => ANSWER);
    let dialog = await confirm();
    await within(dialog).findByText("Continue in the Dewee console");
    fireEvent.click(within(dialog).getByRole("button", { name: "Close" }));
    dialog = await confirm();
    await within(dialog).findByText("Continue in the Dewee console");
    const keys = keysOf(request);
    expect(keys).toHaveLength(2);
    expect(keys[0]).not.toBe(keys[1]);
  });

  it.each([
    ["web", refuse("PERMISSION_DENIED", "forbidden")],
    ["desktop", refuseOnDesktop("PERMISSION_DENIED", "forbidden", 403)],
  ])("tells a member who is not an owner or admin who can reconnect, without a retry (%s)", async (_host, refusal) => {
    const { request, opened } = open(refusal);
    const dialog = await confirm();
    expect(await within(dialog).findByText(/Only a workspace owner or admin can reconnect a connector/)).toBeTruthy();
    expect(within(dialog).queryByRole("button", { name: "Try again" })).toBeNull();
    expect(calls(request, "connectors.reconnect")).toHaveLength(1);
    expect(opened).toEqual([]);
  });

  it.each([
    ["a sign-in without the scope", refuseOnDesktop("PERMISSION_DENIED", "scope_required", 403), /don't have access to reconnect/],
    ["a channel or a server without OAuth", refuse("INVALID_REQUEST", "invalid_request"), /can't be reconnected from here/],
    ["a connector that is gone", refuseOnDesktop("NOT_FOUND", "not_found", 404), /isn't available any more/],
    ["the group switched off", refuseOnDesktop("NOT_IMPLEMENTED", "client_unavailable", 404), /isn't available in this workspace/],
    ["a link the web host refused", refuse("UNAVAILABLE", "handoff_refused"), /not on the server you signed in to/],
    ["a link the desktop host refused", refuseOnDesktop("UNAVAILABLE", "handoff_refused", 502), /not on the server you signed in to/],
    [
      "the group switched off, as the web relay answers it",
      refuse("UNAVAILABLE", "client_unavailable"),
      /isn't available in this workspace/,
    ],
    // Through the mapping both transports apply to the host's answer.
    [
      "a link that is not https",
      () => mapConnectorReconnect({ handoff_url: "http://dewee.example/x", expires_at: "t" }),
      /not on the server you signed in to/,
    ],
    [
      "a link with user info",
      () => mapConnectorReconnect({ handoff_url: "https://a:b@dewee.example/x", expires_at: "t" }),
      /not on the server you signed in to/,
    ],
  ])("explains %s as final: nothing opens and nothing is sent again", async (_name, answer, words) => {
    const { request, opened } = open(answer);
    const dialog = await confirm();
    expect(await within(dialog).findByText(words)).toBeTruthy();
    expect(within(dialog).queryByRole("button", { name: "Try again" })).toBeNull();
    expect(opened).toEqual([]);
    expect(calls(request, "connectors.reconnect")).toHaveLength(1);
  });

  it.each([
    ["no answer at all", noAnswer],
    ["the desktop host's unknown outcome", refuseOnDesktop("INTERNAL", "no_answer", 0)],
    ["a server failure on web", refuse("UNAVAILABLE", "upstream_unavailable")],
    ["an answer that could not be read", () => ({})],
    [
      "a rate limit the server did not mark retryable",
      () => {
        throw new RpcError({ code: "RATE_LIMITED", message: "slow" });
      },
    ],
  ])("says %s is not confirmed, never sends it again by itself, and retries only when asked, with the same key", async (_name, failure) => {
    let answer: () => unknown = failure;
    const { request, opened } = open(() => answer());
    const dialog = await confirm();
    expect(await within(dialog).findByText("Not confirmed")).toBeTruthy();
    // Coming back online or to the window sends nothing.
    act(() => {
      onlineManager.setOnline(false);
      onlineManager.setOnline(true);
      focusManager.setFocused(false);
      focusManager.setFocused(true);
    });
    await new Promise((r) => setTimeout(r, 50));
    expect(calls(request, "connectors.reconnect")).toHaveLength(1);
    expect(opened).toEqual([]);
    // Offered once the list was read again and still says Sheets needs reconnecting.
    const again = await within(dialog).findByRole("button", { name: "Try again" });
    answer = () => ANSWER;
    fireEvent.click(again);
    expect(await within(dialog).findByText("Continue in the Dewee console")).toBeTruthy();
    const keys = keysOf(request);
    expect(keys).toHaveLength(2);
    expect(keys[1]).toBe(keys[0]);
    expect(opened).toEqual([LINK]);
  });

  it("offers no Try again once the list read again no longer needs reconnecting", async () => {
    let list = () => ({ connectors: [SHEETS] });
    const { request } = open(noAnswer, () => list());
    await screen.findByRole("button", { name: "Reconnect Sheets" });
    list = () => ({ connectors: [{ ...SHEETS, status: "connected", needsReconnect: false }] });
    const dialog = await confirm();
    expect(await within(dialog).findByText("Not confirmed")).toBeTruthy();
    await waitFor(() => expect(calls(request, "connectors.list").length).toBeGreaterThan(1));
    await new Promise((r) => setTimeout(r, 50));
    expect(within(dialog).queryByRole("button", { name: "Try again" })).toBeNull();
  });

  const pressEscape = () => fireEvent.keyDown(window, { key: "Escape" });

  it("keeps an action in flight when the dialog closes, resumes it when it opens again, and opens nothing by itself", async () => {
    let release: (value: unknown) => void = () => {};
    const { request, opened } = open(
      () =>
        new Promise((resolve) => {
          release = resolve;
        }),
    );
    const dialog = await confirm();
    await within(dialog).findByText("Getting the sign-in page…");
    pressEscape();
    expect(screen.queryByRole("dialog")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Reconnect Sheets" }));
    let again = screen.getByRole("dialog");
    // The same action, still in flight: nothing to confirm, nothing sent twice.
    expect(within(again).getByText("Getting the sign-in page…")).toBeTruthy();
    expect(within(again).queryByRole("button", { name: "Open the Dewee console" })).toBeNull();
    pressEscape();
    await act(async () => release(ANSWER));
    // The answer came with the dialog closed: the link is not opened by itself, and is offered.
    expect(opened).toEqual([]);
    fireEvent.click(screen.getByRole("button", { name: "Reconnect Sheets" }));
    again = screen.getByRole("dialog");
    expect(within(again).getByText("Continue in the Dewee console")).toBeTruthy();
    fireEvent.click(within(again).getByRole("button", { name: "Open the Dewee console again" }));
    expect(opened).toEqual([LINK]);
    expect(calls(request, "connectors.reconnect")).toHaveLength(1);
  });

  it.each([
    ["Escape", () => pressEscape()],
    ["Close", () => fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Close" }))],
  ])("keeps a not-confirmed action when the dialog closes (%s), so its Try again sends the same key", async (_how, close) => {
    let answer: () => unknown = noAnswer;
    const { request } = open(() => answer());
    let dialog = await confirm();
    expect(await within(dialog).findByText("Not confirmed")).toBeTruthy();
    close();
    expect(screen.queryByRole("dialog")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Reconnect Sheets" }));
    dialog = screen.getByRole("dialog");
    expect(within(dialog).getByText("Not confirmed")).toBeTruthy();
    expect(within(dialog).queryByRole("button", { name: "Open the Dewee console" })).toBeNull();
    answer = () => ANSWER;
    fireEvent.click(await within(dialog).findByRole("button", { name: "Try again" }));
    expect(await within(dialog).findByText("Continue in the Dewee console")).toBeTruthy();
    const keys = keysOf(request);
    expect(keys).toHaveLength(2);
    expect(keys[1]).toBe(keys[0]);
  });

  it("reads the list again when the answer comes offline, and offers no Try again while that read fails or is still running", async () => {
    let list: () => unknown = () => ({ connectors: [SHEETS] });
    const { request } = open(noAnswer, () => list());
    await screen.findByRole("button", { name: "Reconnect Sheets" });
    const before = calls(request, "connectors.list").length;
    act(() => onlineManager.setOnline(false));
    list = noAnswer;
    const dialog = await confirm();
    expect(await within(dialog).findByText("Not confirmed")).toBeTruthy();
    // Asked even though the browser reports no network: the read is `networkMode: "always"`.
    await waitFor(() => expect(calls(request, "connectors.list").length).toBeGreaterThan(before));
    await new Promise((r) => setTimeout(r, 50));
    expect(within(dialog).queryByRole("button", { name: "Try again" })).toBeNull();
    // A read still in flight is not a read again either.
    list = hang;
    act(() => onlineManager.setOnline(true));
    act(() => focusManager.setFocused(false));
    act(() => focusManager.setFocused(true));
    await new Promise((r) => setTimeout(r, 50));
    expect(within(dialog).queryByRole("button", { name: "Try again" })).toBeNull();
    expect(calls(request, "connectors.reconnect")).toHaveLength(1);
  });

  it.each([
    ["the server's retryable refusal", "UNAVAILABLE"],
    ["a rate limit the server marked retryable", "RATE_LIMITED"],
  ])("says %s was not taken, and keeps Try again inert until the server's wait is over", async (_name, code) => {
    let answer: () => unknown = () => {
      throw new RpcError({ code, message: code, retryable: true, retryAfterMs: 1200 });
    };
    const { request } = open(() => answer());
    const dialog = await confirm();
    expect(await within(dialog).findByText(/Dewee didn't take this yet/)).toBeTruthy();
    const again = await within(dialog).findByRole("button", { name: "Try again" });
    expect(again.getAttribute("aria-disabled")).toBe("true");
    expect(document.getElementById(again.getAttribute("aria-describedby") ?? "")?.textContent).toMatch(/You can try again in [12] s\./);
    fireEvent.click(again);
    expect(calls(request, "connectors.reconnect")).toHaveLength(1);
    await waitFor(() => expect(again.getAttribute("aria-disabled")).toBeNull(), { timeout: 3000 });
    answer = () => ANSWER;
    fireEvent.click(again);
    expect(await within(dialog).findByText("Continue in the Dewee console")).toBeTruthy();
    const keys = keysOf(request);
    expect(keys).toEqual([keys[0], keys[0]]);
  });

  it("says an action held before sending was not taken", async () => {
    const { request } = open(() => {
      throw new RpcError({ code: "WORKSPACE_UNCONFIRMED", message: "held" });
    });
    const dialog = await confirm();
    expect(await within(dialog).findByText(/Dewee didn't take this yet/)).toBeTruthy();
    expect(calls(request, "connectors.reconnect")).toHaveLength(1);
  });

  it("sends a signed-out person to sign in, without a retry", async () => {
    const { request } = open(() => {
      throw new RpcError({ code: "UNAUTHENTICATED", message: "expired" });
    });
    const dialog = await confirm();
    expect(await within(dialog).findByRole("link", { name: "Sign in" })).toBeTruthy();
    await new Promise((r) => setTimeout(r, 50));
    expect(within(dialog).queryByRole("button", { name: "Try again" })).toBeNull();
    expect(calls(request, "connectors.reconnect")).toHaveLength(1);
  });

  describe("the workspace the dialog was opened in", () => {
    const before = useSession.getState().workspace;
    afterEach(() => act(() => useSession.setState({ workspace: before })));

    it("drops the dialog on a workspace switch, so nothing is sent to the other workspace", async () => {
      act(() => useSession.setState({ workspace: { id: "ws_1", name: "One" } }));
      const { request } = open(() => ANSWER);
      fireEvent.click(await screen.findByRole("button", { name: "Reconnect Sheets" }));
      expect(screen.getByRole("dialog")).toBeTruthy();
      act(() => useSession.setState({ workspace: { id: "ws_2", name: "Two" } }));
      expect(screen.queryByRole("dialog")).toBeNull();
      await screen.findByRole("button", { name: "Reconnect Sheets" });
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(calls(request, "connectors.reconnect")).toHaveLength(0);
    });

    it("closes the dialog when a re-read withdraws the list", async () => {
      let list: () => unknown = () => ({ connectors: [SHEETS] });
      const { request } = open(noAnswer, () => list());
      const dialog = await confirm();
      expect(await within(dialog).findByText("Not confirmed")).toBeTruthy();
      list = refuse("PERMISSION_DENIED", "forbidden");
      act(() => focusManager.setFocused(false));
      act(() => focusManager.setFocused(true));
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
      expect(calls(request, "connectors.reconnect")).toHaveLength(1);
    });
  });

  describe("the account and workspace an action belongs to", () => {
    const initial = useSession.getState();
    afterEach(() => act(() => useSession.setState({ user: initial.user, workspace: initial.workspace })));
    const account = (user: string, ws: string): SignedInAccount => ({
      id: user,
      user: { id: user, name: user },
      workspace: { id: ws, name: ws },
      server: "cloud",
      where: "Singapore",
    });
    const A1 = account("u_a", "ws_1");
    /** What the session observer does when the signed-in account or its workspace changes. */
    const become = (next: SignedInAccount | null, previous: SignedInAccount | null) =>
      act(() => resetAccountState(client as QueryClient, next, previous));

    it("never hands a not-confirmed action, or its key, to the next person who signs in to the same workspace", async () => {
      act(() => useSession.setState({ user: A1.user, workspace: A1.workspace }));
      const { request } = open(noAnswer);
      let dialog = await confirm();
      expect(await within(dialog).findByText("Not confirmed")).toBeTruthy();
      fireEvent.click(within(dialog).getByRole("button", { name: "Close" }));
      // A signs out, then B signs in to the same workspace.
      become(null, A1);
      const B1 = account("u_b", "ws_1");
      become(B1, null);
      fireEvent.click(await screen.findByRole("button", { name: "Reconnect Sheets" }));
      dialog = screen.getByRole("dialog");
      // B starts from the confirmation; nothing of A's action is shown or sent.
      expect(within(dialog).queryByText("Not confirmed")).toBeNull();
      fireEvent.click(within(dialog).getByRole("button", { name: "Open the Dewee console" }));
      await within(dialog).findByText("Not confirmed");
      const keys = keysOf(request);
      expect(keys).toHaveLength(2);
      expect(keys[1]).not.toBe(keys[0]);
    });

    it("drops every action on sign-out, even for the same person signing back in", async () => {
      act(() => useSession.setState({ user: A1.user, workspace: A1.workspace }));
      open(noAnswer);
      const dialog = await confirm();
      expect(await within(dialog).findByText("Not confirmed")).toBeTruthy();
      fireEvent.click(within(dialog).getByRole("button", { name: "Close" }));
      become(null, A1);
      become(A1, null);
      fireEvent.click(await screen.findByRole("button", { name: "Reconnect Sheets" }));
      expect(within(screen.getByRole("dialog")).getByRole("button", { name: "Open the Dewee console" })).toBeTruthy();
    });

    it("drops a late answer for an action the store no longer holds, so a newer action in flight keeps its key", async () => {
      act(() => useSession.setState({ user: A1.user, workspace: A1.workspace }));
      const releases: Array<(value: unknown) => void> = [];
      const { request, opened } = open(
        () =>
          new Promise((resolve) => {
            releases.push(resolve);
          }),
      );
      await confirm();
      await screen.findByText("Getting the sign-in page…");
      // The same person signs out and back in while the first write is in flight, then confirms again.
      become(null, A1);
      become(A1, null);
      let dialog = await confirm();
      await within(dialog).findByText("Getting the sign-in page…");
      const [first, second] = keysOf(request);
      expect(second).not.toBe(first);
      // The first write's answer arrives: it is not this action's, so nothing changes and nothing opens.
      await act(async () => releases[0]?.(ANSWER));
      dialog = screen.getByRole("dialog");
      expect(within(dialog).getByText("Getting the sign-in page…")).toBeTruthy();
      expect(within(dialog).queryByRole("button", { name: "Try again" })).toBeNull();
      expect(opened).toEqual([]);
      // The second write's answer is this action's.
      await act(async () => releases[1]?.(ANSWER));
      expect(await within(dialog).findByText("Continue in the Dewee console")).toBeTruthy();
      expect(opened).toEqual([LINK]);
      expect(keysOf(request)).toEqual([first, second]);
    });

    it("settles an action in flight even when a workspace switch drops its callbacks", async () => {
      act(() => useSession.setState({ user: A1.user, workspace: A1.workspace }));
      let release: (value: unknown) => void = () => {};
      const { request } = open(
        () =>
          new Promise((_resolve, reject) => {
            release = reject;
          }),
      );
      await confirm();
      await screen.findByText("Getting the sign-in page…");
      const A2 = account("u_a", "ws_2");
      become(A2, A1);
      expect(screen.queryByRole("dialog")).toBeNull();
      await act(async () => release(new Error("socket closed")));
      become(A1, A2);
      fireEvent.click(await screen.findByRole("button", { name: "Reconnect Sheets" }));
      const dialog = screen.getByRole("dialog");
      // Not stuck pending: the same action, with its outcome, and its Try again under its key.
      expect(within(dialog).queryByText("Getting the sign-in page…")).toBeNull();
      expect(within(dialog).getByText("Not confirmed")).toBeTruthy();
      expect(await within(dialog).findByRole("button", { name: "Try again" })).toBeTruthy();
      expect(calls(request, "connectors.reconnect")).toHaveLength(1);
    });

    it("forgets a final outcome when the dialog goes away without being closed, so the next action starts fresh", async () => {
      act(() => useSession.setState({ user: A1.user, workspace: A1.workspace }));
      const { request } = open(refuse("INVALID_REQUEST", "invalid_request"));
      const dialog = await confirm();
      expect(await within(dialog).findByText(/can't be reconnected from here/)).toBeTruthy();
      // A switch away and back unmounts the dialog without closing it.
      const A2 = account("u_a", "ws_2");
      become(A2, A1);
      become(A1, A2);
      fireEvent.click(await screen.findByRole("button", { name: "Reconnect Sheets" }));
      expect(within(screen.getByRole("dialog")).getByRole("button", { name: "Open the Dewee console" })).toBeTruthy();
      expect(calls(request, "connectors.reconnect")).toHaveLength(1);
    });

    it("stops offering a console link once it expires", async () => {
      const { request, opened } = open(() => ({ handoffUrl: LINK, expiresAt: new Date(Date.now() + 600).toISOString() }));
      const dialog = await confirm();
      expect(await within(dialog).findByRole("button", { name: "Open the Dewee console again" })).toBeTruthy();
      await waitFor(() => expect(within(dialog).queryByRole("button", { name: "Open the Dewee console again" })).toBeNull(), {
        timeout: 3000,
      });
      // A new action, with a new key.
      fireEvent.click(within(dialog).getByRole("button", { name: "Open the Dewee console" }));
      await waitFor(() => expect(keysOf(request)).toHaveLength(2));
      const keys = keysOf(request);
      expect(keys[1]).not.toBe(keys[0]);
      expect(opened).toHaveLength(2);
    });
  });
});
