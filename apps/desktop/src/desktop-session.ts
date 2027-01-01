import {
  type CertificateRefusal,
  type SecureStoreKind,
  type ServerInfo,
  type SessionWorkspace,
  type SignedInAccount,
  type SignedOutNotice,
  type SignInAdapter,
  type SignInError,
  SignInFailure,
  type SignInHint,
  type SignInSession,
  type WorkspaceListSource,
  type WorkspaceSource,
  WorkspaceSwitchRefused,
} from "@dewee/app-core";
import {
  type AgentCreateBody,
  type AgentToolsBody,
  appViewOrigin,
  type CapWrite,
  ClientError,
  type ClientMethod,
  type ComputerPolicyChange,
  type ConnectionState,
  createServerCapabilities,
  type DevboxAction,
  defineMessages,
  Emitter,
  type ErrorShape,
  type KnowledgeAddBody,
  type Locale,
  NoAnswerError,
  type RequestOptions,
  type RoomOperation,
  RpcError,
  readWorkspaceListing,
  recheckOnRefusal,
  relayCodeOf,
  type ServerCapabilities,
  type SetupResponse,
  sameWorkspaceListing,
  type Transport,
  translate,
  type WorkspaceListing,
} from "@dewee/core";
import { createCertificateRefusal } from "./certificate-refusal";
import { createDesktopChat, type DesktopChat } from "./desktop-chat";
import type { HostSourcesRequest, SourcesOp } from "./desktop-sources";

/** The connected-source operations that only read. */
const SOURCES_READS: ReadonlySet<SourcesOp> = new Set<SourcesOp>(["bindings", "events", "rows", "google_status", "sheets_pick_status"]);

/** The host's relay code for a call that got no answer at all from the server. */
const NO_ANSWER = "no_answer";
/** The host's relay code for a call whose answer came but could not be read. */
const UNEXPECTED_ANSWER = "unexpected_answer";
/** The host's relay code for a side effect it refused itself before sending anything. */
const NOT_SENT = "not_sent";

/**
 * What this module needs from the native host. `main.tsx` passes the Tauri functions;
 * tests pass a fake host. Every command is typed on the Rust side and none returns a token.
 */
export interface HostBridge {
  invoke<T>(command: string, args?: Record<string, unknown>): Promise<T>;
  /** Follow a host event; resolves with the function that stops following it. */
  listen<T>(event: string, handler: (payload: T) => void): Promise<() => void>;
  /** A channel the host sends values on while a command runs. */
  channel<T>(onMessage: (value: T) => void): unknown;
  /**
   * Runs `command` with `body` as its raw bytes and `meta` as its form-encoded metadata;
   * values the host sends while it runs go to `onProgress`.
   */
  invokeBytes<T>(command: string, body: Uint8Array, meta: Record<string, string>, onProgress: (value: unknown) => void): Promise<T>;
}

/** The event the host sends on every session change, including expiry and revocation. */
export const SESSION_EVENT = "dewee://session";

/**
 * The host's last message on a chat turn's channel. Channel messages keep their order, but
 * the command's answer may arrive before them, so a turn settles only once this marker came.
 */
export const STREAM_END = "dewee-host.stream-end";

/** How long a turn whose command already settled waits for the end marker. */
export const STREAM_END_GRACE_MS = 1000;

/**
 * How long the app counts an open command as running. The host's requests for one (the list, once
 * more after a refused token, and a token before each) end within 30 s each, so a command without an
 * answer by now lost it, and only the host's session can tell what became of it.
 */
export const OPEN_COMMAND_LIMIT_MS = 150_000;
/** How long the host may take to say which workspace is active before it is asked again. */
export const CONFIRM_LIMIT_MS = 10_000;

/**
 * The origin mini-app views are served from (the host's `dewee-app` scheme), or null on
 * platforms where the host serves none. Panels open only with an origin; without one
 * they show their "off" notice. Anything the shared origin rules refuse, the app's own
 * origin, or a host that cannot answer counts as none, so a fault keeps panels off
 * rather than opening them.
 */
export async function loadAppViewOrigin(bridge: HostBridge, appOrigin: string): Promise<string | null> {
  try {
    const value = await bridge.invoke<unknown>("app_view_origin");
    return typeof value === "string" ? appViewOrigin(value, appOrigin) : null;
  } catch {
    return null;
  }
}

interface Snapshot {
  generation: number;
  session: SignInSession;
  secureStore?: unknown;
  secureStoreEntry?: unknown;
}

/** One event of a chat turn, forwarded unchanged from the server. */
export interface StreamFrame {
  event: string;
  data: unknown;
}

/** How a read is asked for: its `signal` stops the wait and cancels the host's request. */
export type ReadOptions = Pick<RequestOptions, "signal">;

/** How an upload is asked for: its `signal` stops it, and `onProgress` follows its bytes. */
export type UploadOptions = Pick<RequestOptions, "signal" | "onProgress">;

/**
 * The client API relay, run by the native host with the session's credentials. Answers
 * are the server's JSON; failures reject with `RpcError` in the client's error codes.
 * Reads take a signal; side effects (a stop, a chat turn) take none, because one that
 * was sent cannot be withdrawn.
 */
