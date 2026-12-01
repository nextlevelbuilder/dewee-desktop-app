import type { Locale } from "@dewee/core";

/** Text supplied by a catalog entry in every UI language. */
export type Localized = Record<Locale, string>;

export const localized = (en: string, vi: string): Localized => ({ en, vi });

/** Provenance tier shown as a trust badge plus a label. */
export type AppTrust = "official" | "community" | "mcp";

export const APP_CATEGORIES = ["sales", "warehouse", "accounting", "marketing", "dev-tools", "widgets"] as const;
export type AppCategory = (typeof APP_CATEGORIES)[number];

export const STORE_TABS = ["discover", "official", "community", "installed"] as const;
export type StoreTab = (typeof STORE_TABS)[number];

export type ContributionKind = "dock" | "widget" | "pin" | "inbox" | "command" | "agent-tool";

export interface Contribution {
  kind: ContributionKind;
  detail: Localized;
}

/** One permission a package asks for. Requesting it in a manifest grants nothing. */
export interface PermissionRequest {
  id: string;
  label: Localized;
  optional: boolean;
}

export interface CatalogEntry {
  id: string;
  name: string;
  /** Short monogram used when there is no icon image. */
  mono: string;
  color?: string;
  iconUrl?: string;
  trust: AppTrust;
  category: AppCategory;
  publisher: string;
  summary: Localized;
  version: string;
  installed: boolean;
  /** Illustrative adoption count; only ever rendered with the DEMO DATA marker. */
  installs?: number;
  /** MCP App entries come from a connected MCP server. */
  mcpServer?: { name: string; version: string };
}

export interface DataAccessRow {
  label: Localized;
  state: "connected" | "always-ask" | "reconnect";
}

/** Details for the mini-app page: what it adds, what it can reach, which versions exist. */
export interface AppProfile {
  reviewed: boolean;
  hosts: Localized;
  contributes: Contribution[];
  dataAccess: DataAccessRow[];
  rooms: string[];
  /** Newest first; the first entry is the active version. */
  versions: string[];
  /** Sample of what the app renders in the dock and in messages (orders app only). */
  preview?: OrdersPreview;
}

export type OrderState = "needs-reply" | "shipped" | "refund-asked";

export interface OrdersPreview {
  orders: { id: string; channel: string; items: number; state: OrderState }[];
  refund: { order: string; items: number; amountVnd: number; draft: string; draftLang: string };
}

/** Pre-install review of a signed package. */
export interface InstallReview {
  digestVerified: boolean;
  signedByPublisher: boolean;
  isolation: Localized;
  contributes: Contribution[];
  permissions: PermissionRequest[];
  network: string[];
  /** Rooms the installer may limit the app to; "workspace" is always offered as well. */
  rooms: string[];
  retentionDays: number;
}

export type ConnectorKind = "mcp" | "mcp-legacy" | "channel";
export type ConnectorStatus = "on" | "reconnect" | "off";
export type ConformanceResult = "verified" | "not-offered" | "failed";

export interface Connector {
  id: string;
  name: string;
  kind: ConnectorKind;
  mono: string;
  color?: string;
  iconUrl?: string;
  version?: string;
  status: ConnectorStatus;
  summary: Localized;
}

export interface ConformanceRow {
  /** Connector this row describes; the table shows that connector's display name. */
  connectorId: string;
  protocol: "modern" | "legacy";
  tools: ConformanceResult;
  forms: ConformanceResult;
  apps: ConformanceResult;
  tasks: ConformanceResult;
}

export interface AppsData {
  catalog: CatalogEntry[];
  featuredId: string;
  profiles: Record<string, AppProfile>;
  reviews: Record<string, InstallReview>;
  connectors: Connector[];
  conformance: ConformanceRow[];
}
