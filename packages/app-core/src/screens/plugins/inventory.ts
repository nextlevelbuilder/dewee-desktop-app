import { CONNECTOR_ID, type InstalledKind } from "@dewee/core";
import { isRec, readEntries, requireList, str } from "../../features/agents/payload";

/**
 * The connector inventory a server reads for a member who may manage integrations
 * (`connectors.list`, `installed.list`): the workspace's MCP servers and channels with the status
 * the console shows, and its installed skills and packages. No URL, credential, channel config or
 * tool list reaches the client; the server reports no version, summary or tools for a connector.
 */

/**
 * A connector's status as the server words it. `enabled` is switched on with no health reported;
 * `unknown` is a status that could not be read, or a word this client does not know.
 */
export const CONNECTOR_STATUSES = [
  "connected",
  "enabled",
  "pending",
  "authorization_required",
  "reauthorization_required",
  "awaiting_consent",
  "inbound_unverifiable",
  "disabled",
  "unknown",
] as const;
export type ConnectorStatus = (typeof CONNECTOR_STATUSES)[number];

export interface LiveConnector {
  id: string;
  kind: "mcp" | "channel";
  name: string;
  /** MCP: `stdio`, `sse` or `streamable-http`; channel: its platform, for example `telegram`. */
  transport: string;
  enabled: boolean;
  status: ConnectorStatus;
  /** The server's short error code from the last sign-in attempt, when it reports one. */
  lastErrorCode?: string;
  /** Signing in again is done in the Dewee console; this client does not carry it. */
  needsReconnect: boolean;
}

export interface ConnectorList {
  connectors: LiveConnector[];
  /** The server listed only part of its servers or channels. */
  truncated: boolean;
}

export interface InstalledItem {
  name: string;
  version: string;
  /** Skills: where the skill comes from; packages: its manager (`system`, `pip`, `npm`, `github`). */
  source: string;
  status: string;
}

export interface InstalledList {
  items: InstalledItem[];
  truncated: boolean;
  /** Package managers whose listing failed: their packages are unknown, not absent. */
  unavailableSources: string[];
}

function toConnector(raw: unknown): LiveConnector | undefined {
  if (!isRec(raw)) return undefined;
  const id = str(raw, "id");
  const name = str(raw, "name");
  const transport = str(raw, "transport");
  const kind = raw.kind === "mcp" || raw.kind === "channel" ? raw.kind : undefined;
  if (!id || !CONNECTOR_ID.test(id) || !kind || !name || !transport || typeof raw.enabled !== "boolean") return undefined;
  const connector: LiveConnector = {
    id,
    kind,
    name,
    transport,
    enabled: raw.enabled,
    status: CONNECTOR_STATUSES.find((s) => s === raw.status) ?? "unknown",
    needsReconnect: raw.needsReconnect === true,
  };
  const code = str(raw, "lastErrorCode");
  if (code) connector.lastErrorCode = code;
  return connector;
}

/** The connector list. A missing list is unreadable; an empty one is "no connectors". */
export function parseConnectors(raw: unknown): ConnectorList {
  const connectors = readEntries("connectors.list", requireList("connectors.list", raw, "connectors"), toConnector);
  return { connectors, truncated: isRec(raw) && raw.truncated === true };
}

function toItem(raw: unknown): InstalledItem | undefined {
  if (!isRec(raw)) return undefined;
  const name = str(raw, "name");
  const source = str(raw, "source");
  const status = str(raw, "status");
  if (!name || !source || !status || typeof raw.version !== "string") return undefined;
  return { name, version: raw.version.trim(), source, status };
}

/** The installed skills or packages. A missing list is unreadable; an empty one is "none installed". */
export function parseInstalled(raw: unknown, kind: InstalledKind): InstalledList {
  const method = `installed.list(${kind})`;
  const items = readEntries(method, requireList(method, raw, "items"), toItem);
  const sources = isRec(raw) && Array.isArray(raw.unavailableSources) ? raw.unavailableSources : [];
  return {
    items,
    truncated: isRec(raw) && raw.truncated === true,
    unavailableSources: sources.filter((s): s is string => typeof s === "string" && s !== ""),
  };
}
