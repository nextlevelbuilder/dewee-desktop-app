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
 *
 * Rate: capability reads share the server's per-person read limit with the other client reads
 * (agents, conversations). A re-read a refusal asks for is coalesced (see `RECHECK_GAP_MS`), so
 * a screen whose route keeps refusing cannot spend that limit on capability reads.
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
  rooms: ["collab"],
  // Renaming a room and changing its topic or visibility: no entry of its own, so the read's
  // contract version says the server serves it (`room_update`, filed by `parseCapabilityRead`).
  "room-settings": ["collab", "room_update"],
  "direct-messages": ["collab"],
  "room-agents": ["collab.agent_adapter"],
  agents: ["chat"],
  sessions: ["chat"],
  // The work group: approvals (what this person asked for; deciders also read the whole
  // workspace's), the person's own tasks and their run timelines. The Inbox is made of the two.
  // Every route re-checks its scope, permission and flag; deciding also needs task management
  // and a workspace owner or admin, which the decision route checks. The conversation's
  // "View steps" gate reads `tasks` for the run timeline (app-core run-steps-panel): moving
  // `tasks` off this entry means moving that gate too.
  approvals: ["work"],
  tasks: ["work"],
  inbox: ["work"],
  // Team task reads need team management, reported as the work group's `teams` child.
  "team-tasks": ["work.teams"],
  // The Usage & budget screen: the usage group (usage, quota and spend caps reads).
  usage: ["usage"],
  // The Knowledge screen: the knowledge group (document list and detail reads). The server
  // reports it by the document read rule, so a member it reports `on` may read documents.
  knowledge: ["knowledge"],
  // The Audit log screen: the activity group (the workspace activity feed read and the trace
  // detail behind its rows; the server reports no separate entry for traces).
  audit: ["activity"],
  // The Connectors & MCP screen: the connectors group (connector list and installed inventory
  // reads). Each installed kind also needs its own permission, which its read re-checks.
  plugins: ["connectors"],
  attachments: ["chat.attachments"],
  // PROPOSAL: opening a file an agent linked in this person's own conversation
  // (`chat.file.open`). The server reports it as the chat group's `files` child.
  "agent-files": ["chat.files"],
  // Reading back a file the person attached, by the sealed reference history gives it
  // (`chat.file.open` / `chat.file.image`): the chat group's `own_attachments` child.
  "own-attachments": ["chat.own_attachments"],
  "tls-server-trust": ["tls_server_trust"],
  "apps-isolated": ["packages.entry"],
  "apps-community": ["packages.catalog"],
  // The calendar, stock and orders apps are first-party screens over the connected-source reads,
  // not installed packages. The server reports them as the `sources` group's `google` child,
  // which every member of the workspace holds (the connectors group needs integrations.manage).
  "apps-business": ["sources.google"],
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
  // Stopping the person's own running task: the work group's `task_stop` child. It also needs the
  // `workspace_controls` scope and a workspace owner or admin, both part of the reported state.
  "task-stop": ["work.task_stop"],
  "task-pause": ["work.task_pause"],
  "task-templates": ["work.task_templates"],
  "work-metrics": ["usage.work_metrics"],
  // Adding a document: the server reports this child to a member who may not browse the knowledge
  // base either, so it does not need its group on (`WITHOUT_GROUP`).
  "knowledge-write": ["knowledge.document_create"],
  "knowledge-drive": ["connectors.google_drive"],
  // Creating agents and changing their tool rules: the server's one `agents` entry, `on` only for an
  // owner or admin whose sign-in has the scope.
  "agent-admin": ["agents"],
  "audit-export": ["activity.export"],
  "approval-policy": ["policy.agent_approvals"],
  search: ["search"],
  "crash-reports": ["diagnostics.crash_reports"],
  "member-roles": ["members.roles"],
  // Changing caps: the usage group's `caps_write` child, beside the group. The server reports no
  // child for the read, which the group covers.
  "spend-caps": ["usage.caps_write"],
  // The status read of a conversation's run in flight, which a reopened conversation re-attaches to.
  "run-status": ["chat.run_status"],
  // The workspace's Computer Use switch. The server reports it at the top level of the read,
  // beside `features`, as `computer_use: {state}`; `parseCapabilityRead` files it under this name.
  "computer-use": ["computer_use"],
  // The workspace's Computer Use policy, for its owner or an admin: reported beside `features`, as
  // `computer_policy: {state}`, and filed under this name. The server reports it only where Computer
  // Use is on for the workspace.
  "computer-policy": ["computer_policy"],
  // Desktop (Computer Use) grants on the Devices screen, behind the same top-level switch.
  "desktop-grants": ["computer_use"],
  // The Devices screen: the devices group (the person's own devices and the grants on them, each
  // listed and revoked). The server reports one entry for all four routes, with no children.
  devices: ["devices"],
  "device-grants": ["devices"],
  // The Workbench screen: the DevBox reads (the boxes this person may read and their recent
  // tasks). The server leaves the entry out while DevBoxes are off.
  workbench: ["devbox"],
  // Waking, sleeping and stopping a DevBox: the server's own entry, beside the reads it needs.
  "devbox-control": ["devbox", "devbox_control"],
  // Answering setup cards in a conversation: the server's one `actions` entry for both routes.
  "setup-actions": ["actions"],
};

