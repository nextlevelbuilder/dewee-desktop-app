import {
  type ClientMethod,
  isAbortError,
  NoAnswerError,
  PROTOCOL_VERSION,
  type RequestOptions,
  RpcError,
  type Transport,
} from "@dewee/core";
import { create } from "zustand";

/**
 * App-level system state shared by every screen: bootstrap, server protocol support,
 * rate limiting and degraded areas. It is driven by transport signals (wrapped in
 * `withAppStatus`), never by screens; screens read it through `useAppStatus`.
 *
 * The error codes below are proposals for the Gateway contract.
 */
/**
 * PROPOSAL: the Gateway's code for a rate-limited request, with an optional
 * `retryAfterMs` and `retryable`. Not a verified contract; no live server has been
 * checked against it yet.
 */
export const RATE_LIMITED = "RATE_LIMITED";
/**
 * PROPOSAL: the Gateway's code for a client protocol version it no longer serves.
 * Not a verified contract; no live server has been checked against it yet.
 */
export const UNSUPPORTED_VERSION = "UNSUPPORTED_VERSION";

export type StatusArea =
  | "chat"
  | "agents"
  | "sessions"
  | "tasks"
  | "approvals"
  | "usage"
  | "devices"
  | "devboxes"
  | "knowledge"
  | "audit"
  | "connectors"
  | "workspace"
  | "other";

export interface AppStatus {
  boot: "pending" | "ready" | "timeout";
  unsupported: { client: string; server: string | null } | null;
  rateLimit: { until: number; autoRetry: boolean } | null;
  /** Areas whose last request failed transiently, with the last successful update (ms epoch) if any. */
  degraded: Partial<Record<StatusArea, { lastUpdate: number | null }>>;
  lastSuccess: Partial<Record<StatusArea, number>>;
}

export type AppStatusEvent =
  | { type: "boot-pending" }
  | { type: "boot-ready" }
  | { type: "boot-timeout" }
  | { type: "server-version"; server: string | null; supported: boolean }
  | { type: "rate-limited"; now: number; retryAfterMs: number; autoRetry: boolean }
  | { type: "tick"; now: number }
  | { type: "request-ok"; area: StatusArea; now: number }
  | { type: "request-failed"; area: StatusArea; transient: boolean }
  /** The workspace or principal changed: drop everything learned about the previous one. */
  | { type: "scope-reset" };

/** A stuck lazy load, bootstrap or workspace switch turns into an error with a way out instead of spinning forever. */
export const LOAD_TIMEOUT_MS = 15_000;

export const INITIAL_APP_STATUS: AppStatus = { boot: "ready", unsupported: null, rateLimit: null, degraded: {}, lastSuccess: {} };

/** Bounds for a server-provided retry delay; a missing hint waits the default. */
export const DEFAULT_RETRY_AFTER_MS = 10_000;
const MIN_RETRY_AFTER_MS = 1_000;
const MAX_RETRY_AFTER_MS = 10 * 60_000;

export function clampRetryAfter(ms: number | undefined): number {
  if (ms === undefined || !Number.isFinite(ms)) return DEFAULT_RETRY_AFTER_MS;
  return Math.min(MAX_RETRY_AFTER_MS, Math.max(MIN_RETRY_AFTER_MS, Math.round(ms)));
}

export function reduceAppStatus(state: AppStatus, event: AppStatusEvent): AppStatus {
  switch (event.type) {
    case "boot-pending":
      return { ...state, boot: "pending" };
    case "boot-ready":
      return { ...state, boot: "ready" };
    case "boot-timeout":
      return state.boot === "pending" ? { ...state, boot: "timeout" } : state;
    case "server-version":
      return {
        ...state,
        unsupported: event.supported ? null : { client: String(PROTOCOL_VERSION), server: event.server },
      };
    case "rate-limited": {
      const until = event.now + clampRetryAfter(event.retryAfterMs);
      // Keep the later deadline when several requests are limited at once.
      if (state.rateLimit && state.rateLimit.until >= until) {
        return state.rateLimit.autoRetry === event.autoRetry ? state : { ...state, rateLimit: { ...state.rateLimit, autoRetry: false } };
      }
      return { ...state, rateLimit: { until, autoRetry: event.autoRetry } };
    }
    case "tick":
      return state.rateLimit && event.now >= state.rateLimit.until ? { ...state, rateLimit: null } : state;
    case "request-ok": {
      const { [event.area]: _recovered, ...degraded } = state.degraded;
      return { ...state, degraded, lastSuccess: { ...state.lastSuccess, [event.area]: event.now } };
    }
    case "request-failed":
      if (!event.transient) return state;
      return { ...state, degraded: { ...state.degraded, [event.area]: { lastUpdate: state.lastSuccess[event.area] ?? null } } };
    case "scope-reset":
      // Boot and protocol support belong to the server connection, not the workspace.
      return { ...state, rateLimit: null, degraded: {}, lastSuccess: {} };
  }
}

