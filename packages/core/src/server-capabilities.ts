/**
 * The capability map built from the server's capability read
 * (`GET /api/client/v1/workspaces/{id}/capabilities`). The read is advisory: it decides what
 * the client shows, never what it may do. Every route still re-checks its scope, permission
 * and flags, and a route's refusal wins over an `on` read earlier.
 *
 * Fail closed: an id is `live` only when every server entry it needs is reported `on` for the
 * signed-in principal and the open workspace. Signed out, a read in flight, a failed read, an
 * entry the server does not report, and a state this client does not know all leave it `gated`,
 * with the reason its screen explains. The map never resolves an id to `demo`.
 */
import type { FeatureId, GateReason } from "./capabilities";
import type { ClientMethod } from "./protocol";
import { type RequestOptions, RpcError, type Transport } from "./transport";

/** One route group's state as the server reports it. */
export type ServerCapabilityState = "on" | "off" | "scope_required" | "forbidden" | "unsupported";

/** The entries of one capability read, by name (`chat`, or a child such as `chat.pins`). */
export type ServerFeatures = Readonly<Record<string, ServerCapabilityState>>;

const STATES: ReadonlySet<string> = new Set<ServerCapabilityState>(["on", "off", "scope_required", "forbidden", "unsupported"]);

/**
 * The server entries each id needs, all `on`. A child entry (`group.child`) also needs its
 * group. Ids not listed here have no wired client route yet and stay `gated` whatever the
 * server says. The child names of kept ids are proposals the server does not report yet, so
 * those ids stay `gated` until it does; a group flag alone never turns one on.
 */
export const SERVER_ENTRIES: Readonly<Partial<Record<FeatureId, readonly string[]>>> = {
  chat: ["chat"],
  agents: ["chat"],
  sessions: ["chat"],
  "tls-server-trust": ["tls_server_trust"],
  "apps-isolated": ["packages.entry"],
  "apps-community": ["packages.catalog"],
  "apps-business": ["connectors.google", "packages.install"],
  "widget-refund": ["work.approvals", "work.refund_adapter"],
  "room-pins": ["chat.pins"],
  "room-widgets": ["chat.widgets"],
  "apps-host": ["packages.install"],
  "agent-commands": ["agents.commands"],
  "extension-commands": ["packages.commands"],
  "channel-bridge": ["chat.room_links"],
  "undo-send": ["chat.retract"],
  "undo-accept": ["work.accept_revert"],
  "approval-amend": ["work.approval_amend"],
  "task-pause": ["work.task_pause"],
  "task-templates": ["work.task_templates"],
  "work-metrics": ["usage.work_metrics"],
  "knowledge-write": ["knowledge.write"],
  "knowledge-drive": ["connectors.google_drive"],
  "agent-admin": ["agents.write"],
  "audit-export": ["activity.export"],
  "approval-policy": ["policy.agent_approvals"],
  search: ["search"],
  "crash-reports": ["diagnostics.crash_reports"],
  "member-roles": ["members.roles"],
  "spend-caps": ["usage.caps", "usage.caps_write"],
};

const isRec = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

const stateOf = (entry: Record<string, unknown>): ServerCapabilityState =>
  typeof entry.state === "string" && STATES.has(entry.state) ? (entry.state as ServerCapabilityState) : "off";

/**
 * A group's child entries, named `group.child`. The server's contract (the capability section of
 * `docs/dewee-client-oauth-and-bff.md` in the Dewee repository) defines no child entries yet; this
 * reads the shape the client asked for there, `features.<group>.children.<child>: {state}`. Only
 * this helper knows the shape, so it alone follows the contract once the server defines it.
 */
function childEntries(group: string, entry: Record<string, unknown>): [string, ServerCapabilityState][] {
  if (!isRec(entry.children)) return [];
  return Object.entries(entry.children).flatMap(([child, value]) => (isRec(value) ? [[`${group}.${child}`, stateOf(value)]] : []));
}

/**
 * The entries of a capability read, or null when the answer is not one. An entry whose state
 * this client does not know counts as `off`; an entry that is not an object is skipped, as is
 * any group no id needs (it is simply never looked up).
 */
export function parseCapabilityRead(raw: unknown): ServerFeatures | null {
  if (!isRec(raw) || !isRec(raw.features)) return null;
  const out: Record<string, ServerCapabilityState> = {};
  for (const [name, entry] of Object.entries(raw.features)) {
    // A dotted name is a child entry, which only `childEntries` reads.
    if (!isRec(entry) || name.includes(".")) continue;
    out[name] = stateOf(entry);
    for (const [child, state] of childEntries(name, entry)) out[child] = state;
  }
  return out;
}

/**
 * What a server without the capability route offers: chat, as before the route existed, and
 * nothing else. The server still checks every chat request itself.
 */
export const LEGACY_FEATURES: ServerFeatures = { chat: "on" };

