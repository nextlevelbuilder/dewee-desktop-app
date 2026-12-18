import type { GoogleConnection, GoogleProduct, SourceBinding, TablePreset } from "@dewee/core";

/** The official business mini-apps that read connected sources, by their catalog ids. */
export type BusinessAppId = "lich" | "kho" | "don-hang";

export type BusinessNeed = { kind: "calendar" } | { kind: "table"; preset: TablePreset };

export const BUSINESS_APPS: Readonly<Record<BusinessAppId, BusinessNeed>> = {
  lich: { kind: "calendar" },
  kho: { kind: "table", preset: "stock" },
  "don-hang": { kind: "table", preset: "orders" },
};

export function isBusinessApp(id: string): id is BusinessAppId {
  return Object.hasOwn(BUSINESS_APPS, id);
}

/** The columns each table preset declares (the Gateway's presets; the sheet's first row names them). */
export const PRESET_COLUMNS: Readonly<Record<TablePreset, readonly string[]>> = {
  stock: ["sku", "name", "qty", "reorder_level"],
  orders: ["order_id", "customer", "status", "total", "updated_at"],
};

/**
 * The binding an app reads. A calendar app reads the person's own calendar first, then a
 * shared one. A table app reads the binding named after its preset (what the pick step names
 * it), else the first table whose columns hold every preset column.
 */
export function bindingFor(need: BusinessNeed, bindings: readonly SourceBinding[]): SourceBinding | undefined {
  if (need.kind === "calendar") {
    const calendars = bindings.filter((b) => b.kind === "calendar");
    return calendars.find((b) => b.scope === "personal" && b.owned) ?? calendars.find((b) => b.scope === "personal") ?? calendars[0];
  }
  const tables = bindings.filter((b) => b.kind === "table");
  const wanted = PRESET_COLUMNS[need.preset];
  return tables.find((b) => b.name === need.preset) ?? tables.find((b) => wanted.every((c) => b.columns.some((col) => col.name === c)));
}

/** The start and end of the local day around `now`, as RFC 3339 instants. */
export function dayRange(now: Date): { from: string; to: string } {
  const start = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const end = new Date(start);
  end.setDate(end.getDate() + 1);
  return { from: start.toISOString(), to: end.toISOString() };
}

/** Whether a stock row is at or under its reorder level. */
export function isLowStock(row: Record<string, unknown>): boolean {
  const qty = row.qty;
  const level = row.reorder_level;
  return typeof qty === "number" && typeof level === "number" && qty <= level;
}

/** The Google product each app reads. */
export const PRODUCT_OF: Readonly<Record<BusinessNeed["kind"], GoogleProduct>> = { calendar: "calendar", table: "sheets" };

/**
 * What a (re)connect asks Google for: the product the app needs plus every product the person's
 * own connection already holds, so connecting Sheets for stock never drops a granted calendar.
 */
export function productsFor(need: GoogleProduct, own: GoogleConnection | undefined): GoogleProduct[] {
  const held = own && (own.status === "connected" || own.status === "reconnect_required") ? own.products : [];
  return (["calendar", "sheets"] as const).filter((p) => p === need || held.includes(p));
}
