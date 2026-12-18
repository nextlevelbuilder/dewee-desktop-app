/**
 * The connected-source methods of the desktop transport. The shared request rules
 * (`sourcesCall`) refuse anything out of shape first; the host then gets a typed request it
 * checks again and turns into the relay path itself, so the WebView never names a path.
 */

import { type ClientMethod, isSourcesMethod, type RequestOptions, RpcError, sourcesCall } from "@dewee/core";
import type { ClientRelay } from "./desktop-session";

/** The host's operation for each method. */
const OPS: Partial<Record<ClientMethod, SourcesOp>> = {
  "sources.bindings.list": "bindings",
  "sources.events.list": "events",
  "sources.rows.read": "rows",
  "connectors.google.status": "google_status",
  "connectors.google.connect": "google_connect",
  "connectors.google.confirm": "google_confirm",
  "connectors.google.cancel": "google_cancel",
  "connectors.google.sheets.pick": "sheets_pick",
  "connectors.google.sheets.pick.status": "sheets_pick_status",
};

export type SourcesOp =
  | "bindings"
  | "events"
  | "rows"
  | "google_status"
  | "google_connect"
  | "google_confirm"
  | "google_cancel"
  | "sheets_pick"
  | "sheets_pick_status";

/** What the host takes: the operation plus only the fields that operation reads. */
export interface HostSourcesRequest {
  workspaceId: string;
  op: SourcesOp;
  bindingId?: string;
  from?: string;
  to?: string;
  limit?: number;
  offset?: number;
  scope?: string;
  products?: string[];
  name?: string;
  preset?: string;
  pickId?: string;
}

const KEYS = ["bindingId", "from", "to", "limit", "offset", "scope", "products", "name", "preset", "pickId"] as const;

/**
 * One connected-source call through the host. Reads take the signal; a step (connect, confirm,
 * cancel, pick) takes none, because one that was sent cannot be withdrawn.
 */
export async function desktopSourcesRequest(
  relay: ClientRelay,
  method: ClientMethod,
  raw: unknown,
  options: RequestOptions,
  workspace: (signal?: AbortSignal) => Promise<string>,
  sideEffectWorkspace: () => Promise<string>,
): Promise<unknown> {
  const op = isSourcesMethod(method) ? OPS[method] : undefined;
  if (!op) throw new RpcError({ code: "NOT_IMPLEMENTED", message: `${method} is not available in this app yet` });
  const call = sourcesCall(method, raw);
  const p = (typeof raw === "object" && raw !== null ? raw : {}) as Record<string, unknown>;
  const fields: Partial<HostSourcesRequest> = {};
  for (const key of KEYS) if (p[key] !== undefined) (fields as Record<string, unknown>)[key] = p[key];
  // Defaults the shared rules applied (the personal scope) go to the host as sent upstream.
  if (call.body && typeof call.body.scope === "string") fields.scope = call.body.scope;
  if (call.method === "GET") {
    const workspaceId = await workspace(options.signal);
    return relay.sources({ workspaceId, op, ...fields }, { signal: options.signal });
  }
  const workspaceId = await sideEffectWorkspace();
  return relay.sources({ workspaceId, op, ...fields });
}
