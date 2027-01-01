/**
 * The conversation methods of the desktop transport, over the native host's client relay.
 * The host holds the credentials and makes every request; this module only translates
 * the relay's answers to the Gateway shapes the shared screens read (the same ones the
 * web transport returns) and delivers a chat turn's events on the `agent` channel.
 */

import type { SignInSession } from "@dewee/app-core";
import {
  AGENT_KEY,
  activityQuery,
  agentChangeOf,
  approvalDecisionOf,
  approvalStatusOf,
  beforeDevboxAction,
  ClientError,
  type ClientMethod,
  capWriteOf,
  chatErrorShape,
  chatFileOpenOf,
  chatTurnOf,
  computerPolicyChangeOf,
  connectorReconnectOf,
  type DevboxAction,
  defineMessages,
  devboxActionOf,
  devboxIdOf,
  deviceGrantRevokeOf,
  deviceRevokeOf,
  Emitter,
  FILE_OTHER_WORKSPACE,
  type HistoryPage,
  INTERACTION_LIST_READS,
  installedKindOf,
  interactionCaseIdOf,
  interactionResolveOf,
  isRoomBody,
  isRoomOperation,
  isSessionKey,
  isSourcesMethod,
  knowledgeCreateOf,
  knowledgeDocumentIdOf,
  knowledgeDocumentsQuery,
  knowledgeSearchOf,
  type Locale,
  liveBody,
  MAX_IMAGE_BYTES,
  type MediaRef,
  mapActivityPage,
  mapAgents,
  mapApprovalDecision,
  mapApprovalList,
  mapConnectorReconnect,
  mapConnectors,
  mapInstalled,
  mapInteractionOne,
  mapInteractionPages,
  mapInteractionResolve,
  mapKnowledgeDocumentDetail,
  mapKnowledgeDocumentsPage,
  mapKnowledgeSearch,
  mapNativeTaskList,
  mapNativeTaskOne,
  mapRunTimeline,
  mapSessionsPage,
  mapTeamReview,
  mapTraceDetail,
  mapUsageCaps,
  mapWorkspaceSearch,
  mapWorkTeams,
  mapWorkTeamTask,
  mapWorkTeamTasks,
  mediaOfParams,
  mediaWire,
  parseLiveResponse,
  parseMediaRef,
  type RelayTurn,
  type RequestOptions,
  RpcError,
  rasterImageType,
  readApprovalsAs,
  readDecidedApprovals,
  readHistory,
  readUsageSummary,
  relayFrame,
  relayPosition,
  runTimelineOf,
  SESSIONS_PAGE,
  sessionKeySegment,
  setupActionsOf,
  setupRespondOf,
  takeFrame,
  taskStopOf,
  teamReviewOf,
  traceIdOf,
  translate,
  uploadOfParams,
  usageSummaryQuery,
  workspaceSearchOf,
  workTaskIdOf,
  workTeamIdOf,
} from "@dewee/core";
import type { ClientRelay, StreamFrame } from "./desktop-session";
import { desktopSourcesRequest } from "./desktop-sources";

/** The methods this module serves; every other method stays unavailable on desktop. */
export const DESKTOP_CHAT_METHODS: ReadonlySet<ClientMethod> = new Set<ClientMethod>([
  "agents.list",
  "sessions.list",
  "chat.history",
  "chat.send",
  "chat.media.upload",
  "chat.abort",
  "live.status",
  "live.start",
  "live.stop",
  "usage.summary",
  "quota.usage",
  "knowledge.documents.list",
  "knowledge.documents.get",
  "knowledge.documents.search",
  "search.query",
  "activity.list",
  "connectors.list",
  "connectors.reconnect",
  "chat.file.open",
  "chat.file.image",
  "installed.list",
  "activity.trace.get",
  "exec.approval.list",
  "exec.approval.decided",
  "exec.approval.approve",
  "exec.approval.deny",
  "native_task.list",
  "native_task.get",
  "native_task.stop",
  "teams.list",
  "teams.tasks.list",
  "teams.tasks.get",
  "teams.tasks.approve",
  "teams.tasks.reject",
  "run.timeline.get",
]);