export interface ClientRelay {
  workspaces(options?: ReadOptions): Promise<unknown>;
  agents(workspaceId: string, options?: ReadOptions): Promise<unknown>;
  /** The workspace's capability read: advisory, every route re-checks on its own. */
  capabilities(workspaceId: string, options?: ReadOptions): Promise<unknown>;
  sessions(request: { workspaceId: string; agentKey?: string; limit?: number; offset?: number }, options?: ReadOptions): Promise<unknown>;
  history(request: { workspaceId: string; sessionKey: string; cursor?: string; limit?: number }, options?: ReadOptions): Promise<unknown>;
  /** Whether a run is in flight in one conversation: the server's `{running, run_id}`. */
  runStatus(request: { workspaceId: string; sessionKey: string }, options?: ReadOptions): Promise<unknown>;
  live(request: { workspaceId: string; operation: string; body: Record<string, unknown> }): Promise<unknown>;
  abort(request: { workspaceId: string; sessionKey: string; runId?: string; agentKey?: string }): Promise<unknown>;
  /**
   * The usage group's reads: the workspace's usage for a period (`from`/`to` UTC dates or
   * RFC 3339 times, `groupBy` agent, provider, model or channel, `agentId` one agent), today's
   * quota, and the spend caps (owner or admin only). The server's JSON, unchanged.
   */
  usage(
    request: { workspaceId: string; from?: string; to?: string; groupBy?: string; agentId?: string },
    options?: ReadOptions,
  ): Promise<unknown>;
  usageQuota(workspaceId: string, options?: ReadOptions): Promise<unknown>;
  usageCaps(workspaceId: string, options?: ReadOptions): Promise<unknown>;
  /** The workspace's Computer Use policy, for its owner or an admin. */
  computerPolicy(workspaceId: string, options?: ReadOptions): Promise<unknown>;
  /**
   * The knowledge group's reads: one page of the Knowledge Base documents (`filter` shared,
   * team or personal, `limit` 1 to 100, the server's opaque `cursor`), one document with its
   * masked text (`documentId` a UUID), and the knowledge graph's entities (`query` at most 200
   * characters, `limit` 1 to 500). The server's JSON, unchanged.
   */
  knowledgeDocuments(
    request: { workspaceId: string; filter?: string; limit?: number; cursor?: string },
    options?: ReadOptions,
  ): Promise<unknown>;
  knowledgeDocument(request: { workspaceId: string; documentId: string }, options?: ReadOptions): Promise<unknown>;
  knowledgeEntities(request: { workspaceId: string; query?: string; limit?: number }, options?: ReadOptions): Promise<unknown>;
  /**
   * The Knowledge Base search, a read the server takes as a POST: `query` not empty once trimmed
   * and at most 500 characters after trimming, `limit` 1 to 50 when sent (the host checks both
   * again). Sent once; the server's JSON, unchanged.
   */
  knowledgeSearch(request: { workspaceId: string; query: string; limit?: number }, options?: ReadOptions): Promise<unknown>;
  /**
   * The workspace search, a read the server takes as a POST: `q` 2 to 200 characters once trimmed,
   * `scopes` known sections each once, `limit` 1 to 50 and `cursor` with exactly one scope, when
   * sent (the host checks them again). Sent once; the server's JSON, unchanged.
   */
  workspaceSearch(
    request: { workspaceId: string; q: string; scopes?: string[]; limit?: number; cursor?: string },
    options?: ReadOptions,
  ): Promise<unknown>;
  /**
   * The activity group's read: one page of the workspace activity feed (`from`/`to` a date or
   * RFC 3339 time, `outcome` succeeded, failed, denied or unknown, `actor`, `action`, the
   * server's opaque `cursor`, `limit` 1 to 100). The server's JSON, unchanged.
   */
  activity(
    request: {
      workspaceId: string;
      from?: string;
      to?: string;
      outcome?: string;
      actor?: string;
      action?: string;
      cursor?: string;
      limit?: number;
    },
    options?: ReadOptions,
  ): Promise<unknown>;
  /**
   * The connectors group's reads: the workspace's MCP servers and channels, one of them
   * (`connectorId` `mcp_<uuid>` or `channel_<uuid>`), and the installed skills or packages
   * (`kind`). The server's JSON, unchanged.
   */
  connectors(workspaceId: string, options?: ReadOptions): Promise<unknown>;
  connector(request: { workspaceId: string; connectorId: string }, options?: ReadOptions): Promise<unknown>;
  /**
   * Reconnect one connector: a side effect, so it takes no signal and is never sent again here
   * (`idempotencyKey` a UUID, the person's one action's). The host sends `{}` under that key and
   * answers `{handoff_url, expires_at}` only when the link is https on the signed-in server;
   * otherwise it fails with relay code `handoff_refused`.
   */
  connectorReconnect(request: { workspaceId: string; connectorId: string; idempotencyKey: string }): Promise<unknown>;
  /**
   * Opens a file an agent linked in the person's own conversation. The host downloads it with
   * the stored bearer, saves it in the app's cache and opens a passive type with the system's
   * viewer, or shows anything else in its folder. Answers `{filename, outcome}` only: the bytes
   * and the bearer never reach the page.
   */
  fileOpen(request: { workspaceId: string; sessionKey: string; path: string }): Promise<unknown>;
  /**
   * The bytes of an image an agent delivered, to show in the conversation. The host reads at most
   * 10 MiB, checks they are the raster type the server served, and saves nothing.
   */
  fileImage(request: { workspaceId: string; sessionKey: string; path: string }, options?: ReadOptions): Promise<unknown>;
  installed(request: { workspaceId: string; kind: string }, options?: ReadOptions): Promise<unknown>;
  /**
   * The work group, each id checked by the host as one path segment: approvals read as `scope`
   * says (`workspace` for a decider, otherwise `mine`), the pending ones unless `status` names
   * another (a decided status is read as `mine` only, at most 20); one approval;
   * a decision (a side effect under the person's one key, `decision` `approve` or `deny`); this
   * person's own tasks; teams and team tasks (team management only); and one run's steps. The
   * server's JSON is returned unchanged.
   */
  approvals(request: { workspaceId: string; scope: string; status?: string }, options?: ReadOptions): Promise<unknown>;
  approvalDecide(request: {
    workspaceId: string;
    approvalId: string;
    decision: "approve" | "deny";
    /** The reviewed command's hash; absent only for a workflow approval served without one. */
    commandHash?: string;
    /** `workflow_node` or `workflow_publish`, sent only in place of a hash the server never served. */
    approvalType?: string;
    reason?: string;
    idempotencyKey: string;
  }): Promise<unknown>;
  workTasks(workspaceId: string, options?: ReadOptions): Promise<unknown>;
  workTask(request: { workspaceId: string; taskId: string }, options?: ReadOptions): Promise<unknown>;
  teams(workspaceId: string, options?: ReadOptions): Promise<unknown>;
  teamTasks(request: { workspaceId: string; teamId: string }, options?: ReadOptions): Promise<unknown>;
  teamTask(request: { workspaceId: string; teamId: string; taskId: string }, options?: ReadOptions): Promise<unknown>;
  /**
   * Two side effects, each under the key of the person's one confirmation: stopping their own
   * task (nothing else is sent with it), and approving or rejecting a team task in review, with an
   * optional `text` (the comment of an approval, the reason of a rejection). A review the server
   * no longer takes (409 `action_closed`) carries the task as it stands in its details (`task`).
   */
  workTaskStop(request: { workspaceId: string; taskId: string; idempotencyKey: string }): Promise<unknown>;
  teamTaskReview(request: {
    workspaceId: string;
    teamId: string;
    taskId: string;
    decision: "approve" | "reject";
    text?: string;
    idempotencyKey: string;
  }): Promise<unknown>;
  runTimeline(request: { workspaceId: string; runId: string; limit?: number }, options?: ReadOptions): Promise<unknown>;
  /**
   * Interaction cases, the case id checked by the host as one UUID path segment: one page of
   * pending cases of one kind (`approval` or `consultation`; a takeover is answered in the
   * console), one case, and a decision (a side effect under the person's one key, `decision`
   * `approve`, `deny` or `respond`, never `ask_more`). A refusal (409 `interaction_conflict`)
   * carries the case as it stands in its details (`case`). The server's JSON is returned unchanged.
   */
  interactions(request: { workspaceId: string; kind: string }, options?: ReadOptions): Promise<unknown>;
  interaction(request: { workspaceId: string; caseId: string }, options?: ReadOptions): Promise<unknown>;
  interactionResolve(request: {
    workspaceId: string;
    caseId: string;
    decision: "approve" | "deny" | "respond";
    expectedActionHash: string;
    response?: string;
    idempotencyKey: string;
  }): Promise<unknown>;
  /**
   * The person's own devices and the active grants on them, and revoking one of either (a side
   * effect under the person's one key; ids and keys are UUIDs, checked again by the host). The
   * server's JSON is returned unchanged.
   */
  devices(workspaceId: string, options?: ReadOptions): Promise<unknown>;
  deviceRevoke(request: { workspaceId: string; deviceId: string; idempotencyKey: string }): Promise<unknown>;
  deviceGrants(workspaceId: string, options?: ReadOptions): Promise<unknown>;
  deviceGrantRevoke(request: { workspaceId: string; grantId: string; idempotencyKey: string }): Promise<unknown>;
  /**
   * The DevBoxes this person may read, and the recent tasks of one (`devboxId` a UUID, checked again
   * by the host). The server's JSON is returned unchanged; neither read wakes a box.
   */
  devboxes(workspaceId: string, options?: ReadOptions): Promise<unknown>;
  devboxTasks(workspaceId: string, devboxId: string, options?: ReadOptions): Promise<unknown>;
  /**
   * Wake, put to sleep or stop one DevBox: a side effect the host sends once and never again, not
   * even after a refused token. It can take over a minute.
   */
  devboxControl(request: {
    workspaceId: string;
    devboxId: string;
    action: DevboxAction;
    revision: string;
    interruptTasks?: true;
  }): Promise<unknown>;
  /**
   * The setup cards of one conversation, and answering one of them (a side effect). The host
   * checks both again; the server's JSON is returned unchanged.
   */
  room(request: { workspaceId: string; op: RoomOperation; params: Record<string, unknown> }): Promise<unknown>;
  setupActions(
    request: { workspaceId: string; sessionKey: string; status?: "pending" | "resolved" },
    options?: ReadOptions,
  ): Promise<unknown>;
  setupActionRespond(request: { workspaceId: string; actionId: string; response: SetupResponse }): Promise<unknown>;
  /** Adds one text document: a side effect under the person's key, sent once. */
  knowledgeCreate(request: { workspaceId: string; body: KnowledgeAddBody; idempotencyKey: string }): Promise<unknown>;
  /** Creates, changes or deletes one spend cap: a side effect, sent once. */
  usageCapWrite(request: { workspaceId: string } & CapWrite): Promise<unknown>;
  /** One change to the workspace's Computer Use policy. The host rebuilds it and sends it once. */
  computerPolicyWrite(request: { workspaceId: string; change: ComputerPolicyChange }): Promise<unknown>;
  /**
   * Creates an agent (no `agentId`) or changes one's tool rules: a side effect under the person's
   * key, sent once, or a preview. The host rebuilds the body from its known fields.
   */
  agentChange(request: {
    workspaceId: string;
    agentId?: string;
    body: AgentCreateBody | AgentToolsBody;
    idempotencyKey: string;
  }): Promise<unknown>;
  /**
   * The trace behind an activity row (`traceId` a UUID, sent as one path segment): the server's
   * redacted span summary, its JSON unchanged.
   */
  trace(request: { workspaceId: string; traceId: string }, options?: ReadOptions): Promise<unknown>;
  /**
   * Send a chat turn; resolves when the turn's stream ends, after its last frame was
   * delivered. Never resent on failure.
   */
  stream(
    request: {
      workspaceId: string;
      message: string;
      agentKey?: string;
      sessionKey?: string;
      media?: { path: string; filename: string; mime_type?: string }[];
      /** The answered setup card this turn hands over; the message is then empty. */
      setupActionId?: string;
    },
    onFrame: (frame: StreamFrame) => void,
  ): Promise<void>;
  /**
   * Upload one chat file; resolves with the server's answer (its reference to the stored
   * file). Its signal stops it, like a read's.
   */
  /** `type`: the file's type as the WebView knows it (`File.type`); the host guesses one from the name when it is empty. */
  upload(request: { workspaceId: string; fileName: string; type?: string; bytes: Uint8Array }, options?: UploadOptions): Promise<unknown>;
  /**
   * One connected-source call (`desktop-sources.ts`). A read takes a signal and runs as
   * `client_sources_read`; a step (connect, confirm, cancel, pick) takes none and runs as
   * `client_sources_step`.
   */
  sources(request: HostSourcesRequest, options?: ReadOptions): Promise<unknown>;
}

