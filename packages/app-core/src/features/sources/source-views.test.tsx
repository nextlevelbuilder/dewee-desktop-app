// @vitest-environment jsdom
import {
  type Availability,
  type ClientMethod,
  createCapabilities,
  createFixtureTransport,
  createPreferences,
  type FixtureHandler,
  memoryStorage,
  RpcError,
} from "@dewee/core";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type ExternalTab, type Runtime, RuntimeProvider } from "../../runtime";
import { useSession } from "../../shell/session";
import { bindingFor, dayRange, isLowStock, productsFor } from "./model";
import { BusinessAppView } from "./source-views";
import { SourceTodayCard } from "./today-card";

const CAL = "11111111-1111-4111-8111-111111111111";
const STOCK = "22222222-2222-4222-8222-222222222222";
const SNAP = "2026-12-18T09:30:00Z";

const calendarBinding = {
  id: CAL,
  name: "calendar",
  source: "google",
  kind: "calendar",
  scope: "personal",
  title: "Lan's calendar",
  owned: true,
};
const stockBinding = {
  id: STOCK,
  name: "stock",
  source: "google",
  kind: "table",
  scope: "workspace",
  title: "Kho Q1",
  owned: false,
  columns: [
    { name: "sku", type: "string" },
    { name: "name", type: "string" },
    { name: "qty", type: "number" },
    { name: "reorder_level", type: "number" },
  ],
};

function show(
  view: React.ReactNode,
  handlers: Partial<Record<ClientMethod, FixtureHandler>>,
  availability: Availability = "live",
  openExternal: (url: string) => void = () => {},
  reserveExternal?: () => ExternalTab | null,
) {
  const runtime: Runtime = {
    ...(reserveExternal ? { reserveExternal } : {}),
    platform: "desktop",
    demo: false,
    transport: createFixtureTransport(handlers),
    capabilities: createCapabilities({ "apps-business": availability }),
    preferences: createPreferences(memoryStorage(), "en"),
    openExternal,
  };
  render(
    <RuntimeProvider runtime={runtime}>
      <MemoryRouter>{view}</MemoryRouter>
    </RuntimeProvider>,
  );
}