const isRec = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

const stateOf = (entry: Record<string, unknown>): ServerCapabilityState =>
  typeof entry.state === "string" && STATES.has(entry.state) ? (entry.state as ServerCapabilityState) : "unsupported";

/**
 * A group's child entries, named `group.child`. The server's contract (the capability section of
 * `docs/dewee-client-oauth-and-bff.md` in the Dewee repository) reports them as
 * `features.<group>.children.<child>: {state}`, today `chat.run_status` and `chat.attachments`.
 * Only this helper knows the shape, so it alone changes if the contract does.
 */
function childEntries(group: string, entry: Record<string, unknown>): [string, ServerCapabilityState][] {
  if (!isRec(entry.children)) return [];
  return Object.entries(entry.children).flatMap(([child, value]) => (isRec(value) ? [[`${group}.${child}`, stateOf(value)]] : []));
}

/** The first client contract version whose rooms take `update`. */
const ROOM_UPDATE_CONTRACT = "2026-12-29";

/**
 * The entries of a capability read, or null when the answer is not one. An entry whose state
 * this client does not know counts as `unsupported` (shown as not available, never as on); an entry that is not an object is skipped, as is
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
  // The server reports Computer Use beside `features`, not inside it. It wins over any
  // `features.computer_use`, which the server does not send. Missing stays unreported (gated).
  if (isRec(raw.computer_use)) out.computer_use = stateOf(raw.computer_use);
  else delete out.computer_use;
  if (isRec(raw.computer_policy)) out.computer_policy = stateOf(raw.computer_policy);
  else delete out.computer_policy;
  // Operations a server added without an entry of their own are known by its contract version.
  delete out.room_update;
  const version = typeof raw.contract_version === "string" ? raw.contract_version : "";
  if (/^\d{4}-\d{2}-\d{2}$/.test(version) && version >= ROOM_UPDATE_CONTRACT) out.room_update = "on";
  return out;
}

/**
 * What a server without the capability route offers: chat, as before the route existed, and
 * nothing else. The server still checks every chat request itself.
 */
export const LEGACY_FEATURES: ServerFeatures = { chat: "on" };

/**
 * Relay codes that say the server itself answered about this workspace, so its route exists.
 * `not_found` is the server's JSON answer to a member it no longer finds (and to a switched-off
 * client API); an older server without the route answers with a page instead.
 */
const ROUTE_ANSWERED: ReadonlySet<string> = new Set([
  "not_found",
  "client_unavailable",
  "scope_required",
  "forbidden",
  "membership_suspended",
  "no_workspace",
]);

/**
 * True when the capability read failed only because the server has no such route: a 404 page
 * (no JSON error, so no relay code), or a success answer that is a page (a body whose content
 * type is not JSON). Hosts mark the latter with the relay code `not_json`. A JSON error, an
 * empty body and a JSON body cut off are answers of a server that has the route, or failures.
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

/** Children the server reports whatever their group's own state says. */
const WITHOUT_GROUP: ReadonlySet<string> = new Set(["knowledge.document_create"]);

/** The entries `id` needs: each listed entry, and the group of each child entry. */
function required(id: FeatureId): readonly string[] {
  const entries = SERVER_ENTRIES[id];
  if (!entries) return [];
  const all = new Set<string>();
  for (const entry of entries) {
    const dot = entry.indexOf(".");
    if (dot > 0 && !WITHOUT_GROUP.has(entry)) all.add(entry.slice(0, dot));
    all.add(entry);
  }
  return [...all];
}

/** One id against one read: `live` only when every entry it needs is `on`. */
export function resolveFeature(id: FeatureId, features: ServerFeatures): { availability: "live" | "gated"; reason?: GateReason } {
  const needs = required(id);
  if (!needs.length) return { availability: "gated", reason: "unsupported" };
  // A child the server leaves out under a group that is not on takes the group's own state: a
  // group turned off or lacking a scope reports no children, and that is not "unsupported".
  const stateOfEntry = (name: string): ServerCapabilityState => {
    const own = features[name];
    if (own !== undefined) return own;
    const dot = name.indexOf(".");
    const group = dot > 0 ? features[name.slice(0, dot)] : undefined;
    return group !== undefined && group !== "on" ? group : "unsupported";
  };
  const states = needs.map(stateOfEntry);
  const worst = ORDER.find((state) => states.includes(state));
  return worst ? { availability: "gated", reason: REASON[worst] } : { availability: "live" };
}