export interface DesktopSession {
  adapter: SignInAdapter;
  transport: Transport;
  /** Built from the server's capability read for the signed-in account and its workspace. */
  capabilities: ServerCapabilities;
  relay: ClientRelay;
  /** The workspace the signed-in account works in, opening the first open one when it has none. */
  workspace(signal?: AbortSignal): Promise<string>;
  /** The workspaces a person can choose between, for the shell's menu and offers. */
  workspaces: WorkspaceSource;
  /** The signed-in server whose pinned certificate authority refused a request. */
  certificateRefusal: CertificateRefusal;
}

const SIGNED_OUT: SignInSession = { status: "signed-out" };

const REASONS: ReadonlySet<string> = new Set<SignInError>([
  "unreachable",
  "not-offered",
  "expired",
  "denied",
  "secure-store",
  "account-limit",
  "local-check",
  "managed-server",
  "certificate-changed",
  "certificate-untrusted",
  "failed",
]);
const NOTICES: ReadonlySet<string> = new Set<SignedOutNotice>([
  "local-copy-pending",
  "local-copy-kept",
  "record-unreadable",
  "record-unavailable",
  "ended-for-safety",
]);
const STORES: ReadonlySet<string> = new Set<SecureStoreKind>(["keychain", "credential-manager", "secret-service"]);
/** A secure-store entry name as the host reports it: the app identifier. */
const STORE_ENTRY = /^[a-z0-9][a-z0-9.-]{0,99}$/;