/** Relay codes that say the server itself answered about this workspace, so its route exists. */
const ROUTE_ANSWERED: ReadonlySet<string> = new Set([
  "client_unavailable",
  "scope_required",
  "forbidden",
  "membership_suspended",
  "no_workspace",
]);

/**
 * True when the capability read failed only because the server has no such route: a 404 the
 * server did not explain otherwise, or a success answer whose body is not JSON (an older server
 * answering every path with a page). Hosts mark the latter with the relay code `not_json`.
 */
export function routeMissing(error: unknown): boolean {
  if (!(error instanceof RpcError)) return false;
  const code = relayCodeOf(error);
  // `client_api_unavailable`: the web BFF's name for an upstream 404 that was not JSON.
  if (code === "not_json" || code === "client_api_unavailable") return true;
  if (code && ROUTE_ANSWERED.has(code)) return false;
  return error.code === "NOT_FOUND";
}

/** Worst first, as the server orders them: what the person cannot change before what they can. */
const ORDER: readonly Exclude<ServerCapabilityState, "on">[] = ["unsupported", "off", "scope_required", "forbidden"];
const REASON: Readonly<Record<Exclude<ServerCapabilityState, "on">, GateReason>> = {
  unsupported: "unsupported",
  off: "off",
  scope_required: "scope-required",
  forbidden: "forbidden",
};

/** The entries `id` needs: each listed entry, and the group of each child entry. */
function required(id: FeatureId): readonly string[] {
  const entries = SERVER_ENTRIES[id];
  if (!entries) return [];
  const all = new Set<string>();
  for (const entry of entries) {
    const dot = entry.indexOf(".");
    if (dot > 0) all.add(entry.slice(0, dot));
    all.add(entry);
  }
  return [...all];
}

/** One id against one read: `live` only when every entry it needs is `on`. */
export function resolveFeature(id: FeatureId, features: ServerFeatures): { availability: "live" | "gated"; reason?: GateReason } {
  const needs = required(id);
  if (!needs.length) return { availability: "gated", reason: "unsupported" };
  const states = needs.map((name) => (Object.hasOwn(features, name) ? features[name] : "unsupported"));
  const worst = ORDER.find((state) => states.includes(state));
  return worst ? { availability: "gated", reason: REASON[worst] } : { availability: "live" };
}

/** The relay's own error code, as the web BFF (`relayCode`) or the desktop host (`relay_code`) carries it. */
export function relayCodeOf(error: unknown): string | undefined {
  if (!(error instanceof RpcError) || !isRec(error.details)) return undefined;
  const code = error.details.relayCode ?? error.details.relay_code;
  return typeof code === "string" ? code : undefined;
}

/** Codes that say the server's flags, the sign-in's scopes or the member's permissions changed. */
const RECHECK_CODES: ReadonlySet<string> = new Set(["client_unavailable", "scope_required", "forbidden", "membership_suspended"]);

/** True when a route's refusal means the capability map may be out of date. */
export function shouldRecheck(error: unknown): boolean {
  if (!(error instanceof RpcError)) return false;
  const code = relayCodeOf(error);
  if (code && RECHECK_CODES.has(code)) return true;
  return error.code === "PERMISSION_DENIED" || error.code === "TENANT_ACCESS_REVOKED";
}

/** Why the capability read itself failed, as every id's reason. */
export function readFailure(error: unknown): GateReason {
  const code = relayCodeOf(error);
  if (code === "client_unavailable") return "off";
  if (code === "scope_required") return "scope-required";
  if (code === "forbidden" || code === "membership_suspended") return "forbidden";
  if (code === "no_workspace") return "no-workspace";
  if (!(error instanceof RpcError)) return "unreachable";
  // A route this server does not have, or a workspace this member can no longer open.
  if (code === "not_found" || error.code === "NOT_FOUND") return "unsupported";
  if (error.code === "PERMISSION_DENIED" || error.code === "TENANT_ACCESS_REVOKED") return "forbidden";
  // The route refused this sign-in.
  if (error.code === "UNAUTHENTICATED") return "scope-required";
  return "unreachable";
}

export interface CapabilitySource {
  /**
   * Who and where the read is for (the signed-in principal and the open workspace), or null
   * while nobody is signed in. It changes on an account or workspace change.
   */
  scope(): string | null;
  /**
   * Reads the capability route for the current scope. `fresh` is a person's Try again: the
   * open workspace is read again past any cached answer.
   */
  read(signal: AbortSignal, fresh: boolean): Promise<unknown>;
}