/** How the host gave the person a file (`client_chat_file_open`): its saved name, opened or shown in its folder. */
export interface DesktopFileOpened {
  outcome: "opened" | "revealed";
  filename: string;
  /** Shown in its folder without the mark of a download: the system may not check it before it opens. */
  unmarked?: true;
}

/** The host's answer to a file open, or an unexpected-answer error for anything else. */
function fileOpened(raw: unknown): DesktopFileOpened {
  if (
    isRec(raw) &&
    (raw.outcome === "opened" || raw.outcome === "revealed") &&
    typeof raw.filename === "string" &&
    (raw.unmarked === undefined || raw.unmarked === true)
  )
    return { outcome: raw.outcome, filename: raw.filename, ...(raw.unmarked ? { unmarked: true as const } : {}) };
  throw new ClientError("unexpected-answer", { code: "UNAVAILABLE", message: "The app gave an unexpected answer." });
}

/**
 * The host's answer to an image read, as a `Blob` of the raster type its bytes begin as, or an
 * unexpected-answer error for anything else. The host answers raw bytes, which reach the page as an
 * `ArrayBuffer`, or as an array of numbers where Tauri has to fall back to its message bridge.
 */
function imageBlob(raw: unknown): Blob {
  const bytes = raw instanceof ArrayBuffer || Array.isArray(raw) ? new Uint8Array(raw) : undefined;
  const type = bytes && bytes.length <= MAX_IMAGE_BYTES ? rasterImageType(bytes) : undefined;
  if (!bytes || !type) throw new ClientError("unexpected-answer", { code: "UNAVAILABLE", message: "The app gave an unexpected answer." });
  return new Blob([bytes], { type });
}

/** A file link clicked in a workspace the app has since left: refused, never opened in the one open now. */
const otherWorkspace = () =>
  new ClientError("incomplete-request", {
    code: "INVALID_REQUEST",
    message: "This file belongs to another workspace.",
    details: { relayCode: FILE_OTHER_WORKSPACE },
  });

/** The largest conversation offset the host passes on unchanged. */
const MAX_OFFSET = 100_000;

const isRec = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);

const invalid = (message: string) => new ClientError("incomplete-request", { code: "INVALID_REQUEST", message });

/** The server named a new conversation by a key outside the session-key rule. */
const badNewKey = () =>
  new ClientError("unexpected-answer", { code: "UNAVAILABLE", message: "The server named the new conversation in an unexpected way." });

const noWorkspace = () =>
  new ClientError("no-workspace", {
    code: "NOT_FOUND",
    message: "No workspace is open.",
    // A workspace can open for this member at any time (one still being set up).
    retryable: true,
    details: { relayCode: "no_workspace" },
  });

const closedEarly = () => new ClientError("closed-early", { code: "UNAVAILABLE", message: "The server closed the answer early." });

const messages = defineMessages({
  en: {
    notSent: "You switched accounts before this was sent, so Dewee didn't send it.",
  },
  vi: {
    notSent: "Bạn đã chuyển tài khoản trước khi việc này được gửi, nên Dewee chưa gửi.",
  },
});

/** The session changed while a send or stop waited for its workspace: nothing went out. */
const accountChanged = (locale: Locale) => new RpcError({ code: "ACCOUNT_CHANGED", message: translate(messages, locale, "notSent") });

/**
 * Codes the host ends a turn with when its session changed. The turn says nothing more
 * when the WebView saw that change too; otherwise (the host only re-published the same
 * account) it ends as interrupted, so the screen is not left waiting.
 */
const SESSION_ENDS: ReadonlySet<string> = new Set(["ACCOUNT_CHANGED", "UNAUTHENTICATED"]);

