// @vitest-environment jsdom
import { DEMO_CAPABILITIES, RpcError } from "@dewee/core";
import { focusManager, onlineManager } from "@tanstack/react-query";
import { act, cleanup, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type Handlers, renderScreen } from "../../features/agents/screen-test-harness";
import { HELD_RECHECK_MS } from "../../shared/held-read";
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
  it("shows each connector's status in words, keeps reconnecting off with its reason, and shows no sample data", async () => {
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
    const reconnect = within(sheets).getByRole("button", { name: "Reconnect" });
    expect(reconnect.getAttribute("aria-disabled")).toBe("true");
    expect(document.getElementById(reconnect.getAttribute("aria-describedby") ?? "")?.textContent).toContain("Dewee console");
    const zalo = screen.getByRole("article", { name: "Zalo OA" });
    expect(within(zalo).getByText("Channel · zalo_oa")).toBeTruthy();
    expect(within(zalo).getByText("waiting for consent")).toBeTruthy();
    expect(within(zalo).queryByRole("button", { name: "Reconnect" })).toBeNull();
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