const messages = defineMessages({
  en: {
    accountChanged: "You switched accounts while this was running, so Dewee stopped it. Check the result before you try again.",
  },
  vi: {
    accountChanged: "Bạn đã chuyển tài khoản trong lúc việc này đang chạy, nên Dewee đã dừng lại. Hãy kiểm tra kết quả trước khi thử lại.",
  },
});

/** A workspace id the host accepts: one path segment. */
const HOST_WORKSPACE_ID = /^[A-Za-z0-9_-]{1,64}$/;
/** The host's answers when its own list or the account's workspace no longer lets that one open. */
const OPEN_REFUSED: ReadonlySet<string> = new Set(["workspace_not_open", "workspace_in_use"]);

/** Whether both are sessions of one signed-in account. */
const sameAccount = (a: SignInSession, b: SignInSession): boolean =>
  a.status === "signed-in" && b.status === "signed-in" && a.account.id === b.account.id;

/** Settles as `work` does, or as `late` says when that takes longer than `ms`. */
function within<T>(work: Promise<T>, ms: number, late: () => T): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      try {
        resolve(late());
      } catch (error) {
        reject(error);
      }
    }, ms);
    work.then(resolve, reject).finally(() => clearTimeout(timer));
  });
}

const abortError = () => new DOMException("Aborted", "AbortError");

/** A hint the host sends while the browser step is pending; anything unknown is ignored. */
function toHint(value: unknown): SignInHint | null | undefined {
  if (value === "other-account") return "other-account";
  if (value === "cleared") return null;
  return undefined;
}

/** The host's sign-in failure as the start screens explain it. */
function toSignInError(error: unknown): Error {
  const reason = typeof error === "object" && error !== null ? (error as { reason?: unknown }).reason : undefined;
  if (reason === "cancelled") return abortError();
  return new SignInFailure(typeof reason === "string" && REASONS.has(reason) ? (reason as SignInError) : "failed");
}

/**
 * The host's relay failure as an `RpcError`, so `classifyError` reads it like any other.
 * `ACCOUNT_CHANGED` means the active account changed while the request ran: the host
 * sent nothing more and dropped any answer. It classifies as `unknown` with its code
 * kept, so the screen that sent the request decides what to do; its message is shown
 * in the app's language. A call the host marks `no_answer` (no answer came from the
 * server) becomes a `NoAnswerError`, and one it marks `unexpected_answer` (an answer
 * came but could not be read) the `unexpected-answer` client error the web client uses;
 * both keep the host's code. A call refused by the server's certificate pin
 * (`certificate_changed`) is neither: it stays a plain `RpcError` that keeps that code, and
 * `certificate-refusal.ts` raises the warning. A call the host refused itself before sending (`not_sent`) is the
 * `incomplete-request` client error, so a screen never presents it as the server's refusal.
 *
 * Anything else is the IPC layer refusing the call (a permission the app lacks, arguments
 * the command does not accept, an unknown command): the host did answer, and asking again
 * fails the same way, so it stays a plain `RpcError` without a code, never a no-answer.
 */
function toRpcError(error: unknown, locale: Locale): RpcError {
  if (typeof error === "object" && error !== null && "code" in error) {
    const shape = error as ErrorShape;
    if (shape.code === "ACCOUNT_CHANGED") return new RpcError({ ...shape, message: translate(messages, locale, "accountChanged") });
    const details: unknown = shape.details;
    const relayCode = typeof details === "object" && details !== null ? (details as { relay_code?: unknown }).relay_code : undefined;
    if (relayCode === NO_ANSWER) return new NoAnswerError(shape);
    if (relayCode === UNEXPECTED_ANSWER) return new ClientError("unexpected-answer", shape);
    if (relayCode === NOT_SENT) return new ClientError("incomplete-request", shape);
    return new RpcError(shape);
  }
  return new RpcError({ code: "", message: typeof error === "string" ? error : "The app's native host refused the call." });
}

/**
 * A request id no other read shares, even one from before a reload. `randomUUID` needs a
 * secure context, which the app's WebView is; the fallback keeps a read working where it
 * is missing.
 */