interface Params {
  agentId?: string;
  sessionKey?: string;
  /** `chat.history`: read the page that ends right before this position. */
  before?: string;
  /** `chat.history`: read from this position to the newest message. */
  since?: string;
  /** `sessions.list`: the `nextCursor` of the previous page. */
  cursor?: string;
  /** `chat.send`: files the turn names; null when the list is not valid. */
  media?: MediaRef[] | null;
}

function params(v: unknown): Params {
  if (!isRec(v)) return {};
  return {
    media: mediaOfParams(v),
    agentId: str(v.agentId),
    sessionKey: str(v.sessionKey),
    before: str(v.before),
    since: str(v.since),
    cursor: str(v.cursor),
  };
}

export interface DesktopChat {
  request<T>(method: ClientMethod, params: unknown, options: RequestOptions): Promise<T>;
  /** The workspace requests go to, as `request` resolves it; rejects when none is open. */
  workspace(signal?: AbortSignal): Promise<string>;
  /** Follow the `agent` channel. */
  onAgent(listener: (payload: unknown) => void): () => void;
  /** The session changed: every running turn stops delivering, and says nothing more. */
  cut(): void;
  dispose(): void;
}

/**
 * `session` is the session the WebView last saw; `refresh` asks the host for it again,
 * applying any change (and so cutting running turns) before it resolves. `locale` is the
 * app's language, for the messages this module writes itself. `workspaces.usable` is the workspace
 * the app shows as open, or null; `workspaces.refresh` reads the list and has the host open one.
 */