/** Whole seconds left before a rate limit lifts (0 when none). */
export function rateLimitRemainingSeconds(state: Pick<AppStatus, "rateLimit">, now: number): number {
  return state.rateLimit ? Math.max(0, Math.ceil((state.rateLimit.until - now) / 1000)) : 0;
}

export function isSupportedProtocol(server: number): boolean {
  return server === PROTOCOL_VERSION;
}

/**
 * Methods with no side effect. Only these, or requests the server explicitly marks
 * `retryable`, are ever retried automatically; a side effect with an unknown outcome
 * is never replayed (it must be reconciled first).
 */
const READ_METHODS = new Set<ClientMethod>([
  "agents.list",
  "agent.identity.get",
  "sessions.list",
  "sessions.preview",
  "chat.history",
  "collab.directory",
  "collab.get",
  "collab.messages",
  "collab.list",
  "collab.sync",
  "chat.session.status",
  "setup.actions.list",
  "tenants.mine",
  "exec.approval.list",
  "exec.approval.decided",
  "teams.list",
  "teams.get",
  "teams.tasks.list",
  "teams.tasks.get",
  "native_task.list",
  "native_task.get",
  "skills.list",
  "usage.summary",
  "quota.usage",
  "browser.device.list",
  "devices.grants.list",
  "devboxes.list",
  "devboxes.tasks",
  "run.timeline.get",
  "knowledge.documents.list",
  "knowledge.documents.get",
  "knowledge.documents.search",
  "search.query",
  "activity.list",
  "connectors.list",
  "installed.list",
]);

export function isReadMethod(method: ClientMethod): boolean {
  return READ_METHODS.has(method);
}

/**
 * Methods never sent again automatically, whatever the failure says (the desktop host marks
 * every rate limit retryable): the Knowledge search and the workspace search are POSTs the
 * server does not mark idempotent, and each one spends a search budget; a connector reconnect is
 * a side effect the person confirmed once; a setup card's answer is sent again only after the card
 * was read again, a DevBox is woken, put to sleep or stopped once for each press, and an agent is
 * created or changed once for each confirmed press. A person's Try again sends any of them again.
 */
const NEVER_AUTO_RETRIED = new Set<ClientMethod>([
  "knowledge.documents.search",
  "search.query",
  "connectors.reconnect",
  "setup.actions.respond",
  "devboxes.wake",
  "devboxes.sleep",
  "devboxes.stop",
  "agents.create",
  "agents.tools.write",
  "knowledge.documents.create",
  "usage.caps.create",
  "usage.caps.update",
  "usage.caps.delete",
]);

/** Whether a failed `method` may be sent again without a person asking. */
export function isAutoRetried(method: ClientMethod): boolean {
  return !(method.startsWith("collab.") && !isReadMethod(method)) && !NEVER_AUTO_RETRIED.has(method);
}

const AREA_BY_PREFIX: [string, StatusArea][] = [
  ["chat.", "chat"],
  ["collab.", "chat"],
  ["setup.", "chat"],
  ["agents.", "agents"],
  ["agent.", "agents"],
  ["skills.", "agents"],
  ["sessions.", "sessions"],
  ["teams.", "tasks"],
  ["native_task.", "tasks"],
  ["run.", "tasks"],
  ["exec.approval.", "approvals"],
  ["usage.", "usage"],
  ["quota.", "usage"],
  ["browser.device.", "devices"],
  ["devices.", "devices"],
  ["devboxes.", "devboxes"],
  ["knowledge.", "knowledge"],
  ["activity.", "audit"],
  ["connectors.", "connectors"],
  ["installed.", "connectors"],
  ["tenants.", "workspace"],
];