export interface ServerCapabilities {
  get(id: FeatureId): "live" | "gated";
  reason(id: FeatureId): GateReason | undefined;
  subscribe(listener: () => void): () => void;
  revision(): number;
  /** A person's Try again: reads again for the same scope, showing the pending state after a failure. */
  refresh(): void;
  /**
   * The scope may have changed. A new scope drops the previous map at once (nothing of the
   * previous workspace or principal is shown) and reads again; the same scope changes nothing.
   */
  sync(): void;
  /** A route's error: reads again when it says the map may be out of date. Never swallows it. */
  recheck(error: unknown): void;
  dispose(): void;
}

type View =
  | { kind: "signed-out" }
  | { kind: "pending" }
  | { kind: "failed"; reason: GateReason }
  | { kind: "ready"; features: ServerFeatures };

/** How long one capability read may take before it counts as failed (and Try again is offered). */
export const CAPABILITY_READ_MS = 15_000;

/** The capability map of one host, read from `source`. Call `sync` once the host can answer `scope`. */
export function createServerCapabilities(
  source: CapabilitySource,
  { timeoutMs = CAPABILITY_READ_MS }: { timeoutMs?: number } = {},
): ServerCapabilities {
  const listeners = new Set<() => void>();
  let scope: string | null = null;
  let view: View = { kind: "signed-out" };
  let rev = 0;
  let inFlight: AbortController | null = null;
  let disposed = false;

  const set = (next: View) => {
    if (JSON.stringify(next) === JSON.stringify(view)) return;
    view = next;
    rev += 1;
    for (const listener of [...listeners]) {
      try {
        listener();
      } catch (error) {
        console.error("A capability listener failed", error);
      }
    }
  };

  const read = (fresh = false) => {
    if (disposed || scope === null) return;
    const forScope = scope;
    const controller = new AbortController();
    inFlight = controller;
    // An answer counts only while it is the latest read and its scope is still current.
    const current = () => inFlight === controller && !controller.signal.aborted && scope === forScope && source.scope() === forScope;
    const settle = (next: View) => {
      if (!current()) return;
      clearTimeout(deadline);
      inFlight = null;
      set(next);
    };
    // A read that hangs is stopped and shown as failed, never as an endless skeleton.
    const deadline = setTimeout(() => {
      settle({ kind: "failed", reason: "unreachable" });
      controller.abort();
    }, timeoutMs);
    controller.signal.addEventListener("abort", () => clearTimeout(deadline), { once: true });
    let answer: Promise<unknown>;
    try {
      answer = source.read(controller.signal, fresh);
    } catch (error) {
      answer = Promise.reject(error);
    }
    answer.then(
      (raw) => {
        const features = parseCapabilityRead(raw);
        settle(features ? { kind: "ready", features } : { kind: "failed", reason: "unreachable" });
      },
      // An older server without the route keeps today's chat; every other failure shows why.
      (error: unknown) =>
        settle(routeMissing(error) ? { kind: "ready", features: LEGACY_FEATURES } : { kind: "failed", reason: readFailure(error) }),
    );
  };

  const stopRead = () => {
    inFlight?.abort();
    inFlight = null;
  };

  /** Reads again unless a read is out; the map shown stays until the answer, unless it was a failure. */
  const reread = (fresh: boolean) => {
    if (disposed || scope === null || inFlight) return;
    if (view.kind === "failed") set({ kind: "pending" });
    read(fresh);
  };

  return {
    get(id) {
      return view.kind === "ready" ? resolveFeature(id, view.features).availability : "gated";
    },
    reason(id) {
      switch (view.kind) {
        case "signed-out":
          return "signed-out";
        case "pending":
          return "pending";
        case "failed":
          return view.reason;
        case "ready":
          return resolveFeature(id, view.features).reason;
      }
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    revision: () => rev,
    refresh: () => reread(true),
    sync() {
      if (disposed) return;
      const next = source.scope();
      if (next === scope) return;
      stopRead();
      scope = next;
      if (next === null) {
        set({ kind: "signed-out" });
        return;
      }
      set({ kind: "pending" });
      read();
    },
    recheck(error) {
      if (shouldRecheck(error)) reread(false);
    },
    dispose() {
      disposed = true;
      stopRead();
      listeners.clear();
    },
  };
}

/**
 * `inner`, with every refused request also reported to `caps.recheck`, so a route that answers
 * `client_unavailable`, `scope_required` or 403 has the map read again. The refusal still
 * reaches the caller: a route's answer wins over any `on` read earlier.
 */
export function recheckOnRefusal(inner: Transport, caps: Pick<ServerCapabilities, "recheck">): Transport {
  return {
    kind: inner.kind,
    subscribe: (event, listener) => inner.subscribe(event, listener),
    onState: (listener) => inner.onState(listener),
    state: () => inner.state(),
    dispose: () => inner.dispose(),
    async request<T>(method: ClientMethod, params?: unknown, options?: RequestOptions): Promise<T> {
      try {
        return await inner.request<T>(method, params, options);
      } catch (error) {
        caps.recheck(error);
        throw error;
      }
    },
  };
}