export function createDesktopChat(
  relay: ClientRelay,
  session: () => SignInSession,
  refresh: () => Promise<void>,
  locale: () => Locale,
  workspaces: { usable(): string | null; refresh(signal?: AbortSignal): Promise<void> },
): DesktopChat {
  const agentEvents = new Emitter<unknown>();
  const turns = new Set<{ cut: boolean }>();

  /**
   * The workspace requests go to: always the one the app shows. With none, the list is read and the
   * host opens the first open one, as it does at sign-in. A side effect passes no signal.
   */
  const workspace = async (signal?: AbortSignal): Promise<string> => {
    const before = session();
    if (before.status !== "signed-in") throw new ClientError("sign-in", { code: "UNAUTHENTICATED", message: "Sign in to continue." });
    const open = workspaces.usable();
    if (open !== null) return open;
    await workspaces.refresh(signal);
    const now = session();
    if (now.status !== "signed-in" || now.account.id !== before.account.id) throw accountChanged(locale());
    const id = workspaces.usable();
    if (id === null) throw noWorkspace();
    return id;
  };

  /** The newest page, an older one (`before`) or everything since a position (`since`). */
  const history = async (p: Params, signal?: AbortSignal): Promise<HistoryPage> => {
    const sessionKey = p.sessionKey;
    if (!sessionKey) throw invalid("A conversation is required.");
    // Refuse a bad position before anything reaches the host.
    relayPosition(p.before);
    relayPosition(p.since);
    const workspaceId = await workspace(signal);
    return readHistory(p, (cursor, limit) => relay.history({ workspaceId, sessionKey, cursor, limit }, { signal }));
  };

  /** One page of conversations; `cursor` is the previous page's `nextCursor`. */
  const sessions = async (cursor: string | undefined, signal?: AbortSignal) => {
    const offset = relayPosition(cursor, MAX_OFFSET) ?? 0;
    const workspaceId = await workspace(signal);
    const raw = await relay.sessions({ workspaceId, limit: SESSIONS_PAGE, ...(offset ? { offset } : {}) }, { signal });
    return mapSessionsPage(raw, offset, MAX_OFFSET);
  };

  /**
   * The workspace for a side effect, as long as it is still meant for it: nothing is sent when the
   * account changed while the list was read, nor to another workspace than the one it was made in.
   */
  const sideEffectWorkspace = async (): Promise<string> => {
    const before = session();
    const id = await workspace();
    const own = before.status === "signed-in" ? before.account.workspace?.id : undefined;
    if (own !== undefined && own !== id) throw noWorkspace();
    return id;
  };

  const devboxControl = async <T>(action: DevboxAction, raw: unknown): Promise<T> => {
    const { devboxId, body } = devboxActionOf(action, raw);
    const interrupt = body.interrupt_tasks ? { interruptTasks: true as const } : {};
    const workspaceId = await beforeDevboxAction(sideEffectWorkspace);
    return (await relay.devboxControl({ workspaceId, devboxId, action, revision: body.revision, ...interrupt })) as T;
  };

  /**
   * Sends a message and delivers the answer on the `agent` channel. Resolves once the run
   * started (the message was accepted); fails when the server refused it before that, or
   * when no answer came, in which case the outcome is unknown and the turn is never resent.
   * Without `sessionKey` the turn starts a new conversation: the server makes its key and
   * names it in `chat.started`, and the answer carries it. A turn that hands over an answered
   * setup card names it and says nothing itself (`chatTurnOf`).
   */
  const send = async (p: Params, said: ReturnType<typeof chatTurnOf>): Promise<{ runId?: string; sessionKey?: string }> => {
    if (!p.agentId || !AGENT_KEY.test(p.agentId)) throw invalid("A message and an agent are required.");
    if (p.media === null) throw invalid("The attached files are not valid.");
    const { agentId, sessionKey } = p;
    const media = p.media ? { media: mediaWire(p.media) } : {};
    const workspaceId = await sideEffectWorkspace();
    const turn = { cut: false };
    // A new conversation's key is learnt from `chat.started` (`takeFrame`).
    const ctx: RelayTurn = { agentId, sessionKey: sessionKey ?? "" };
    turns.add(turn);
    return new Promise((resolve, reject) => {
      let started = false;
      let ended = false;
      const onFrame = (value: StreamFrame) => {
        const frame = relayFrame(value);
        if (!frame || turn.cut || ended) return;
        if (!started && frame.event === "chat.error") {
          started = ended = true;
          reject(new RpcError(chatErrorShape(frame.data)));
          return;
        }
        const taken = takeFrame(frame, ctx);
        ended = taken.ended;
        if (taken.event) agentEvents.emit(taken.event);
        if (!started) {
          started = true;
          // A key the server made goes into a link: one outside the key rule leaves the turn's
          // outcome unknown rather than naming a conversation this app cannot open.
          if (!sessionKey && ctx.sessionKey && !isSessionKey(ctx.sessionKey)) reject(badNewKey());
          else resolve({ runId: ctx.runId, ...(ctx.sessionKey ? { sessionKey: ctx.sessionKey } : {}) });
        }
      };
      const finish = async (error?: unknown) => {
        // The turn has settled: a frame that still arrives is not delivered.
        const wasEnded = ended;
        ended = true;
        if (!started) {
          turns.delete(turn);
          started = true;
          reject(error ?? closedEarly());
          return;
        }
        if (!wasEnded && !turn.cut && error instanceof RpcError && SESSION_ENDS.has(error.code)) {
          // Learn whether the session really changed; if it did, the turn was cut meanwhile.
          await refresh().catch(() => undefined);
        }
        turns.delete(turn);
        if (wasEnded || turn.cut) return;
        agentEvents.emit({ ...ctx, type: "run.failed", payload: { message: "The answer was interrupted.", interrupted: true } });
      };
      void relay.stream({ workspaceId, ...said, agentKey: agentId, ...(sessionKey ? { sessionKey } : {}), ...media }, onFrame).then(
        () => finish(),
        (error: unknown) => finish(error),
      );
    });
  };

  /**
   * Uploads one chat file through the host and resolves with the server's reference to it.
   * The signal stops it (the host drops its request); a stopped upload may still have been
   * stored, and its reference is then simply never used.
   */
  const upload = async (raw: unknown, { signal, onProgress }: RequestOptions): Promise<MediaRef> => {
    const file = uploadOfParams(raw);
    if (!file) throw invalid("A file of at most 10 MB is required.");
    const workspaceId = await sideEffectWorkspace();
    const bytes = new Uint8Array(await file.file.arrayBuffer());
    const answer = await relay.upload({ workspaceId, fileName: file.fileName, type: file.file.type, bytes }, { signal, onProgress });
    const ref = parseMediaRef(answer);
    if (!ref) throw new ClientError("unexpected-answer", { code: "UNAVAILABLE", message: "The server gave an unexpected answer." });
    return ref;
  };

  function cut() {
    for (const turn of turns) turn.cut = true;
    turns.clear();
  }

  return {
    async request<T>(method: ClientMethod, raw: unknown, options: RequestOptions): Promise<T> {
      const { signal } = options;
      const p = params(raw);
      if (method.startsWith("collab.")) {
        const op = method.slice(7);
        if (!isRoomOperation(op) || !isRoomBody(op, raw)) throw invalid("Invalid room request.");
        return (await relay.room({ workspaceId: await workspace(signal), op, params: raw })) as T;
      }
      switch (method) {
        case "agents.list":
          return mapAgents(await relay.agents(await workspace(signal), { signal })) as T;
        case "sessions.list":
          return (await sessions(p.cursor, signal)) as T;
        case "chat.history":
          return (await history(p, signal)) as T;
        case "chat.send":
          return (await send(p, chatTurnOf(raw))) as T;
        case "chat.session.status": {
          // The host checks and encodes the key too; refusing here first spares a request.
          const sessionKey = p.sessionKey;
          if (!sessionKey || sessionKeySegment(sessionKey) === null) throw invalid("A conversation is required.");
          return (await relay.runStatus({ workspaceId: await workspace(signal), sessionKey }, { signal })) as T;
        }
        // The Usage screen: the chosen period's usage (this month unless the screen sends a
        // range), and its limits from the spend caps (an owner or admin read; anyone else gets the
        // server's refusal, which the screen explains). The host checks the range's shape again.
        case "usage.summary": {
          const { from, to, group_by: groupBy } = usageSummaryQuery(raw);
          const workspaceId = await workspace(signal);
          // The agent list only labels rows, under its own bound (`readUsageSummary`).
          return (await readUsageSummary(
            () => relay.usage({ workspaceId, from, to, groupBy }, { signal }),
            (labels) => relay.agents(workspaceId, { signal: labels }),
            signal,
          )) as T;
        }
        // A spend cap write: a side effect sent once.
        case "usage.caps.create":
        case "usage.caps.update":
        case "usage.caps.delete": {
          const write = capWriteOf(method, raw);
          return (await relay.usageCapWrite({ workspaceId: await sideEffectWorkspace(), ...write })) as T;
        }
        case "computer.policy.get":
          return (await relay.computerPolicy(await workspace(signal), { signal })) as T;
        case "computer.policy.set": {
          const change = computerPolicyChangeOf(raw);
          return (await relay.computerPolicyWrite({ workspaceId: await sideEffectWorkspace(), change })) as T;
        }
        case "quota.usage":
          return mapUsageCaps(await relay.usageCaps(await workspace(signal), { signal })) as T;
        // The Knowledge screen: one page of documents, and one document with its (masked) text.
        // Params are checked here first, and the host checks them again.
        case "knowledge.documents.list": {
          const query = knowledgeDocumentsQuery(raw);
          const answer = await relay.knowledgeDocuments({ workspaceId: await workspace(signal), ...query }, { signal });
          return mapKnowledgeDocumentsPage(answer) as T;
        }
        case "knowledge.documents.get": {
          const documentId = knowledgeDocumentIdOf(raw);
          return mapKnowledgeDocumentDetail(
            await relay.knowledgeDocument({ workspaceId: await workspace(signal), documentId }, { signal }),
          ) as T;
        }
        // The Knowledge search: the trimmed body is checked here first, and the host checks
        // it again. Sent once; a failed search is never sent again from here.
        case "knowledge.documents.search": {
          const body = knowledgeSearchOf(raw);
          return mapKnowledgeSearch(await relay.knowledgeSearch({ workspaceId: await workspace(signal), ...body }, { signal })) as T;
        }
        // The workspace search: the normalized body is checked here first, and the host checks it
        // again. Sent once; a failed search is never sent again from here.
        case "search.query": {
          const body = workspaceSearchOf(raw);
          return mapWorkspaceSearch(await relay.workspaceSearch({ workspaceId: await workspace(signal), ...body }, { signal })) as T;
        }
        // The Audit log and the Connectors screen. Params are checked here first, and the host
        // checks them again.
        case "activity.list": {
          const query = activityQuery(raw);
          return mapActivityPage(await relay.activity({ workspaceId: await workspace(signal), ...query }, { signal })) as T;
        }
        case "connectors.list":
          return mapConnectors(await relay.connectors(await workspace(signal), { signal })) as T;
        // Reconnecting one connector: a side effect, sent once to the workspace the person acted
        // in. The params are checked here first, and the host checks them and the answer's link.
        case "connectors.reconnect": {
          const params = connectorReconnectOf(raw);
          const workspaceId = await sideEffectWorkspace();
          return mapConnectorReconnect(await relay.connectorReconnect({ workspaceId, ...params })) as T;
        }
        // Opening an agent's file link: only in the workspace the person clicked in. The host
        // checks the params again, downloads and saves the file, and says how it gave it to them.
        case "chat.file.open": {
          const params = chatFileOpenOf(raw);
          if ((await sideEffectWorkspace()) !== params.workspaceId) throw otherWorkspace();
          return fileOpened(await relay.fileOpen(params)) as T;
        }
        // An image an agent delivered, to show in the conversation: the host answers its bytes
        // (bounded, checked against the served type) and saves nothing.
        case "chat.file.image": {
          const params = chatFileOpenOf(raw);
          if ((await sideEffectWorkspace()) !== params.workspaceId) throw otherWorkspace();
          return imageBlob(await relay.fileImage(params, { signal })) as T;
        }
        case "installed.list": {
          const kind = installedKindOf(raw);
          return mapInstalled(await relay.installed({ workspaceId: await workspace(signal), kind }, { signal })) as T;
        }
        // The trace behind an Audit log row. The id is checked here first, and the host checks it again.
        case "activity.trace.get": {
          const traceId = traceIdOf(raw);
          return mapTraceDetail(await relay.trace({ workspaceId: await workspace(signal), traceId }, { signal })) as T;
        }
        // The work group. Approvals are read as this person may see them (`readApprovalsAs`):
        // the workspace's pending approvals for a decider, otherwise the ones they asked for,
        // read only. Params are checked here first, and the host checks them again.
        case "exec.approval.list": {
          const workspaceId = await workspace(signal);
          return (await readApprovalsAs((scope) => relay.approvals({ workspaceId, scope }, { signal }), mapApprovalList)) as T;
        }
        // This person's own approvals that are no longer waiting: always `scope=mine`, and the
        // host sends a decided status only that way.
        case "exec.approval.decided": {
          const workspaceId = await workspace(signal);
          const read = (status: string) => relay.approvals({ workspaceId, scope: "mine", status: approvalStatusOf(status) }, { signal });
          return (await readDecidedApprovals(read)) as T;
        }
        // A decision: a side effect, sent once to the workspace the person acted in, under the
        // key of their one confirmed decision. Never a standing grant or an unknown-outcome override.
        case "exec.approval.approve":
        case "exec.approval.deny": {
          const decision = method === "exec.approval.approve" ? "approve" : "deny";
          const { approvalId, body, idempotencyKey } = approvalDecisionOf(decision, raw);
          const workspaceId = await sideEffectWorkspace();
          const answer = await relay.approvalDecide({
            workspaceId,
            approvalId,
            decision,
            // A workflow approval served without a hash names its type instead; the host forwards neither.
            ...(body.command_hash === undefined ? { approvalType: body.approval_type } : { commandHash: body.command_hash }),
            ...(body.reason === undefined ? {} : { reason: body.reason }),
            idempotencyKey,
          });
          return mapApprovalDecision(decision, answer) as T;
        }
        case "native_task.list":
          return mapNativeTaskList(await relay.workTasks(await workspace(signal), { signal })) as T;
        case "native_task.get": {
          const taskId = workTaskIdOf(raw);
          return mapNativeTaskOne(await relay.workTask({ workspaceId: await workspace(signal), taskId }, { signal })) as T;
        }
        // Stopping the person's own task, and reviewing a team task: like a decision, each goes
        // once under the key of the person's one confirmation. The stop sends no reason.
        case "native_task.stop": {
          const { taskId, idempotencyKey } = taskStopOf(raw);
          return mapNativeTaskOne(await relay.workTaskStop({ workspaceId: await sideEffectWorkspace(), taskId, idempotencyKey })) as T;
        }
        case "teams.tasks.approve":
        case "teams.tasks.reject": {
          const decision = method === "teams.tasks.approve" ? "approve" : "reject";
          const { teamId, taskId, body, idempotencyKey } = teamReviewOf(decision, raw);
          const text = body.comment ?? body.reason;
          const answer = await relay.teamTaskReview({
            workspaceId: await sideEffectWorkspace(),
            teamId,
            taskId,
            decision,
            ...(text ? { text } : {}),
            idempotencyKey,
          });
          return mapTeamReview(decision, answer, teamId) as T;
        }
        case "teams.list":
          return mapWorkTeams(await relay.teams(await workspace(signal), { signal })) as T;
        case "teams.tasks.list": {
          const teamId = workTeamIdOf(raw);
          return mapWorkTeamTasks(await relay.teamTasks({ workspaceId: await workspace(signal), teamId }, { signal }), teamId) as T;
        }
        case "teams.tasks.get": {
          const teamId = workTeamIdOf(raw);
          const taskId = workTaskIdOf(raw);
          return mapWorkTeamTask(await relay.teamTask({ workspaceId: await workspace(signal), teamId, taskId }, { signal }), teamId) as T;
        }
        case "run.timeline.get": {
          const query = runTimelineOf(raw);
          return mapRunTimeline(await relay.runTimeline({ workspaceId: await workspace(signal), ...query }, { signal })) as T;
        }
        // The person's own devices and the grants on them: two reads, and two revokes, each a side
        // effect sent once under the person's one key. An unknown outcome is re-read by the
        // screen, never resent.
        case "browser.device.list":
          return (await relay.devices(await workspace(signal), { signal })) as T;
        case "devices.grants.list":
          return (await relay.deviceGrants(await workspace(signal), { signal })) as T;
        case "devices.revoke": {
          const params = deviceRevokeOf(raw);
          return (await relay.deviceRevoke({ workspaceId: await sideEffectWorkspace(), ...params })) as T;
        }
        case "devices.grants.revoke": {
          const params = deviceGrantRevokeOf(raw);
          return (await relay.deviceGrantRevoke({ workspaceId: await sideEffectWorkspace(), ...params })) as T;
        }
        // The DevBoxes this person may read and one box's recent tasks. Neither read wakes a box.
        case "devboxes.list":
          return (await relay.devboxes(await workspace(signal), { signal })) as T;
        case "devboxes.tasks": {
          const id = devboxIdOf(raw);
          return (await relay.devboxTasks(await workspace(signal), id, { signal })) as T;
        }
        // Waking, putting to sleep and stopping one box: a side effect sent once. The screen reads
        // the boxes again after anything but a clear answer.
        case "devboxes.wake":
          return await devboxControl<T>("wake", raw);
        case "devboxes.sleep":
          return await devboxControl<T>("sleep", raw);
        case "devboxes.stop":
          return await devboxControl<T>("stop", raw);
        // The setup cards of one conversation, and answering one: a side effect sent once. The
        // screen reads the list again after anything but a clear answer.
        case "setup.actions.list": {
          const query = setupActionsOf(raw);
          return (await relay.setupActions({ workspaceId: await workspace(signal), ...query }, { signal })) as T;
        }
        case "setup.actions.respond": {
          const answer = setupRespondOf(raw);
          return (await relay.setupActionRespond({ workspaceId: await sideEffectWorkspace(), ...answer })) as T;
        }
        // Adding a document: a side effect sent once under the person's key.
        case "knowledge.documents.create": {
          const { body, idempotencyKey } = knowledgeCreateOf(raw);
          const workspaceId = await sideEffectWorkspace();
          return (await relay.knowledgeCreate({ workspaceId, body, idempotencyKey })) as T;
        }
        // Creating an agent and changing its tool rules: a side effect sent once under the person's
        // key, or a preview that changes nothing.
        case "agents.create": {
          const { body, idempotencyKey } = agentChangeOf(method, raw);
          return (await relay.agentChange({ workspaceId: await sideEffectWorkspace(), body, idempotencyKey })) as T;
        }
        case "agents.tools.write": {
          const { path, body, idempotencyKey } = agentChangeOf(method, raw);
          const agentId = path.split("/")[1];
          return (await relay.agentChange({ workspaceId: await sideEffectWorkspace(), agentId, body, idempotencyKey })) as T;
        }
        // Interaction cases: the pending questions and approvals an agent asked this person, one
        // read per kind shown (a takeover is answered in the console). Params are checked here
        // first, and the host checks them again.
        case "interaction.list": {
          const workspaceId = await workspace(signal);
          const pages = await Promise.all(INTERACTION_LIST_READS.map((kind) => relay.interactions({ workspaceId, kind }, { signal })));
          return mapInteractionPages(pages) as T;
        }
        case "interaction.get": {
          const caseId = interactionCaseIdOf(raw);
          return mapInteractionOne(await relay.interaction({ workspaceId: await workspace(signal), caseId }, { signal })) as T;
        }
        // A decision: a side effect, sent once to the workspace the person acted in, under the key
        // of their one confirmed decision. An unknown outcome is re-read by the screen, never resent.
        case "interaction.resolve": {
          const { caseId, body, idempotencyKey } = interactionResolveOf(raw);
          const workspaceId = await sideEffectWorkspace();
          const answer = await relay.interactionResolve({
            workspaceId,
            caseId,
            decision: body.decision,
            expectedActionHash: body.expected_action_hash,
            ...(body.response === undefined ? {} : { response: body.response }),
            idempotencyKey,
          });
          return mapInteractionResolve(body.decision, answer) as T;
        }
        case "chat.media.upload":
          return (await upload(raw, options)) as T;
        case "live.status":
        case "live.start":
        case "live.stop": {
          const body = liveBody(method, raw);
          if (!body) throw invalid("Invalid live session request.");
          const operation = method.slice(5);
          const result = await relay.live({ workspaceId: await sideEffectWorkspace(), operation, body });
          return parseLiveResponse(method, result) as T;
        }
        case "chat.abort": {
          if (!p.sessionKey) throw invalid("A conversation is required.");
          const agentKey = p.agentId && AGENT_KEY.test(p.agentId) ? p.agentId : undefined;
          const workspaceId = await sideEffectWorkspace();
          return (await relay.abort({ workspaceId, sessionKey: p.sessionKey, ...(agentKey ? { agentKey } : {}) })) as T;
        }
        default:
          if (isSourcesMethod(method))
            return (await desktopSourcesRequest(relay, method, raw, options, workspace, sideEffectWorkspace)) as T;
          throw new RpcError({ code: "NOT_IMPLEMENTED", message: `${method} is not available in this app yet` });
      }
    },
    workspace,
    onAgent: (listener) => agentEvents.on(listener),
    cut,
    dispose() {
      cut();
      agentEvents.clear();
    },
  };
}