export function areaForMethod(method: ClientMethod): StatusArea {
  return AREA_BY_PREFIX.find(([prefix]) => method.startsWith(prefix))?.[1] ?? "other";
}

interface ErrorInfo {
  code: string;
  retryable: boolean;
  retryAfterMs?: number;
}

function errorInfo(err: unknown): ErrorInfo | null {
  if (!err || typeof err !== "object" || !("code" in err) || typeof err.code !== "string") return null;
  const e = err as { code: string; retryable?: unknown; retryAfterMs?: unknown };
  return {
    code: e.code,
    retryable: e.retryable === true,
    retryAfterMs: typeof e.retryAfterMs === "number" ? e.retryAfterMs : undefined,
  };
}

interface AppStatusStore extends AppStatus {
  dispatch(event: AppStatusEvent): void;
}

export const useAppStatus = create<AppStatusStore>((set) => ({
  ...INITIAL_APP_STATUS,
  dispatch: (event) => set((s) => reduceAppStatus(s, event)),
}));

/** Report the server's protocol version once the transport knows it (connect handshake). */
export function reportServerProtocol(server: number | null): void {
  useAppStatus.getState().dispatch({
    type: "server-version",
    server: server === null ? null : String(server),
    supported: server !== null && isSupportedProtocol(server),
  });
}

const MAX_AUTO_RETRIES = 2;

/** Bumped on every workspace switch and sign-out; outcomes of older requests are not reported. */
let statusScope = 0;

/**
 * Forget the rate limit and degraded areas of the previous workspace or principal. Requests
 * still in flight from before keep running for their callers but no longer report status
 * or retry.
 */
export function resetScopedStatus(): void {
  statusScope++;
  useAppStatus.getState().dispatch({ type: "scope-reset" });
}

/**
 * Client-local code for a request with side effects refused while the active workspace is
 * unknown. Never sent by a server. The request never left the client, so it is flagged
 * retryable: sending it again once the workspace is confirmed is safe. It carries no
 * message; screens explain it in the user's language, and the shell's banner says why.
 */
export const WORKSPACE_UNCONFIRMED = "WORKSPACE_UNCONFIRMED";

/**
 * Stopping work and denying an approval are always allowed, so neither waits on a
 * workspace check: each only takes authority away, and names the run, task or approval
 * it acts on rather than "the current workspace".
 */
const HOLD_EXEMPT = new Set<ClientMethod>(["chat.abort", "native_task.stop", "exec.approval.deny"]);

let sideEffectHold = false;

/**
 * Hold requests with side effects while the active workspace is unknown (set by the session
 * store from its unconfirmed-workspace marker). Reads still go out: they change nothing,
 * and the session layer needs them to find out which workspace is active.
 */
export function setSideEffectHold(on: boolean): void {
  sideEffectHold = on;
}

export function isSideEffectHeld(method: ClientMethod): boolean {
  return sideEffectHold && !isReadMethod(method) && !HOLD_EXEMPT.has(method);
}

/**
 * PROPOSAL: how long one attempt of a read waits for an answer before the client stops
 * waiting, cancels it and reports that no answer came (`NoAnswerError`). The same
 * threshold as a stuck load (`LOAD_TIMEOUT_MS`); not measured against a live server. A
 * first load that is retried automatically can wait twice this long.
 */
export const READ_TIMEOUT_MS = LOAD_TIMEOUT_MS;

export interface StatusOptions {
  dispatch?: (event: AppStatusEvent) => void;
  getStatus?: () => Pick<AppStatus, "unsupported">;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  /** How long one read attempt waits for an answer; `READ_TIMEOUT_MS` by default. */
  readTimeoutMs?: number;
}

const cancelled = () => new DOMException("The request was cancelled.", "AbortError");

/**
 * Runs `work` until it settles, `signal` aborts (an `AbortError`) or `deadlineMs` passes
 * (`onDeadline()`). Either way out aborts the signal `work` was given, so the transport
 * cancels the request instead of leaving it outstanding.
 */