beforeEach(() => {
  useSession.setState({ workspace: { id: "ws_a", name: "Acme" } });
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

/** A relay refusal as the transports deliver it: the relay code in the details. */
const relayRefusal =
  (code: string, relayCode: string, details: object = {}) =>
  () => {
    throw new RpcError({ code, message: "x", details: { relayCode, ...details } });
  };

describe("business mini-apps over connected sources", () => {
  it("stays gated and reads nothing while the server does not offer connected sources", async () => {
    const reads = vi.fn();
    show(<BusinessAppView appId="kho" />, { "sources.bindings.list": reads }, "gated");
    expect(await screen.findByText("Not available on this server yet")).toBeTruthy();
    expect(reads).not.toHaveBeenCalled();
  });

  it("with no source, offers to connect Google and opens the sign-in in the browser", async () => {
    const open = vi.fn();
    const connect = vi.fn(() => ({
      authorization_url: "https://accounts.google.com/o/oauth2/auth?x=1",
      expires_at: new Date(Date.now() + 10 * 60_000).toISOString(),
    }));
    show(
      <BusinessAppView appId="lich" />,
      {
        "sources.bindings.list": () => ({ bindings: [] }),
        "connectors.google.status": () => ({ connections: [], handoff_available: true, picker_available: true }),
        "connectors.google.connect": connect,
      },
      "live",
      open,
    );
    fireEvent.click(await screen.findByRole("button", { name: "Connect Google" }));
    await vi.waitFor(() => expect(open).toHaveBeenCalledWith("https://accounts.google.com/o/oauth2/auth?x=1"));
    expect(connect).toHaveBeenCalledWith({ products: ["calendar"] }, expect.anything(), expect.anything());
    expect(await screen.findByRole("button", { name: "I've signed in" })).toBeTruthy();
    // Cancel ends the waiting sign-in and returns to the start.
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(await screen.findByRole("button", { name: "Connect Google" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "I've signed in" })).toBeNull();
  });

  it("an abandoned sign-in ends when its link expires, and offers to start again", async () => {
    show(<BusinessAppView appId="lich" />, {
      "sources.bindings.list": () => ({ bindings: [] }),
      "connectors.google.status": () => ({ connections: [], handoff_available: true }),
      "connectors.google.connect": () => ({
        authorization_url: "https://accounts.google.com/o/oauth2/auth?x=1",
        expires_at: new Date(Date.now() + 1500).toISOString(),
      }),
    });
    fireEvent.click(await screen.findByRole("button", { name: "Connect Google" }));
    expect(await screen.findByRole("button", { name: "I've signed in" })).toBeTruthy();
    expect(await screen.findByText("That sign-in has ended", undefined, { timeout: 3000 })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "I've signed in" })).toBeNull();
    expect(screen.getByRole("button", { name: "Start again" })).toBeTruthy();
  });

  it("on the web, opens the tab inside the click and sends it to the link after the answer", async () => {
    const open = vi.fn();
    const tab = { go: vi.fn(), close: vi.fn() };
    const reserve = vi.fn(() => tab);
    show(
      <BusinessAppView appId="lich" />,
      {
        "sources.bindings.list": () => ({ bindings: [] }),
        "connectors.google.status": () => ({ connections: [], handoff_available: true }),
        "connectors.google.connect": () => ({ authorization_url: "https://accounts.google.com/o/oauth2/auth?x=1" }),
      },
      "live",
      open,
      reserve,
    );
    fireEvent.click(await screen.findByRole("button", { name: "Connect Google" }));
    // Reserved synchronously, in the click itself.
    expect(reserve).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(tab.go).toHaveBeenCalledWith("https://accounts.google.com/o/oauth2/auth?x=1"));
    expect(open).not.toHaveBeenCalled();
    expect(tab.close).not.toHaveBeenCalled();
  });

  it("closes the reserved tab when the step fails", async () => {
    const tab = { go: vi.fn(), close: vi.fn() };
    show(
      <BusinessAppView appId="lich" />,
      {
        "sources.bindings.list": () => ({ bindings: [] }),
        "connectors.google.status": () => ({ connections: [], handoff_available: true }),
        "connectors.google.connect": () => ({ authorization_url: "https://evil.example/o/oauth2/auth" }),
      },
      "live",
      () => {},
      () => tab,
    );
    fireEvent.click(await screen.findByRole("button", { name: "Connect Google" }));
    await vi.waitFor(() => expect(tab.close).toHaveBeenCalled());
    expect(tab.go).not.toHaveBeenCalled();
  });

  it("connecting Sheets keeps a calendar the person already granted", async () => {
    const connect = vi.fn(() => ({ authorization_url: "https://accounts.google.com/o/oauth2/auth?x=1" }));
    show(<BusinessAppView appId="kho" />, {
      "sources.bindings.list": () => ({ bindings: [] }),
      "connectors.google.status": () => ({
        connections: [{ scope: "personal", status: "connected", products: ["calendar"], google_email: "lan@example.com" }],
        handoff_available: true,
        picker_available: true,
      }),
      "connectors.google.connect": connect,
    });
    fireEvent.click(await screen.findByRole("button", { name: "Connect Google" }));
    await vi.waitFor(() =>
      expect(connect).toHaveBeenCalledWith({ products: ["calendar", "sheets"] }, expect.anything(), expect.anything()),
    );
  });

  it("shows a sign-in the server reports as still waiting on Google, with a way out", async () => {
    const cancel = vi.fn(() => ({ cancelled: true }));
    show(<BusinessAppView appId="lich" />, {
      "sources.bindings.list": () => ({ bindings: [] }),
      "connectors.google.status": () => ({
        connections: [{ scope: "personal", status: "pending_authorization", products: ["calendar"] }],
        handoff_available: true,
      }),
      "connectors.google.cancel": cancel,
    });
    expect(await screen.findByText("Finish signing in to Google")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Start again" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await vi.waitFor(() => expect(cancel).toHaveBeenCalledWith({}, expect.anything(), expect.anything()));
  });

  it("never opens a link that is not https", async () => {
    const open = vi.fn();
    show(
      <BusinessAppView appId="lich" />,
      {
        "sources.bindings.list": () => ({ bindings: [] }),
        "connectors.google.status": () => ({ connections: [], handoff_available: true }),
        "connectors.google.connect": () => ({ authorization_url: "javascript:alert(1)" }),
      },
      "live",
      open,
    );
    fireEvent.click(await screen.findByRole("button", { name: "Connect Google" }));
    expect(await screen.findByText("Couldn't reach Google")).toBeTruthy();
    expect(open).not.toHaveBeenCalled();
  });

  it("asks the same person to confirm the returned account, then reads again", async () => {
    const confirm = vi.fn(() => ({ scope: "personal", status: "connected" }));
    const future = new Date(Date.now() + 5 * 60_000).toISOString();
    show(<BusinessAppView appId="lich" />, {
      "sources.bindings.list": () => ({ bindings: [] }),
      "connectors.google.status": () => ({
        connections: [
          {
            scope: "personal",
            status: "pending_confirmation",
            google_email: "lan@example.com",
            products: ["calendar"],
            expires_at: future,
          },
        ],
        handoff_available: true,
      }),
      "connectors.google.confirm": confirm,
    });
    expect(await screen.findByText("Connect lan@example.com?")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Connect" }));
    await vi.waitFor(() => expect(confirm).toHaveBeenCalledWith({}, expect.anything(), expect.anything()));
  });

  it("when another person started the sign-in, the confirm connects nothing and offers to start again", async () => {
    const future = new Date(Date.now() + 5 * 60_000).toISOString();
    show(<BusinessAppView appId="lich" />, {
      "sources.bindings.list": () => ({ bindings: [] }),
      "connectors.google.status": () => ({
        connections: [{ scope: "personal", status: "pending_confirmation", google_email: "lan@example.com", expires_at: future }],
        handoff_available: true,
      }),
      // The relay answers a confirm with no sign-in of this person's waiting as no pending connection.
      "connectors.google.confirm": relayRefusal("NOT_FOUND", "google_no_pending_connection"),
    });
    fireEvent.click(await screen.findByRole("button", { name: "Connect" }));
    expect(await screen.findByText("That sign-in has ended")).toBeTruthy();
    expect(screen.getByText(/started by someone else/)).toBeTruthy();
  });

  it("drops a confirm card when the workspace changes, so it is never sent for another workspace", async () => {
    const future = new Date(Date.now() + 5 * 60_000).toISOString();
    const confirm = vi.fn(() => ({}));
    show(<BusinessAppView appId="lich" />, {
      "sources.bindings.list": () => ({ bindings: [] }),
      "connectors.google.status": () =>
        useSession.getState().workspace?.id === "ws_a"
          ? {
              connections: [{ scope: "personal", status: "pending_confirmation", google_email: "lan@example.com", expires_at: future }],
              handoff_available: true,
            }
          : { connections: [], handoff_available: true },
      "connectors.google.confirm": confirm,
    });
    expect(await screen.findByText("Connect lan@example.com?")).toBeTruthy();
    act(() => useSession.setState({ workspace: { id: "ws_b", name: "Other" } }));
    expect(await screen.findByRole("button", { name: "Connect Google" })).toBeTruthy();
    expect(screen.queryByText("Connect lan@example.com?")).toBeNull();
    expect(confirm).not.toHaveBeenCalled();
  });

  it("reads nothing once signed out of the workspace", async () => {
    const status = vi.fn(() => ({ connections: [], handoff_available: true }));
    const bindings = vi.fn(() => ({ bindings: [] }));
    useSession.setState({ workspace: null });
    show(<BusinessAppView appId="lich" />, { "sources.bindings.list": bindings, "connectors.google.status": status });
    await new Promise((r) => setTimeout(r, 50));
    expect(bindings).not.toHaveBeenCalled();
    expect(status).not.toHaveBeenCalled();
  });

  it("turns the confirm card into an ended sign-in when its time runs out while shown", async () => {
    const soon = new Date(Date.now() + 1200).toISOString();
    show(<BusinessAppView appId="lich" />, {
      "sources.bindings.list": () => ({ bindings: [] }),
      "connectors.google.status": () => ({
        connections: [{ scope: "personal", status: "pending_confirmation", google_email: "lan@example.com", expires_at: soon }],
        handoff_available: true,
      }),
    });
    expect(await screen.findByText("Connect lan@example.com?")).toBeTruthy();
    expect(await screen.findByText("That sign-in has ended", undefined, { timeout: 3000 })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Connect" })).toBeNull();
  });

  it("says an expired confirm connected nothing and offers to start again", async () => {
    show(<BusinessAppView appId="lich" />, {
      "sources.bindings.list": () => ({ bindings: [] }),
      "connectors.google.status": () => ({
        connections: [
          { scope: "personal", status: "pending_confirmation", google_email: "lan@example.com", expires_at: "2020-01-01T00:00:00Z" },
        ],
        handoff_available: true,
      }),
    });
    expect(await screen.findByText("That sign-in has ended")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Connect" })).toBeNull();
    expect(screen.getByRole("button", { name: "Start again" })).toBeTruthy();
  });

  it("says the Dewee server has not turned Google sign-in on, without sending anyone to an admin", async () => {
    show(<BusinessAppView appId="kho" />, {
      "sources.bindings.list": () => ({ bindings: [] }),
      "connectors.google.status": () => ({ connections: [], handoff_available: false }),
    });
    expect(await screen.findByText("Google sign-in isn't turned on for this Dewee server yet")).toBeTruthy();
    expect(screen.getByText(/the people who run this server turn on/)).toBeTruthy();
    cleanup();
    show(<BusinessAppView appId="kho" />, {
      "sources.bindings.list": () => ({ bindings: [] }),
      "connectors.google.status": () => ({ connections: [], handoff_available: true }),
      "connectors.google.connect": relayRefusal("FAILED_PRECONDITION", "google_client_not_configured"),
    });
    fireEvent.click(await screen.findByRole("button", { name: "Connect Google" }));
    expect(await screen.findByText("Google sign-in isn't turned on for this Dewee server yet")).toBeTruthy();
  });

  it("explains a picker the server does not offer and an old sign-in without the sources scope", async () => {
    show(<BusinessAppView appId="kho" />, {
      "sources.bindings.list": () => ({ bindings: [] }),
      "connectors.google.status": () => ({
        connections: [{ scope: "personal", status: "connected", products: ["sheets"] }],
        handoff_available: true,
        picker_available: true,
      }),
      "connectors.google.sheets.pick": relayRefusal("UNAVAILABLE", "google_picker_unavailable"),
    });
    fireEvent.click(await screen.findByRole("button", { name: "Pick a spreadsheet" }));
    expect(await screen.findByText("Picking a spreadsheet isn't available yet")).toBeTruthy();
    cleanup();
    show(<BusinessAppView appId="kho" />, { "sources.bindings.list": relayRefusal("PERMISSION_DENIED", "scope_required") });
    expect(await screen.findByText("Sign in to Dewee again")).toBeTruthy();
    expect(screen.getByRole("link", { name: "Sign in again" })).toBeTruthy();
    expect(screen.queryByText(/admin/i)).toBeNull();
  });

  it("asks before disconnecting Google, by the account's name, then reads everything again", async () => {
    const disconnect = vi.fn(() => ({ disconnected: true }));
    show(<BusinessAppView appId="kho" />, {
      "sources.bindings.list": () => ({ bindings: [stockBinding] }),
      "sources.rows.read": () => ({
        source: { binding_id: STOCK, title: "Kho Q1" },
        snapshot_at: SNAP,
        columns: [],
        rows: [],
        total_rows: 0,
      }),
      "connectors.google.status": () => ({
        connections: [{ scope: "personal", status: "connected", products: ["sheets"], google_email: "lan@example.com" }],
        handoff_available: true,
      }),
      "connectors.google.disconnect": disconnect,
    });
    fireEvent.click(await screen.findByRole("button", { name: "Disconnect Google" }));
    expect(screen.getByText("Disconnect lan@example.com?")).toBeTruthy();
    expect(disconnect).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Disconnect" }));
    await vi.waitFor(() => expect(disconnect).toHaveBeenCalledWith({}, expect.anything(), expect.anything()));
  });

  it("for a stock app with Google connected, picks a spreadsheet in the browser and polls the pick", async () => {
    const open = vi.fn();
    const PICK = "33333333-3333-4333-8333-333333333333";
    const status = vi.fn(() => ({ status: "pending" }));
    show(
      <BusinessAppView appId="kho" />,
      {
        "sources.bindings.list": () => ({ bindings: [] }),
        "connectors.google.status": () => ({
          connections: [{ scope: "personal", status: "connected", products: ["sheets"] }],
          handoff_available: true,
          picker_available: true,
        }),
        "connectors.google.sheets.pick": () => ({ pick_id: PICK, picker_url: "https://dewee.example/v1/integrations/google/picker#t=x" }),
        "connectors.google.sheets.pick.status": status,
      },
      "live",
      open,
    );
    fireEvent.click(await screen.findByRole("button", { name: "Pick a spreadsheet" }));
    await vi.waitFor(() => expect(open).toHaveBeenCalledWith("https://dewee.example/v1/integrations/google/picker#t=x"));
    await vi.waitFor(() => expect(status).toHaveBeenCalledWith({ pickId: PICK }, expect.anything(), expect.anything()));
    expect(await screen.findByText(/Pick the file in your browser/)).toBeTruthy();
  });

  it("stops polling a pick once a read fails, and says why", async () => {
    const PICK = "33333333-3333-4333-8333-333333333333";
    const status = vi.fn(relayRefusal("NOT_FOUND", "not_found"));
    show(<BusinessAppView appId="kho" />, {
      "sources.bindings.list": () => ({ bindings: [] }),
      "connectors.google.status": () => ({
        connections: [{ scope: "personal", status: "connected", products: ["sheets"] }],
        handoff_available: true,
        picker_available: true,
      }),
      "connectors.google.sheets.pick": () => ({ pick_id: PICK, picker_url: "https://dewee.example/v1/integrations/google/picker#t=x" }),
      "connectors.google.sheets.pick.status": status,
    });
    fireEvent.click(await screen.findByRole("button", { name: "Pick a spreadsheet" }));
    expect(await screen.findByText("This source is gone")).toBeTruthy();
    const calls = status.mock.calls.length;
    await new Promise((r) => setTimeout(r, 2500));
    expect(status.mock.calls.length).toBe(calls);
  });

  it("a connected calendar the server has not bound yet says so instead of loading forever", async () => {
    show(<BusinessAppView appId="lich" />, {
      "sources.bindings.list": () => ({ bindings: [] }),
      "connectors.google.status": () => ({
        connections: [{ scope: "personal", status: "connected", products: ["calendar"] }],
        handoff_available: true,
      }),
    });
    expect(await screen.findByText("Your calendar is connected")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Check again" })).toBeTruthy();
  });

  it("a connected calendar that never gets bound can connect again", async () => {
    const connect = vi.fn(() => ({
      authorization_url: "https://accounts.google.com/o/oauth2/v2/auth?state=x",
      expires_at: new Date(Date.now() + 600_000).toISOString(),
    }));
    show(<BusinessAppView appId="lich" />, {
      "sources.bindings.list": () => ({ bindings: [] }),
      "connectors.google.status": () => ({
        connections: [{ scope: "personal", status: "connected", products: ["calendar"] }],
        handoff_available: true,
      }),
      "connectors.google.connect": connect,
    });
    fireEvent.click(await screen.findByRole("button", { name: "Connect again" }));
    await vi.waitFor(() => expect(connect).toHaveBeenCalledWith({ products: ["calendar"] }, expect.anything(), expect.anything()));
  });

  it("treats a cancel with nothing left to cancel as done, not as an expired sign-in", async () => {
    const cancel = vi.fn(relayRefusal("NOT_FOUND", "google_no_pending_connection"));
    show(<BusinessAppView appId="lich" />, {
      "sources.bindings.list": () => ({ bindings: [] }),
      "connectors.google.status": () => ({
        connections: [{ scope: "personal", status: "pending_authorization", products: ["calendar"] }],
        handoff_available: true,
      }),
      "connectors.google.cancel": cancel,
    });
    fireEvent.click(await screen.findByRole("button", { name: "Cancel" }));
    await vi.waitFor(() => expect(cancel).toHaveBeenCalled());
    await new Promise((r) => setTimeout(r, 50));
    expect(screen.queryByText("That sign-in has ended")).toBeNull();
  });

  it("shows stock rows with the source and snapshot time, flags low stock and counts unreadable cells", async () => {
    show(<BusinessAppView appId="kho" />, {
      "sources.bindings.list": () => ({ bindings: [stockBinding] }),
      "sources.rows.read": () => ({
        source: { binding_id: STOCK, name: "stock", title: "Kho Q1", source: "google" },
        snapshot_at: SNAP,
        columns: stockBinding.columns,
        rows: [
          { sku: "A1", name: "Áo", qty: 2, reorder_level: 5 },
          { sku: "B2", name: "Quần", qty: null, reorder_level: 3 },
        ],
        total_rows: 2,
        cell_errors: [{ row: 3, column: "qty", reason: "not_a_number" }],
      }),
    });
    expect(await screen.findByText("Áo")).toBeTruthy();
    expect(screen.getAllByText("Low stock")).toHaveLength(1);
    expect(screen.getByText("1 cell could not be read and is left blank.")).toBeTruthy();
    expect(screen.getByText("2 rows")).toBeTruthy();
    expect(screen.getByText(/^From Kho Q1 · updated (today at \d{2}:\d{2}|18 Dec( 2026)?, \d{2}:\d{2})$/)).toBeTruthy();
    // Preset columns read in the app's language.
    expect(screen.getByRole("columnheader", { name: "Quantity" })).toBeTruthy();
    expect(screen.getByRole("columnheader", { name: "Reorder level" })).toBeTruthy();
  });

  it("formats numbers and dates in the app's locale and labels the orders columns", async () => {
    show(<BusinessAppView appId="don-hang" />, {
      "sources.bindings.list": () => ({
        bindings: [
          {
            ...stockBinding,
            name: "orders",
            columns: [
              { name: "order_id", type: "string" },
              { name: "total", type: "number" },
              { name: "updated_at", type: "string" },
            ],
          },
        ],
      }),
      "sources.rows.read": () => ({
        source: { binding_id: STOCK, title: "" },
        snapshot_at: SNAP,
        columns: [
          { name: "order_id", type: "string" },
          { name: "total", type: "number" },
          { name: "updated_at", type: "string" },
        ],
        rows: [{ order_id: "DH-1", total: 1250000, updated_at: "2025-03-04T05:06:00Z" }],
        total_rows: 1,
      }),
    });
    expect(await screen.findByText("1,250,000")).toBeTruthy();
    expect(screen.getByText(/4 Mar 2025/)).toBeTruthy();
    expect(screen.getByText("1 row")).toBeTruthy();
    expect(screen.getByRole("columnheader", { name: "Total" })).toBeTruthy();
    // No title: never "From  · updated".
    expect(screen.getByText(/^Updated /)).toBeTruthy();
  });

  it("says a deleted source is gone and reads the sources again", async () => {
    const bindings = vi.fn(() => ({ bindings: [stockBinding] }));
    show(<BusinessAppView appId="kho" />, {
      "sources.bindings.list": bindings,
      "sources.rows.read": relayRefusal("NOT_FOUND", "not_found"),
    });
    expect(await screen.findByText("This source is gone")).toBeTruthy();
    const before = bindings.mock.calls.length;
    fireEvent.click(screen.getByRole("button", { name: "Check again" }));
    await vi.waitFor(() => expect(bindings.mock.calls.length).toBeGreaterThan(before));
  });

  // A wait over the automatic retry's limit (5 s), so the notice shows at once.
  it("keeps Try again disabled until a rate limit's wait is over", { timeout: 12_000 }, async () => {
    show(<BusinessAppView appId="kho" />, {
      "sources.bindings.list": () => ({ bindings: [stockBinding] }),
      "sources.rows.read": () => {
        throw new RpcError({ code: "RATE_LIMITED", message: "x", retryAfterMs: 6000, details: { relayCode: "source_rate_limited" } });
      },
    });
    const button = (await screen.findByRole("button", { name: "Try again" })) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    expect(screen.getByText(/Try again in [56] seconds\./)).toBeTruthy();
    await vi.waitFor(() => expect(button.disabled).toBe(false), { timeout: 8000 });
  });

  it("offers a reconnect when the person's own source was revoked", async () => {
    show(<BusinessAppView appId="kho" />, {
      "sources.bindings.list": () => ({ bindings: [stockBinding] }),
      "sources.rows.read": relayRefusal("FAILED_PRECONDITION", "source_not_connected", {
        reason: "reconnect_required",
        owner_can_reconnect: true,
      }),
    });
    expect(await screen.findByText("Reconnect Google")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Connect Google" })).toBeTruthy();
  });

  it("asks for the owner when someone else's shared source was revoked", async () => {
    show(<BusinessAppView appId="kho" />, {
      "sources.bindings.list": () => ({ bindings: [stockBinding] }),
      "sources.rows.read": relayRefusal("FAILED_PRECONDITION", "source_not_connected", {
        reason: "reconnect_required",
        owner_can_reconnect: false,
      }),
    });
    expect(await screen.findByText("This source needs its owner")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Connect Google" })).toBeNull();
  });

  it("explains a person without access, a changed header and a rate limit", async () => {
    show(<BusinessAppView appId="kho" />, {
      "sources.bindings.list": relayRefusal("PERMISSION_DENIED", "forbidden"),
    });
    expect(await screen.findByText("You can't read this source")).toBeTruthy();
    cleanup();
    show(<BusinessAppView appId="kho" />, {
      "sources.bindings.list": () => ({ bindings: [stockBinding] }),
      "sources.rows.read": relayRefusal("INVALID_REQUEST", "source_schema_mismatch"),
    });
    expect(await screen.findByText("The sheet's columns changed")).toBeTruthy();
    cleanup();
    show(<BusinessAppView appId="kho" />, {
      "sources.bindings.list": () => ({ bindings: [stockBinding] }),
      "sources.rows.read": () => {
        throw new RpcError({ code: "RATE_LIMITED", message: "x", retryAfterMs: 30_000, details: { relayCode: "source_rate_limited" } });
      },
    });
    expect(await screen.findByText(/Try again in (30|29) seconds\./)).toBeTruthy();
  });
});

describe("Home Today card", () => {
  it("renders nothing without a calendar source", async () => {
    const reads = vi.fn(() => ({ bindings: [stockBinding] }));
    show(<SourceTodayCard />, { "sources.bindings.list": reads });
    await vi.waitFor(() => expect(reads).toHaveBeenCalled());
    expect(screen.queryByText("Today")).toBeNull();
    expect(document.querySelector(".st-grid")).toBeNull();
  });

  it("lists today's events from the person's calendar with their source", async () => {
    const events = vi.fn(() => ({
      source: { binding_id: CAL, name: "calendar", title: "Lan's calendar" },
      snapshot_at: SNAP,
      events: [
        { title: "Gặp nhà cung cấp", start: "2026-12-18T03:00:00Z", end: "2026-12-18T04:00:00Z", all_day: false, attendees_count: 3 },
      ],
      truncated: true,
    }));
    show(<SourceTodayCard />, {
      "sources.bindings.list": () => ({ bindings: [calendarBinding, stockBinding] }),
      "sources.events.list": events,
    });
    expect(await screen.findByText("Gặp nhà cung cấp")).toBeTruthy();
    expect(screen.getByText("3 people")).toBeTruthy();
    expect(screen.getByText("More events than shown here.")).toBeTruthy();
    expect(screen.getByText(/From Lan's calendar/)).toBeTruthy();
    const params = (events.mock.calls[0] as unknown[])[0] as Record<string, unknown>;
    expect(params.bindingId).toBe(CAL);
  });
});

describe("source model", () => {
  it("picks the person's own calendar and a stock table by name or by columns", () => {
    const shared = { ...calendarBinding, id: "x", scope: "workspace" as const, owned: false, columns: [] };
    const own = { ...calendarBinding, scope: "personal" as const, kind: "calendar" as const, columns: [] };
    expect(bindingFor({ kind: "calendar" }, [shared as never, own as never])?.id).toBe(CAL);
    const renamed = { ...stockBinding, name: "kho-hang", kind: "table" as const, scope: "workspace" as const };
    expect(bindingFor({ kind: "table", preset: "stock" }, [renamed as never])?.name).toBe("kho-hang");
    expect(bindingFor({ kind: "table", preset: "orders" }, [renamed as never])).toBeUndefined();
  });

  it("flags low stock only for numbers at or under the level", () => {
    expect(isLowStock({ qty: 5, reorder_level: 5 })).toBe(true);
    expect(isLowStock({ qty: 6, reorder_level: 5 })).toBe(false);
    expect(isLowStock({ qty: null, reorder_level: 5 })).toBe(false);
  });

  it("asks Google again for every product the person's own connection holds", () => {
    const own = (status: string, products: string[]) => ({ scope: "personal", status, products }) as never;
    expect(productsFor("sheets", undefined)).toEqual(["sheets"]);
    expect(productsFor("sheets", own("connected", ["calendar"]))).toEqual(["calendar", "sheets"]);
    expect(productsFor("calendar", own("reconnect_required", ["sheets"]))).toEqual(["calendar", "sheets"]);
    // A sign-in still under way grants nothing yet.
    expect(productsFor("sheets", own("pending_confirmation", ["calendar"]))).toEqual(["sheets"]);
  });

  it("reads one local day", () => {
    const { from, to } = dayRange(new Date(2026, 11, 18, 15, 0));
    expect(new Date(to).getTime() - new Date(from).getTime()).toBe(24 * 3600_000);
  });
});