function newRequestId(): string {
  const id = globalThis.crypto?.randomUUID?.();
  if (id) return id;
  const bytes = new Uint8Array(16);
  globalThis.crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

function isSnapshot(value: unknown): value is Snapshot {
  if (typeof value !== "object" || value === null) return false;
  const { generation, session } = value as { generation?: unknown; session?: { status?: unknown; account?: unknown } };
  if (typeof generation !== "number" || typeof session !== "object" || session === null) return false;
  if (session.status === "signed-out") return true;
  return session.status === "signed-in" && typeof session.account === "object" && session.account !== null;
}

/** The session as the app shows it: a signed-out notice only when it is one the app knows. */
function sessionOf(session: SignInSession): SignInSession {
  if (session.status === "signed-in") return session;
  return typeof session.notice === "string" && NOTICES.has(session.notice) ? { status: "signed-out", notice: session.notice } : SIGNED_OUT;
}

/** Wait for `promise`, but stop waiting when `signal` aborts. */
function untilAborted<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(abortError());
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(abortError());
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
  });
}

/**
 * Desktop sign-in and relay over the native host. Loads the current session before it
 * resolves, so `getSession()` is right from the first render. `locale` is the app's
 * current language, for the page the browser shows when sign-in returns and for
 * messages the host leaves to the app.
 */