/**
 * True when this server is known to take the `workspace_controls` scope, so a new sign-in may ask
 * for it. The server publishes no such signal before sign-in, and one that does not know a scope
 * refuses the whole sign-in, so the only proof is its own task stop entry: a server without the
 * scope reports it `unsupported`. The group must be `on` too, since a server lists a group's
 * children only then. A `computer_policy` entry is proof too: that route is served under the scope.
 * A member the server would refuse anyway (`forbidden`) is not asked for it.
 */
export function takesWorkspaceControls(features: ServerFeatures): boolean {
  const stop = features["work.task_stop"];
  const policy = features.computer_policy;
  return (features.work === "on" && (stop === "on" || stop === "scope_required")) || policy === "on" || policy === "scope_required";
}

/** The relay's own error code, as the web BFF (`relayCode`) or the desktop host (`relay_code`) carries it. */
export function relayCodeOf(error: unknown): string | undefined {
  if (!(error instanceof RpcError) || !isRec(error.details)) return undefined;
  const code = error.details.relayCode ?? error.details.relay_code;
  return typeof code === "string" ? code : undefined;
}

/**
 * Codes that say the server's flags, the sign-in's scopes or the member's permissions changed.
 * `not_found` is also what every route answers a member removed from the workspace.
 */
const RECHECK_CODES: ReadonlySet<string> = new Set([
  "not_found",
  "client_unavailable",
  "scope_required",
  "forbidden",
  "membership_suspended",
  "workspace_inactive",
]);

/** True when a route's refusal means the capability map may be out of date. */
export function shouldRecheck(error: unknown): boolean {
  if (!(error instanceof RpcError)) return false;
  const code = relayCodeOf(error);
  if (code && RECHECK_CODES.has(code)) return true;
  return error.code === "PERMISSION_DENIED";
}

/** Why the capability read itself failed, as every id's reason. */
export function readFailure(error: unknown): GateReason {
  const code = relayCodeOf(error);
  if (code === "client_unavailable") return "off";
  if (code === "scope_required") return "scope-required";
  if (code === "forbidden" || code === "membership_suspended") return "forbidden";
  if (code === "workspace_inactive") return "workspace-inactive";
  if (code === "no_workspace") return "no-workspace";
  // The server no longer finds this member in the workspace.
  if (code === "not_found") return "no-access";
  if (!(error instanceof RpcError)) return "unreachable";
  if (error.code === "NOT_FOUND") return "unsupported";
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
  /** Whether a new sign-in to this server may ask for `workspace_controls` (`takesWorkspaceControls`). */
  workspaceControls(): boolean;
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

/**
 * The shortest time between two re-reads that refusals ask for. The first refusal reads again at
 * once; refusals within the gap after it are coalesced into one read at its end, so refusals
 * cause at most six reads a minute however often a route refuses.
 */
export const RECHECK_GAP_MS = 10_000;

/** The capability map of one host, read from `source`. Call `sync` once the host can answer `scope`. */
export function createServerCapabilities(
  source: CapabilitySource,
  { timeoutMs = CAPABILITY_READ_MS, recheckGapMs = RECHECK_GAP_MS }: { timeoutMs?: number; recheckGapMs?: number } = {},
): ServerCapabilities {
  const listeners = new Set<() => void>();
  let scope: string | null = null;
  let view: View = { kind: "signed-out" };
  let rev = 0;
  let inFlight: AbortController | null = null;
  let disposed = false;
  let lastRecheckAt = Number.NEGATIVE_INFINITY;
  let queued: ReturnType<typeof setTimeout> | null = null;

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
    if (queued) clearTimeout(queued);
    queued = null;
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
    workspaceControls: () => view.kind === "ready" && takesWorkspaceControls(view.features),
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
      // A new scope starts its own re-read gap: its first refusal reads again at once.
      lastRecheckAt = Number.NEGATIVE_INFINITY;
      scope = next;
      if (next === null) {
        set({ kind: "signed-out" });
        return;
      }
      set({ kind: "pending" });
      read();
    },
    recheck(error) {
      if (!shouldRecheck(error) || disposed || scope === null || queued) return;
      const recheckNow = () => {
        lastRecheckAt = Date.now();
        reread(false);
      };
      const wait = lastRecheckAt + recheckGapMs - Date.now();
      if (wait <= 0) {
        recheckNow();
        return;
      }
      // Coalesced: one read at the end of the gap answers every refusal until then.
      queued = setTimeout(() => {
        queued = null;
        recheckNow();
      }, wait);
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