function untilSettled<T>(
  work: (signal: AbortSignal) => Promise<T>,
  signal: AbortSignal | undefined,
  deadlineMs: number | undefined,
  onDeadline: () => Error,
): Promise<T> {
  const inner = new AbortController();
  return new Promise<T>((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const settle = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    };
    const stop = (error: Error) => {
      settle();
      inner.abort();
      reject(error);
    };
    const onAbort = () => stop(cancelled());
    if (signal?.aborted) return stop(cancelled());
    signal?.addEventListener("abort", onAbort, { once: true });
    if (deadlineMs !== undefined) timer = setTimeout(() => stop(onDeadline()), deadlineMs);
    work(inner.signal).then(
      (value) => {
        settle();
        resolve(value);
      },
      (error: unknown) => {
        settle();
        reject(error);
      },
    );
  });
}

/**
 * Wrap a transport so its outcomes drive the app-level states. Requests are refused
 * locally once the server is known to be incompatible, and requests with side effects
 * while the active workspace is unknown (`setSideEffectHold`); rate-limited reads (and
 * requests the server marks retryable) wait and retry; everything else surfaces the
 * error to the caller unchanged.
 *
 * Each attempt of a read waits at most `readTimeoutMs`: then it is cancelled and fails
 * with a `NoAnswerError`, so a read that never answers does not hold a busy Try again or
 * pile up behind the next one. A caller's `signal` cancels a read at any point, including
 * a rate-limit wait, and is never reported as a failure. A side effect gets no deadline:
 * once sent it cannot be withdrawn, and its caller reconciles an unknown outcome. A
 * `background` read is tried once and reports nothing but an incompatible server: its caller
 * decides when to ask again.
 */
export function withAppStatus(inner: Transport, options: StatusOptions = {}): Transport {
  const dispatch = options.dispatch ?? useAppStatus.getState().dispatch;
  const getStatus = options.getStatus ?? useAppStatus.getState;
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const readTimeoutMs = options.readTimeoutMs ?? READ_TIMEOUT_MS;
  const noAnswerInTime = () => new NoAnswerError({ code: "UNAVAILABLE", message: "Dewee didn't answer in time." });
  return {
    kind: inner.kind,
    subscribe: (event, listener) => inner.subscribe(event, listener),
    onState: (listener) => inner.onState(listener),
    state: () => inner.state(),
    dispose: () => inner.dispose(),
    async request<T>(method: ClientMethod, params?: unknown, options: RequestOptions = {}): Promise<T> {
      if (getStatus().unsupported) {
        throw new RpcError({ code: UNSUPPORTED_VERSION, message: "This server needs a different client version" });
      }
      // Refused before it leaves the client, so it cannot act on an unknown workspace.
      if (isSideEffectHeld(method)) {
        throw new RpcError({ code: WORKSPACE_UNCONFIRMED, message: "", retryable: true });
      }
      const area = areaForMethod(method);
      const scope = statusScope;
      const current = () => scope === statusScope;
      const read = isReadMethod(method);
      const { signal, background } = options;
      for (let attempt = 0; ; attempt++) {
        try {
          const result = read
            ? await untilSettled((s) => inner.request<T>(method, params, { ...options, signal: s }), signal, readTimeoutMs, noAnswerInTime)
            : await inner.request<T>(method, params, options);
          if (current() && !background) dispatch({ type: "request-ok", area, now: now() });
          return result;
        } catch (err) {
          const info = errorInfo(err);
          // The caller stopped wanting the answer: nothing failed.
          if (signal?.aborted || isAbortError(err)) throw err;
          if (info?.code === UNSUPPORTED_VERSION) {
            dispatch({ type: "server-version", server: null, supported: false });
          } else if (background) {
            // The caller's own backoff decides: no retry, and no banner the person did not ask for.
          } else if (!current()) {
            // Started for a previous workspace or principal: nothing to report or retry.
          } else if (info?.code === RATE_LIMITED) {
            // The banner promises a retry only when one will actually follow.
            const willRetry = (isReadMethod(method) || info.retryable) && isAutoRetried(method) && attempt < MAX_AUTO_RETRIES;
            const wait = clampRetryAfter(info.retryAfterMs);
            dispatch({ type: "rate-limited", now: now(), retryAfterMs: wait, autoRetry: willRetry });
            if (willRetry) {
              await untilSettled(() => sleep(wait), signal, undefined, cancelled);
              if (current()) continue;
            }
          } else {
            dispatch({ type: "request-failed", area, transient: info?.retryable ?? false });
          }
          throw err;
        }
      }
    },
  };
}