export async function createDesktopSession(bridge: HostBridge, locale: () => Locale = () => "en"): Promise<DesktopSession> {
  const listeners = new Set<() => void>();
  const states = new Emitter<ConnectionState>();
  let current: Snapshot = { generation: -1, session: SIGNED_OUT };
  let secureStore: SecureStoreKind | undefined;
  let secureStoreEntry: string | undefined;
  const stateOf = (session: SignInSession): ConnectionState => (session.status === "signed-in" ? "connected" : "signed-out");
  /** Set once the relay exists; a session change before that has no turn to stop. */
  let chat: DesktopChat | null = null;
  /** Set with the relay; a session change before that has no map to drop. */
  let capabilities: ServerCapabilities | null = null;
  const certificate = createCertificateRefusal(
    () => current.session,
    () => clientRelay.workspaces(),
  );

  /** The last workspace list read for the signed-in account. */
  let listing: WorkspaceListing | null = null;
  const listingListeners = new Set<() => void>();
  const setListing = (next: WorkspaceListing | null) => {
    if (sameWorkspaceListing(next, listing)) return;
    listing = next;
    // The workspace in use may have become unusable, or usable again.
    capabilities?.sync();
    for (const listener of [...listingListeners]) listener();
  };

  /** A list with a workspace the host is opening from it: shown together with that workspace. */
  let opening: WorkspaceListing | null = null;

  /**
   * The workspace requests may go to: the one the host names, which is also the one the app shows,
   * unless the list says it cannot be used now.
   */
  const usableWorkspace = (): string | null => {
    const session = current.session;
    const id = session.status === "signed-in" ? session.account.workspace?.id : undefined;
    return id === undefined || listing?.waiting.some((w) => w.id === id) ? null : id;
  };

  /** The signed-in account's open commands: one runs at a time, and `last` settles after the newest. */
  const newOpenings = () => {
    let end = () => {};
    const ended = new Promise<void>((resolve) => {
      end = resolve;
    });
    return { last: Promise.resolve(), ended, end };
  };
  let openings = newOpenings();

  /** Take a host snapshot unless a newer one was already seen. */
  const apply = (next: unknown) => {
    if (!isSnapshot(next) || next.generation <= current.generation) return;
    if (typeof next.secureStore === "string" && STORES.has(next.secureStore)) secureStore = next.secureStore as SecureStoreKind;
    if (typeof next.secureStoreEntry === "string" && STORE_ENTRY.test(next.secureStoreEntry)) secureStoreEntry = next.secureStoreEntry;
    const session = sessionOf(next.session);
    const changed = JSON.stringify(session) !== JSON.stringify(current.session);
    // Same content keeps the same object: it is a useSyncExternalStore snapshot.
    const before = current.session;
    current = { generation: next.generation, session: changed ? session : before };
    if (!changed) return;
    // A running turn belongs to the session it was sent in: it delivers nothing more.
    chat?.cut();
    // The list belongs to one account: another one, or none, never sees it.
    if (!sameAccount(session, before)) {
      opening = null;
      // Before anything below reads for the new account (dropping the list does): only what was
      // sent until here is the previous one's.
      certificate.expire();
      // The host opens nothing for an account that is no longer the active one.
      openings.end();
      openings = newOpenings();
    }
    if (opening || !sameAccount(session, before)) setListing(opening);
    opening = null;
    // Nor is the previous account's or workspace's capability map shown any longer.
    capabilities?.sync();
    // After the map, so the warning going away does not ask the previous account's map to read again.
    if (!sameAccount(session, before)) certificate.clear();
    // The transport reports the new state before anyone hears of the change.
    states.emit(stateOf(current.session));
    for (const listener of [...listeners]) {
      try {
        listener();
      } catch (error) {
        // One failing listener must not keep the others from hearing of the change.
        console.error("A session listener failed", error);
      }
    }
  };
  const sync = async () => apply(await bridge.invoke<unknown>("auth_session"));

  const stopListening = await bridge.listen<unknown>(SESSION_EVENT, apply);
  await sync();

  /**
   * Whether a sign-in to `origin` may ask for the `workspace_controls` scope: only the server this
   * app is signed in to now has said so, in its own capability read.
   */
  const asksWorkspaceControls = (origin: string): boolean =>
    current.session.status === "signed-in" && current.session.account.origin === origin && capabilities?.workspaceControls() === true;

  const adapter: SignInAdapter = {
    get secureStore() {
      return secureStore;
    },
    get secureStoreEntry() {
      return secureStoreEntry;
    },
    async discover(origin, kind, signal) {
      try {
        const server = await untilAborted(bridge.invoke<ServerInfo>("auth_discover", { origin, kind }), signal);
        return { ...server, kind };
      } catch (error) {
        throw signal.aborted ? abortError() : toSignInError(error);
      }
    },
    async begin(server, { signal, onWaiting, onHint }) {
      if (signal.aborted) throw abortError();
      const cancel = () => void bridge.invoke("auth_cancel").catch(() => undefined);
      signal.addEventListener("abort", cancel, { once: true });
      try {
        const account = await bridge.invoke<SignedInAccount>("auth_begin", {
          origin: server.origin,
          kind: server.kind,
          locale: locale(),
          workspaceControls: asksWorkspaceControls(server.origin),
          onWaiting: bridge.channel<number>((expiresAt) => onWaiting(expiresAt)),
          onHint: bridge.channel<unknown>((value) => {
            const hint = toHint(value);
            if (hint !== undefined) onHint?.(hint);
          }),
        });
        // The host keeps nothing when the cancel reaches it before the sign-in is saved.
        // A sign-in it finished first stays: signing that account out here would also
        // remove an account this device already kept.
        await sync();
        // A new sign-in may grant what the previous one did not, even for the same account.
        capabilities?.refresh();
        if (signal.aborted) throw abortError();
        return account;
      } catch (error) {
        throw signal.aborted ? abortError() : toSignInError(error);
      } finally {
        signal.removeEventListener("abort", cancel);
      }
    },
    reopen() {
      void bridge.invoke("auth_reopen").catch(() => undefined);
    },
    async listAccounts() {
      try {
        return await bridge.invoke<SignedInAccount[]>("auth_accounts");
      } catch (error) {
        throw toSignInError(error);
      }
    },
    // Switching is one short server check; once sent it is not withdrawn, so an abort
    // only stops waiting for it.
    async switchTo(id, signal) {
      try {
        const account = await untilAborted(bridge.invoke<SignedInAccount>("auth_switch", { accountId: id }), signal);
        await sync();
        return account;
      } catch (error) {
        throw signal.aborted ? abortError() : toSignInError(error);
      }
    },
    getSession: () => current.session,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    // Sign-out is never left half done: once started it runs to the end.
    async signOut(accountId, signal) {
      if (signal.aborted) throw abortError();
      try {
        const notice = await bridge.invoke<unknown>("auth_sign_out", { accountId });
        return notice === "local-copy-pending" || notice === "local-copy-kept" ? notice : undefined;
      } catch (error) {
        throw toSignInError(error);
      } finally {
        await sync().catch(() => undefined);
      }
    },
    get workspaceList() {
      return workspaceList;
    },
  };

  const relay = <T>(command: string, args?: Record<string, unknown>) =>
    certificate.follow(bridge.invoke<T>(command, args)).catch((error: unknown) => {
      throw toRpcError(error, locale());
    });

  /**
   * A read the caller may stop waiting for. Its signal rejects the wait with an
   * `AbortError` and asks the host to cancel the request under a fresh id; the host keeps
   * a cancel that arrives before the read, so the order of the two commands does not
   * matter. An id is random, so one from before a reload never matches a new read.
   * Never throws: every failure is a rejected promise.
   */
  const read = async <T>(command: string, args: Record<string, unknown>, signal: AbortSignal | undefined): Promise<T> => {
    if (!signal) return relay<T>(command, args);
    if (signal.aborted) throw abortError();
    const requestId = newRequestId();
    const cancel = () => void bridge.invoke("client_cancel", { requestId }).catch(() => undefined);
    signal.addEventListener("abort", cancel, { once: true });
    return untilAborted(relay<T>(command, { ...args, requestId }), signal).finally(() => signal.removeEventListener("abort", cancel));
  };

  /**
   * A chat turn: frames go to `onFrame` until the host's end marker, which it sends after
   * the last one. The turn settles only once the command settled and the marker came, or
   * the marker is overdue, so no frame is delivered after the turn ended.
   */
  const streamed = async (request: Parameters<ClientRelay["stream"]>[0], onFrame: (frame: StreamFrame) => void): Promise<void> => {
    let marked: () => void = () => {};
    const ended = new Promise<void>((resolve) => {
      marked = resolve;
    });
    let settled = false;
    const onEvent = bridge.channel<StreamFrame>((frame) => {
      if (settled) return;
      if (typeof frame === "object" && frame !== null && frame.event === STREAM_END) marked();
      else onFrame(frame);
    });
    try {
      await relay<void>("client_stream", { request, onEvent });
    } finally {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const overdue = new Promise<void>((resolve) => {
        timer = setTimeout(resolve, STREAM_END_GRACE_MS);
      });
      await Promise.race([ended, overdue]);
      clearTimeout(timer);
      // A frame later than the marker's grace belongs to a turn that already ended.
      settled = true;
    }
  };

  /**
   * One chat file to the host, as raw bytes: the WebView never names a path for the host to
   * read. It always runs under a request id, so its signal cancels it as it cancels a read.
   * Progress values that are not two whole numbers are ignored.
   */
  const uploaded = async (request: Parameters<ClientRelay["upload"]>[0], options: UploadOptions = {}): Promise<unknown> => {
    const { signal, onProgress } = options;
    if (signal?.aborted) throw abortError();
    const requestId = newRequestId();
    const meta: Record<string, string> = { workspace: request.workspaceId, name: request.fileName, request: requestId };
    if (request.type) meta.type = request.type;
    const progress = (value: unknown) => {
      if (typeof value !== "object" || value === null) return;
      const { sent, total } = value as { sent?: unknown; total?: unknown };
      if (Number.isSafeInteger(sent) && Number.isSafeInteger(total)) onProgress?.(sent as number, total as number);
    };
    const sent = certificate.follow(bridge.invokeBytes<unknown>("client_upload", request.bytes, meta, progress)).catch((error: unknown) => {
      throw toRpcError(error, locale());
    });
    if (!signal) return sent;
    const cancel = () => void bridge.invoke("client_cancel", { requestId }).catch(() => undefined);
    signal.addEventListener("abort", cancel, { once: true });
    return untilAborted(sent, signal).finally(() => signal.removeEventListener("abort", cancel));
  };

  const clientRelay: ClientRelay = {
    workspaces: (options) => read("client_workspaces", {}, options?.signal),
    agents: (workspaceId, options) => read("client_agents", { workspaceId }, options?.signal),
    capabilities: (workspaceId, options) => read("client_capabilities", { workspaceId }, options?.signal),
    sessions: (request, options) => read("client_sessions", { request }, options?.signal),
    history: (request, options) => read("client_history", { request }, options?.signal),
    runStatus: (request, options) => read("client_run_status", { request }, options?.signal),
    live: (request) => relay("client_live", { request }),
    abort: (request) => relay("client_abort", { request }),
    usage: (request, options) => read("client_usage", { request }, options?.signal),
    usageQuota: (workspaceId, options) => read("client_usage_quota", { workspaceId }, options?.signal),
    usageCaps: (workspaceId, options) => read("client_usage_caps", { workspaceId }, options?.signal),
    computerPolicy: (workspaceId, options) => read("client_computer_policy", { workspaceId }, options?.signal),
    knowledgeDocuments: (request, options) => read("client_knowledge_documents", { request }, options?.signal),
    knowledgeDocument: (request, options) => read("client_knowledge_document", { request }, options?.signal),
    knowledgeEntities: (request, options) => read("client_knowledge_entities", { request }, options?.signal),
    knowledgeSearch: (request, options) => read("client_knowledge_search", { request }, options?.signal),
    workspaceSearch: (request, options) => read("client_workspace_search", { request }, options?.signal),
    activity: (request, options) => read("client_activity", { request }, options?.signal),
    connectors: (workspaceId, options) => read("client_connectors", { workspaceId }, options?.signal),
    connector: (request, options) => read("client_connector", { request }, options?.signal),
    connectorReconnect: (request) => relay("client_connector_reconnect", { request }),
    fileOpen: (request) => relay("client_chat_file_open", { request }),
    fileImage: (request, options) => read("client_chat_file_image", { request }, options?.signal),
    installed: (request, options) => read("client_installed", { request }, options?.signal),
    approvals: (request, options) => read("client_approvals", { request }, options?.signal),
    approvalDecide: (request) => relay("client_approval_decide", { request }),
    workTasks: (workspaceId, options) => read("client_work_tasks", { workspaceId }, options?.signal),
    workTask: (request, options) => read("client_work_task", { request }, options?.signal),
    teams: (workspaceId, options) => read("client_teams", { workspaceId }, options?.signal),
    teamTasks: (request, options) => read("client_team_tasks", { request }, options?.signal),
    teamTask: (request, options) => read("client_team_task", { request }, options?.signal),
    workTaskStop: (request) => relay("client_work_task_stop", { request }),
    teamTaskReview: (request) => relay("client_team_task_review", { request }),
    runTimeline: (request, options) => read("client_run_timeline", { request }, options?.signal),
    interactions: (request, options) => read("client_interactions", { request }, options?.signal),
    interaction: (request, options) => read("client_interaction", { request }, options?.signal),
    interactionResolve: (request) => relay("client_interaction_resolve", { request }),
    devices: (workspaceId, options) => read("client_devices", { workspaceId }, options?.signal),
    deviceRevoke: (request) => relay("client_device_revoke", { request }),
    deviceGrants: (workspaceId, options) => read("client_device_grants", { workspaceId }, options?.signal),
    deviceGrantRevoke: (request) => relay("client_device_grant_revoke", { request }),
    devboxes: (workspaceId, options) => read("client_devboxes", { workspaceId }, options?.signal),
    devboxTasks: (workspaceId, devboxId, options) => read("client_devbox_tasks", { workspaceId, devboxId }, options?.signal),
    devboxControl: (request) => relay("client_devbox_control", { request }),
    room: (request) => relay("client_room", { request }),
    setupActions: (request, options) => read("client_setup_actions", { request }, options?.signal),
    setupActionRespond: (request) => relay("client_setup_action_respond", { request }),
    knowledgeCreate: (request) => relay("client_knowledge_create", { request }),
    usageCapWrite: (request) => relay("client_usage_cap_write", { request }),
    computerPolicyWrite: (request) => relay("client_computer_policy_write", { request }),
    agentChange: (request) => relay("client_agent_change", { request }),
    trace: (request, options) => read("client_trace", { request }, options?.signal),
    stream: streamed,
    upload: uploaded,
    sources: (request, options) =>
      SOURCES_READS.has(request.op) ? read("client_sources_read", { request }, options?.signal) : relay("client_sources_step", { request }),
  };

  /**
   * Has the host open a workspace in place of `from`, after any earlier such command: while one
   * runs, nobody knows which workspace is next. The host refuses when the account works in another
   * one than `from` by then.
   */
  const openWorkspace = (workspaceId: string, from: string | null): Promise<void> => {
    const mine = openings;
    const answer = mine.last.then(() => {
      if (mine !== openings) throw new Error("The account changed before the workspace was opened");
      return relay<void>("auth_open_workspace", { workspaceId, from });
    });
    const settled = answer.then(
      () => undefined,
      () => undefined,
    );
    mine.last = mine.last.then(() => Promise.race([mine.ended, within(settled, OPEN_COMMAND_LIMIT_MS, () => undefined)]));
    return answer;
  };
  /** Waits until no open command runs for the account signed in now. */
  const openingsSettled = async (): Promise<void> => {
    let seen: Promise<void>;
    do {
      seen = openings.last;
      await seen;
    } while (seen !== openings.last);
  };

  /**
   * One read of the workspace list for the session that asked. Only when the account has no
   * workspace at all does the host open the first open one (`auth_open_workspace`); it keeps it with
   * the account, so it is the same one at the next start. A workspace that cannot be used now is
   * never replaced here: only the person leaves it (`switchWorkspace`). The host decides from its
   * own read and announces the session; nothing is assumed here.
   */
  const readList = async (signal: AbortSignal): Promise<void> => {
    const before = current.session;
    if (before.status !== "signed-in") return;
    const next = readWorkspaceListing(await clientRelay.workspaces({ signal }));
    if (current.session !== before) return;
    const first = before.account.workspace ? undefined : next.open.find((w) => HOST_WORKSPACE_ID.test(w.id));
    if (!first) return setListing(next);
    opening = next;
    try {
      await openWorkspace(first.id, null);
      await sync();
    } catch (error) {
      if (!OPEN_REFUSED.has(relayCodeOf(error) ?? "")) throw error;
      // The host's list or session is newer than this page's: learn its session.
      await sync();
    } finally {
      // Not opened after all, and still this account's list.
      if (opening === next) {
        opening = null;
        setListing(next);
      }
    }
  };

  /** The list read out for a session, shared by everyone who asks meanwhile. */
  let reading: { session: SignInSession; waiting: number; stop: AbortController; done: Promise<void> } | null = null;
  /** Reads the list, joining a read in flight. The read is given up once every caller stopped waiting. */
  const refreshList = async (signal?: AbortSignal): Promise<void> => {
    if (signal?.aborted) throw abortError();
    if (reading?.session !== current.session) {
      const stop = new AbortController();
      const started = { session: current.session, waiting: 0, stop, done: readList(stop.signal) };
      const ended = () => {
        if (reading === started) reading = null;
      };
      started.done.then(ended, ended);
      reading = started;
    }
    const joined = reading;
    joined.waiting += 1;
    try {
      await (signal ? untilAborted(joined.done, signal) : joined.done);
    } finally {
      joined.waiting -= 1;
      if (joined.waiting === 0 && signal?.aborted) {
        if (reading === joined) reading = null;
        joined.stop.abort();
      }
    }
  };

  const conversation = createDesktopChat(clientRelay, () => current.session, sync, locale, {
    usable: usableWorkspace,
    refresh: refreshList,
  });
  chat = conversation;
  const map = createServerCapabilities({
    scope() {
      const session = current.session;
      return session.status === "signed-in" ? JSON.stringify([session.account.id, usableWorkspace()]) : null;
    },
    // The workspace the chat requests go to, which the app shows as open.
    async read(signal) {
      const id = await conversation.workspace(signal);
      try {
        return await clientRelay.capabilities(id, { signal });
      } catch (error) {
        // The list says which workspace that is and what else is open; then this map has no workspace.
        // When the list cannot be read either, the server's own words are still the reason.
        if (relayCodeOf(error) === "workspace_inactive") await refreshList(signal).catch(() => undefined);
        throw error;
      }
    },
  });
  capabilities = map;
  // A read refused for the certificate left the map unread; read it again once the warning is gone.
  certificate.subscribe(() => {
    if (certificate.get() === null && current.session.status === "signed-in" && map.reason("chat") === "unreachable") map.refresh();
  });
  const workspaceList: WorkspaceListSource = {
    get: () => listing,
    subscribe(listener) {
      listingListeners.add(listener);
      return () => listingListeners.delete(listener);
    },
    async recheck(signal) {
      if (current.session.status !== "signed-in") return;
      const done = refreshList(signal);
      // A map that failed for another reason follows this same read, so it cannot disagree with it.
      if (usableWorkspace() === null && map.reason("chat") !== "no-workspace") map.refresh();
      await done;
    },
  };
  map.sync();

  /** The workspace the host names for the account now signed in. */
  const named = (): SessionWorkspace | null =>
    current.session.status === "signed-in" ? (current.session.account.workspace ?? null) : null;
  const workspaces: WorkspaceSource = {
    getSession: () => current.session,
    subscribe: adapter.subscribe,
    listWorkspaces: () => listing?.open ?? [],
    onWorkspacesChanged: workspaceList.subscribe,
    /**
     * The person's own choice, so it names the workspace they leave. The host changes nothing when
     * it fails, so every failure leaves the person where they are.
     */
    async switchWorkspace(id) {
      try {
        await openWorkspace(id, named()?.id ?? null);
      } catch (error) {
        console.warn("The host did not open the workspace", error);
        await sync();
        // What can be opened now. The refusal does not wait for it: a slow read would have the shell
        // give up on a switch that is already answered.
        if (OPEN_REFUSED.has(relayCodeOf(error) ?? "")) void refreshList().catch(() => undefined);
        throw new WorkspaceSwitchRefused();
      }
      await sync();
      const now = named();
      if (now?.id !== id) throw new Error("The host names another workspace than the one it opened");
      return now;
    },
    /**
     * The host's session only says which workspace is active once no open command runs any more:
     * one the shell stopped waiting for can still move the person.
     */
    async confirmWorkspace() {
      await openingsSettled();
      await within(sync(), CONFIRM_LIMIT_MS, () => {
        throw new Error("The host did not say which workspace is active");
      });
      return named();
    },
  };

  const relayTransport: Transport = {
    kind: "desktop",
    async request<T>(method: ClientMethod, params?: unknown, options: RequestOptions = {}): Promise<T> {
      if (current.session.status !== "signed-in") throw new RpcError({ code: "UNAUTHENTICATED", message: `Sign in to use ${method}` });
      return conversation.request<T>(method, params, options);
    },
    subscribe: (event, listener) => (event === "agent" ? conversation.onAgent(listener) : () => {}),
    onState: (listener) => states.on(listener),
    state: () => stateOf(current.session),
    dispose() {
      stopListening();
      conversation.dispose();
      map.dispose();
      states.clear();
      listeners.clear();
      listingListeners.clear();
    },
  };

  return {
    certificateRefusal: certificate,
    adapter,
    // A route that refuses for a scope, a flag or a permission has the map read again.
    transport: recheckOnRefusal(relayTransport, map),
    // Chat, agents and conversations are on only while the server's capability read says so
    // for this account and workspace; every other feature stays gated until it is wired.
    capabilities: map,
    relay: clientRelay,
    workspace: (signal) => conversation.workspace(signal),
    workspaces,
  };
}
