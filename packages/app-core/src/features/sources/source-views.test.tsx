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
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type Runtime, RuntimeProvider } from "../../runtime";
import { bindingFor, dayRange, isLowStock } from "./model";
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

const refusal = (code: string, details?: object) => () => {
  throw new RpcError({ code, message: code, ...(details ? { details } : {}) });
};

function show(
  view: React.ReactNode,
  handlers: Partial<Record<ClientMethod, FixtureHandler>>,
  availability: Availability = "live",
  openExternal: (url: string) => void = () => {},
) {
  const runtime: Runtime = {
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

afterEach(cleanup);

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
      expires_at: "2026-12-18T10:00:00Z",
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
    expect(connect).toHaveBeenCalledWith({ scope: "personal", products: ["calendar"] }, expect.anything(), expect.anything());
    expect(await screen.findByRole("button", { name: "I've signed in" })).toBeTruthy();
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
    await vi.waitFor(() => expect(confirm).toHaveBeenCalledWith({ scope: "personal" }, expect.anything(), expect.anything()));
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

  it("says when the server has no Google sign-in set up", async () => {
    show(<BusinessAppView appId="kho" />, {
      "sources.bindings.list": () => ({ bindings: [] }),
      "connectors.google.status": () => ({ connections: [], handoff_available: false }),
    });
    expect(await screen.findByText("Google isn't set up on this server")).toBeTruthy();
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
    expect(screen.getByText("1 cells could not be read and are left blank.")).toBeTruthy();
    expect(screen.getByText(/From Kho Q1 · updated/)).toBeTruthy();
  });

  it("offers a reconnect when the person's own source was revoked", async () => {
    show(<BusinessAppView appId="kho" />, {
      "sources.bindings.list": () => ({ bindings: [stockBinding] }),
      "sources.rows.read": refusal("SOURCE_NOT_CONNECTED", { reason: "reconnect_required", owner_can_reconnect: true }),
    });
    expect(await screen.findByText("Reconnect Google")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Connect Google" })).toBeTruthy();
  });

  it("asks for the owner when someone else's shared source was revoked", async () => {
    show(<BusinessAppView appId="kho" />, {
      "sources.bindings.list": () => ({ bindings: [stockBinding] }),
      "sources.rows.read": refusal("SOURCE_NOT_CONNECTED", { reason: "reconnect_required", owner_can_reconnect: false }),
    });
    expect(await screen.findByText("This source needs its owner")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Connect Google" })).toBeNull();
  });

  it("explains a person without access, a changed header and a rate limit", async () => {
    show(<BusinessAppView appId="kho" />, {
      "sources.bindings.list": refusal("PERMISSION_DENIED"),
    });
    expect(await screen.findByText("You can't read this source")).toBeTruthy();
    cleanup();
    show(<BusinessAppView appId="kho" />, {
      "sources.bindings.list": () => ({ bindings: [stockBinding] }),
      "sources.rows.read": refusal("SOURCE_SCHEMA_MISMATCH"),
    });
    expect(await screen.findByText("The sheet's columns changed")).toBeTruthy();
    cleanup();
    show(<BusinessAppView appId="kho" />, {
      "sources.bindings.list": () => ({ bindings: [stockBinding] }),
      "sources.rows.read": refusal("SOURCE_RATE_LIMITED", { retry_after_seconds: 30 }),
    });
    expect(await screen.findByText("Try again in 30 seconds.")).toBeTruthy();
  });
});

describe("Home Today card", () => {
  it("renders nothing without a calendar source", async () => {
    const reads = vi.fn(() => ({ bindings: [stockBinding] }));
    show(<SourceTodayCard />, { "sources.bindings.list": reads });
    await vi.waitFor(() => expect(reads).toHaveBeenCalled());
    expect(screen.queryByText("Today")).toBeNull();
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

  it("reads one local day", () => {
    const { from, to } = dayRange(new Date(2026, 11, 18, 15, 0));
    expect(new Date(to).getTime() - new Date(from).getTime()).toBe(24 * 3600_000);
  });
});
