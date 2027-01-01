/**
 * The web transport over the BFF relay. Only the client methods the first-party client
 * contract serves are mapped (agents, own sessions, history, send with streaming, stop,
 * a chat file's upload, the Usage screen's usage and spend cap reads, the Knowledge
 * screen's document list and detail reads and its search, the Audit log's activity read and the trace
 * detail behind its rows, and the Connectors screen's connector list and installed
 * inventory reads and its reconnect, the workspace search, and the Devices screen's device and
 * grant reads and revokes, the stop of the person's own task and the review of a team task);
 * every other method is refused here as unsupported, and the matching features are
 * gated in the capabilities. Relay shapes (snake_case) are translated to the Gateway
 * shapes the shared screens read by `@dewee/core` `client-relay`, as on desktop.
 */
import {
  AGENT_KEY,
  activityQuery,
  activitySearch,
  agentChangeOf,
  agentFileBaseName,
  approvalDecisionOf,
  approvalStatusOf,
  beforeDevboxAction,
  ClientError,
  type ClientMethod,
  type ConnectionState,
  capWriteOf,
  chatErrorShape,
  chatFileOpenBody,
  chatFileOpenOf,
  chatImageType,
  chatTurnOf,
  computerPolicyChangeOf,
  connectorReconnectOf,
  DECIDED_APPROVALS_LIMIT,
  devboxActionOf,
  devboxIdOf,
  deviceGrantRevokeOf,
  deviceRevokeOf,
  dispositionFileName,
  Emitter,
  FILE_OTHER_WORKSPACE,
  type FileOpenParams,
  type HistoryPage,
  INTERACTION_LIST_READS,
  INTERACTIONS_LIMIT,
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
  knowledgeDocumentsSearch,
  knowledgeSearchOf,
  liveBody,
  MAX_FILE_BYTES,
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
  mayBeChatImage,
  mediaOfParams,
  mediaWire,
  NoAnswerError,
  type OpenedFile,
  parseLiveResponse,
  parseMediaRef,
  type RelayFrame,
  type RelayTurn,
  type RequestOptions,
  RpcError,
  readApprovalsAs,
  readDecidedApprovals,
  readHistory,
  readUsageSummary,
  relayPosition,
  runTimelineOf,
  SESSIONS_PAGE,
  servedFileType,
  sessionKeySegment,
  setupActionsOf,
  setupRespondOf,
  sourcesCall,
  type Transport,
  takeFrame,
  taskStopOf,
  teamReviewOf,
  traceIdOf,
  uploadOfParams,
  usageSummaryQuery,
  WORK_LIST_LIMIT,
  workspaceSearchOf,
  workTaskIdOf,
  workTeamIdOf,
} from "@dewee/core";
import { accountChangedError, type BffClient } from "./bff-client";

/** The largest conversation list offset the BFF reads. */
const MAX_OFFSET = 1_000_000;

export interface WorkspaceSource {
  workspaceId(): string | null;
  getSession(): { status: "signed-in" | "signed-out" };
  /**
   * Reads the workspace again when start-up could not; resolves null when none is open and
   * rejects when the list could not be read. A `fresh` read skips the BFF's short cache.
   */
  ensureWorkspace?(fresh?: boolean): Promise<string | null>;
}

export { mapHistory } from "@dewee/core";

const isRec = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);

const invalid = (message: string) => new ClientError("incomplete-request", { code: "INVALID_REQUEST", message });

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

/** Splits a server-sent event stream into frames with JSON data; malformed frames are skipped. */
async function* readFrames(body: ReadableStream<Uint8Array>): AsyncGenerator<RelayFrame> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true }).replace(/\r\n?/g, "\n");
      for (let end = buffer.indexOf("\n\n"); end >= 0; end = buffer.indexOf("\n\n")) {
        const block = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        let event = "message";
        const data: string[] = [];
        for (const line of block.split("\n")) {
          if (line.startsWith("event:")) event = line.slice(6).trim();
          else if (line.startsWith("data:")) data.push(line.slice(5).replace(/^ /, ""));
        }
        if (!data.length) continue;
        try {
          const parsed: unknown = JSON.parse(data.join("\n"));
          if (isRec(parsed)) yield { event, data: parsed };
        } catch {
          // Not JSON: not a frame this client understands.
        }
      }
    }
  } finally {
    reader.releaseLock();
  }
}

/** As the BFF's own refusal of a file declared too large (`file_too_large`). */
const fileTooLarge = () =>
  new RpcError({
    code: "REQUEST_TOO_LARGE",
    message: "This file is too large to open here.",
    details: { relayCode: "file_too_large" },
  });

/** An answer that is not the raster image it was asked for as: never shown, and asking again would not change it. */
const notAnImage = () => new ClientError("unexpected-answer", { code: "UNAVAILABLE", message: "This file is not an image Dewee shows." });

/**
 * A file answer's bytes, counted as they arrive. The BFF passes on exactly `MAX_FILE_BYTES` of a
 * file larger than that and then fails the download, as it never declares a file's length up
 * front: a download that fails once that many bytes arrived is a file too large to open here,
 * and one that fails earlier lost its connection. More bytes than `max` are never read.
 */
async function readFileBody(res: Response, signal: AbortSignal | undefined, max = MAX_FILE_BYTES): Promise<Uint8Array<ArrayBuffer>[]> {
  const parts: Uint8Array<ArrayBuffer>[] = [];
  if (!res.body) return parts;
  const reader = res.body.getReader();
  let size = 0;
  for (;;) {
    let read: ReadableStreamReadResult<Uint8Array<ArrayBuffer>>;
    try {
      read = await reader.read();
    } catch (error) {
      if (signal?.aborted) throw error;
      if (size >= max) throw fileTooLarge();
      throw new NoAnswerError({ code: "UNAVAILABLE", message: "Dewee is not reachable." });
    }
    if (read.done) return parts;
    size += read.value.byteLength;
    if (size > max) {
      void reader.cancel().catch(() => {});
      throw fileTooLarge();
    }
    parts.push(read.value);
  }
}

export class BffTransport implements Transport {
  readonly kind = "web" as const;
  private readonly states = new Emitter<ConnectionState>();
  private readonly agentEvents = new Emitter<unknown>();
  private readonly streams = new Set<AbortController>();
  private current: ConnectionState;

  constructor(
    private readonly client: BffClient,
    private readonly source: WorkspaceSource,
  ) {
    this.current = source.getSession().status === "signed-in" ? "connected" : "signed-out";
  }

  /** Stops reading every answer still streaming, and every upload still sending. */
  abortStreams(): void {
    for (const c of this.streams) c.abort();
    this.streams.clear();
  }

  /** Follows the session: called by the adapter before it notifies the app. */
  sessionChanged(signedIn: boolean): void {
    this.abortStreams();
    const next: ConnectionState = signedIn ? "connected" : "signed-out";
    if (next === this.current) return;
    this.current = next;
    this.states.emit(next);
  }

  state(): ConnectionState {
    return this.current;
  }

  onState(listener: (state: ConnectionState) => void): () => void {
    return this.states.on(listener);
  }

  subscribe(event: string, listener: (payload: unknown) => void): () => void {
    return event === "agent" ? this.agentEvents.on(listener) : () => {};
  }

  dispose(): void {
    this.sessionChanged(false);
    this.states.clear();
    this.agentEvents.clear();
  }

  /**
   * The open workspace's path. The workspace read is shared by every request waiting on it
   * and has its own deadline, so a caller's signal never cancels it.
   */
  private async workspacePath(fresh = false): Promise<string> {
    if (this.current !== "connected") throw new ClientError("sign-in", { code: "UNAUTHENTICATED", message: "Sign in to continue." });
    const ws = this.source.workspaceId() ?? (await this.source.ensureWorkspace?.(fresh)) ?? null;
    // Retryable: a workspace can open for this member at any time (one still being set up),
    // and a Retry press reads the list again past the BFF's short "none open" cache.
    if (!ws)
      throw new ClientError("no-workspace", {
        code: "NOT_FOUND",
        message: "No workspace is open.",
        retryable: true,
        details: { relayCode: "no_workspace" },
      });
    return `/bff/api/workspaces/${encodeURIComponent(ws)}`;
  }

  /**
   * The open workspace's capability read (`/capabilities`): what this sign-in may use there.
   * Advisory only; the capability map is built from it, and every route still re-checks. A
   * `fresh` read (a person's Try again) reads the workspace list past the BFF's short cache.
   */
  async readCapabilities(signal?: AbortSignal, fresh = false): Promise<unknown> {
    const res = await this.client.call("GET", `${await this.workspacePath(fresh)}/capabilities`, undefined, signal);
    // Decided by content type: a page (a body that is not JSON) says the route is missing. A JSON
    // body that does not parse (cut off) and an empty body are failed reads, never a missing route.
    const json = /^application\/json\b/i.test(res.headers.get("content-type") ?? "");
    const text = await res.text();
    const unexpected = (relayCode?: string) =>
      new ClientError("unexpected-answer", {
        code: "UNAVAILABLE",
        message: "The server gave an unexpected answer.",
        ...(relayCode ? { details: { relayCode } } : {}),
      });
    if (!text.trim()) throw unexpected();
    if (!json) throw unexpected("not_json");
    try {
      return JSON.parse(text) as unknown;
    } catch {
      throw unexpected();
    }
  }

  /**
   * Reads take the caller's `signal`, which cancels their `fetch`, and its `fresh` flag. A
   * side effect (send, stop) takes neither: once sent it cannot be withdrawn.
   */
  async request<T = unknown>(method: ClientMethod, raw?: unknown, options: RequestOptions = {}): Promise<T> {
    const p = params(raw);
    const { signal, fresh } = options;
    if (method.startsWith("collab.")) {
      const op = method.slice(7);
      if (!isRoomOperation(op) || !isRoomBody(op, raw)) throw invalid("Invalid room request.");
      const read = ["directory", "list", "get", "messages", "sync"].includes(op);
      return (await this.client.json(
        "POST",
        `${await this.workspacePath(fresh)}/rooms/${op}`,
        raw,
        read ? signal : undefined,
        read ? undefined : { once: true },
      )) as T;
    }
    switch (method) {
      case "agents.list":
        return mapAgents(await this.client.json("GET", `${await this.workspacePath(fresh)}/agents`, undefined, signal)) as T;
      case "sessions.list": {
        const offset = relayPosition(p.cursor, MAX_OFFSET) ?? 0;
        const query = `?limit=${SESSIONS_PAGE}${offset ? `&offset=${offset}` : ""}`;
        const raw = await this.client.json("GET", `${await this.workspacePath(fresh)}/sessions${query}`, undefined, signal);
        return mapSessionsPage(raw, offset, MAX_OFFSET) as T;
      }
      case "chat.history":
        return (await this.history(p, options)) as T;
      case "chat.send":
        return (await this.send(p, chatTurnOf(raw))) as T;
      case "chat.session.status": {
        // The relay answers `{running, run_id}`; `parseRunStatus` reads it as it comes.
        const segment = sessionKeySegment(p.sessionKey);
        if (!segment) throw invalid("A conversation is required.");
        return (await this.client.json("GET", `${await this.workspacePath(fresh)}/sessions/${segment}/status`, undefined, signal)) as T;
      }
      // The Usage screen: the chosen period's usage (this month unless the screen sends a range),
      // and its limits from the spend caps (an owner or admin read; anyone else gets the server's
      // refusal, which the screen explains). The period is checked before the workspace is read.
      case "usage.summary": {
        const query = new URLSearchParams({ ...usageSummaryQuery(raw) }).toString();
        const ws = await this.workspacePath(fresh);
        // The agent list only labels rows, under its own bound (`readUsageSummary`).
        return (await readUsageSummary(
          () => this.client.json("GET", `${ws}/usage?${query}`, undefined, signal),
          (labels) => this.client.json("GET", `${ws}/agents`, undefined, labels),
          signal,
        )) as T;
      }
      // A spend cap write: sent once, never again from here (the server has no key for it).
      case "usage.caps.create":
      case "usage.caps.update":
      case "usage.caps.delete": {
        const write = capWriteOf(method, raw);
        const caps = `${await this.workspacePath()}/usage/caps`;
        if (write.kind === "create") return (await this.client.json("POST", caps, write.policy)) as T;
        const url = `${caps}/${write.policyId}`;
        if (write.kind === "delete") return (await this.client.json("DELETE", url)) as T;
        return (await this.client.json("PATCH", url, write.policy)) as T;
      }
      // The workspace's Computer Use policy, for its owner or an admin. A change ends every live
      // grant and is sent once.
      case "computer.policy.get":
        return (await this.client.json("GET", `${await this.workspacePath(fresh)}/computer/policy`, undefined, signal)) as T;
      case "computer.policy.set": {
        const change = computerPolicyChangeOf(raw);
        return (await this.client.json("PUT", `${await this.workspacePath()}/computer/policy`, change)) as T;
      }
      case "quota.usage":
        return mapUsageCaps(await this.client.json("GET", `${await this.workspacePath(fresh)}/usage/caps`, undefined, signal)) as T;
      // The Knowledge screen: one page of documents, and one document with its (masked) text.
      // Params are checked before the workspace is read, as the relay would refuse them.
      case "knowledge.documents.list": {
        const query = knowledgeDocumentsSearch(knowledgeDocumentsQuery(raw));
        const path = `${await this.workspacePath(fresh)}/knowledge/documents?${query}`;
        return mapKnowledgeDocumentsPage(await this.client.json("GET", path, undefined, signal)) as T;
      }
      case "knowledge.documents.get": {
        const id = encodeURIComponent(knowledgeDocumentIdOf(raw));
        const path = `${await this.workspacePath(fresh)}/knowledge/documents/${id}`;
        return mapKnowledgeDocumentDetail(await this.client.json("GET", path, undefined, signal)) as T;
      }
      // Adding a document: a side effect under the person's key, never sent again from here.
      case "knowledge.documents.create": {
        const { body, idempotencyKey } = knowledgeCreateOf(raw);
        const path = `${await this.workspacePath()}/knowledge/documents`;
        return (await this.client.json("POST", path, body, undefined, { idempotencyKey })) as T;
      }
      // The Knowledge search: a read the relay takes as a POST, with the CSRF header of every
      // POST and the caller's signal. The body is checked first, as the relay would refuse it,
      // and it is sent once: a failed search is never sent again from here.
      case "knowledge.documents.search": {
        const body = knowledgeSearchOf(raw);
        const path = `${await this.workspacePath(fresh)}/knowledge/search`;
        return mapKnowledgeSearch(await this.client.json("POST", path, body, signal)) as T;
      }
      // The workspace search: a read the relay takes as a POST, with the CSRF header of every POST
      // and the caller's signal. The body is checked first, as the relay would refuse it, and it is
      // sent once: each search spends the person's search budget, so a failed one is never sent
      // again from here.
      case "search.query": {
        const body = workspaceSearchOf(raw);
        const path = `${await this.workspacePath(fresh)}/search`;
        return mapWorkspaceSearch(await this.client.json("POST", path, body, signal)) as T;
      }
      // The Audit log: one page of the activity feed under an outcome filter.
      case "activity.list": {
        const query = activitySearch(activityQuery(raw));
        const path = `${await this.workspacePath(fresh)}/activity?${query}`;
        return mapActivityPage(await this.client.json("GET", path, undefined, signal)) as T;
      }
      // The Connectors screen: the connector list, and the installed skills or packages.
      case "connectors.list":
        return mapConnectors(await this.client.json("GET", `${await this.workspacePath(fresh)}/connectors`, undefined, signal)) as T;
      // Reconnecting one connector: a side effect, so it takes no signal (once sent it cannot be
      // withdrawn) and goes with the CSRF header of every POST. The key is the person's one
      // action's, sent again only on that action's Try again; nothing here sends it again.
      case "connectors.reconnect": {
        const { connectorId, idempotencyKey } = connectorReconnectOf(raw);
        const path = `${await this.workspacePath()}/connectors/${encodeURIComponent(connectorId)}/reconnect`;
        return mapConnectorReconnect(await this.client.json("POST", path, {}, undefined, { idempotencyKey })) as T;
      }
      case "installed.list": {
        const kind = installedKindOf(raw);
        const path = `${await this.workspacePath(fresh)}/installed?kind=${kind}`;
        return mapInstalled(await this.client.json("GET", path, undefined, signal)) as T;
      }
      // The trace behind an Audit log row; the id is checked before anything is sent.
      case "activity.trace.get": {
        const id = traceIdOf(raw);
        const path = `${await this.workspacePath(fresh)}/traces/${id}`;
        return mapTraceDetail(await this.client.json("GET", path, undefined, signal)) as T;
      }
      // The work group. Approvals are read as this person may see them (`readApprovalsAs`): the
      // workspace's pending approvals for a decider, otherwise the ones they asked for, read only.
      case "exec.approval.list": {
        const ws = await this.workspacePath(fresh);
        const read = (scope: string) =>
          this.client.json("GET", `${ws}/approvals?scope=${scope}&status=pending&limit=${WORK_LIST_LIMIT}`, undefined, signal);
        return (await readApprovalsAs(read, mapApprovalList)) as T;
      }
      // This person's own approvals that are no longer waiting: always `scope=mine`, never the
      // workspace's, so a decider never reads another person's outcome or reason here. The pending
      // read (requests that ran out of time) is a full page, as the desktop host reads it.
      case "exec.approval.decided": {
        const ws = await this.workspacePath(fresh);
        const read = (status: string) =>
          this.client.json(
            "GET",
            `${ws}/approvals?scope=mine&status=${approvalStatusOf(status)}&limit=${status === "pending" ? WORK_LIST_LIMIT : DECIDED_APPROVALS_LIMIT}`,
            undefined,
            signal,
          );
        return (await readDecidedApprovals(read)) as T;
      }
      // A decision: a side effect, so it takes no signal and goes with the CSRF header of every
      // POST, under the key of the person's one confirmed action.
      case "exec.approval.approve":
      case "exec.approval.deny": {
        const kind = method === "exec.approval.approve" ? "approve" : "deny";
        const { approvalId, body, idempotencyKey } = approvalDecisionOf(kind, raw);
        const path = `${await this.workspacePath()}/approvals/${encodeURIComponent(approvalId)}/${kind}`;
        return mapApprovalDecision(kind, await this.client.json("POST", path, body, undefined, { idempotencyKey })) as T;
      }
      case "native_task.list": {
        const path = `${await this.workspacePath(fresh)}/tasks?mine=true&limit=${WORK_LIST_LIMIT}`;
        return mapNativeTaskList(await this.client.json("GET", path, undefined, signal)) as T;
      }
      case "native_task.get": {
        const path = `${await this.workspacePath(fresh)}/tasks/${workTaskIdOf(raw)}`;
        return mapNativeTaskOne(await this.client.json("GET", path, undefined, signal)) as T;
      }
      // Stopping the person's own task, and reviewing a team task: side effects like a decision,
      // so no signal, and the key of the person's one confirmation. The stop sends no reason.
      case "native_task.stop": {
        const { taskId, idempotencyKey } = taskStopOf(raw);
        const path = `${await this.workspacePath()}/tasks/${taskId}/stop`;
        return mapNativeTaskOne(await this.client.json("POST", path, {}, undefined, { idempotencyKey })) as T;
      }
      case "teams.tasks.approve":
      case "teams.tasks.reject": {
        const kind = method === "teams.tasks.approve" ? "approve" : "reject";
        const { teamId, taskId, body, idempotencyKey } = teamReviewOf(kind, raw);
        const path = `${await this.workspacePath()}/teams/${teamId}/tasks/${taskId}/${kind}`;
        return mapTeamReview(kind, await this.client.json("POST", path, body, undefined, { idempotencyKey }), teamId) as T;
      }
      case "teams.list":
        return mapWorkTeams(await this.client.json("GET", `${await this.workspacePath(fresh)}/teams`, undefined, signal)) as T;
      case "teams.tasks.list": {
        const team = workTeamIdOf(raw);
        const path = `${await this.workspacePath(fresh)}/teams/${team}/tasks?filter=all&limit=${WORK_LIST_LIMIT}`;
        return mapWorkTeamTasks(await this.client.json("GET", path, undefined, signal), team) as T;
      }
      case "teams.tasks.get": {
        const team = workTeamIdOf(raw);
        const path = `${await this.workspacePath(fresh)}/teams/${team}/tasks/${workTaskIdOf(raw)}`;
        return mapWorkTeamTask(await this.client.json("GET", path, undefined, signal), team) as T;
      }
      case "run.timeline.get": {
        const { runId, limit } = runTimelineOf(raw);
        const query = limit ? `?limit=${limit}` : "";
        const path = `${await this.workspacePath(fresh)}/runs/${encodeURIComponent(runId)}/timeline${query}`;
        return mapRunTimeline(await this.client.json("GET", path, undefined, signal)) as T;
      }
      // The person's own devices and the grants on them: two reads, and two revokes. A revoke is a
      // side effect: no signal, the CSRF header of every POST and the key of the person's one
      // confirmation. An unknown outcome is re-read by the screen, never sent again here.
      case "browser.device.list":
        return (await this.client.json("GET", `${await this.workspacePath(fresh)}/devices`, undefined, signal)) as T;
      case "devices.grants.list":
        return (await this.client.json("GET", `${await this.workspacePath(fresh)}/devices/grants`, undefined, signal)) as T;
      case "devices.revoke": {
        const { deviceId, idempotencyKey } = deviceRevokeOf(raw);
        const path = `${await this.workspacePath()}/devices/${deviceId}/revoke`;
        return (await this.client.json("POST", path, {}, undefined, { idempotencyKey })) as T;
      }
      case "devices.grants.revoke": {
        const { grantId, idempotencyKey } = deviceGrantRevokeOf(raw);
        const path = `${await this.workspacePath()}/devices/grants/${grantId}/revoke`;
        return (await this.client.json("POST", path, {}, undefined, { idempotencyKey })) as T;
      }
      // The DevBoxes this person may read and one box's recent tasks. Neither read wakes a box.
      case "devboxes.list":
        return (await this.client.json("GET", `${await this.workspacePath(fresh)}/devboxes`, undefined, signal)) as T;
      case "devboxes.tasks": {
        const id = devboxIdOf(raw);
        return (await this.client.json("GET", `${await this.workspacePath(fresh)}/devboxes/${id}/tasks`, undefined, signal)) as T;
      }
      // Waking a box, putting it to sleep or stopping it: a side effect sent once, so no signal. An
      // unknown outcome is re-read by the screen, never sent again here.
      case "devboxes.wake":
      case "devboxes.sleep":
      case "devboxes.stop": {
        const action = method === "devboxes.wake" ? "wake" : method === "devboxes.sleep" ? "sleep" : "stop";
        const { devboxId, body } = devboxActionOf(action, raw);
        const workspace = await beforeDevboxAction(async () => {
          if (this.client.accountChanged) throw accountChangedError();
          return this.workspacePath();
        });
        const path = `${workspace}/devboxes/${devboxId}/${action}`;
        return (await this.client.json("POST", path, body, undefined, { once: true })) as T;
      }
      // The setup cards of one conversation, and answering one: a side effect, so no signal. The
      // screen reads the list again after anything but a clear answer; nothing is sent again here.
      case "setup.actions.list": {
        const { sessionKey, status } = setupActionsOf(raw);
        const query = new URLSearchParams({ session_key: sessionKey, ...(status ? { status } : {}) });
        return (await this.client.json("GET", `${await this.workspacePath(fresh)}/actions?${query}`, undefined, signal)) as T;
      }
      case "setup.actions.respond": {
        const { actionId, response } = setupRespondOf(raw);
        return (await this.client.json("POST", `${await this.workspacePath()}/actions/${actionId}/respond`, { response })) as T;
      }
      // Creating an agent and changing its tool rules: a side effect under the key of the person's
      // one confirmed press, or a preview that changes nothing. Neither is sent again here.
      case "agents.create":
      case "agents.tools.write": {
        const { path, body, idempotencyKey } = agentChangeOf(method, raw);
        const url = `${await this.workspacePath()}/${path}`;
        return (await this.client.json("POST", url, body, undefined, { idempotencyKey })) as T;
      }
      // Interaction cases: the pending questions and approvals an agent asked this person, one
      // read per kind shown (a takeover is answered in the console), and one decision.
      case "interaction.list": {
        const ws = await this.workspacePath(fresh);
        const pages = await Promise.all(
          INTERACTION_LIST_READS.map((kind) =>
            this.client.json("GET", `${ws}/interactions?kind=${kind}&state=pending&limit=${INTERACTIONS_LIMIT}`, undefined, signal),
          ),
        );
        return mapInteractionPages(pages) as T;
      }
      case "interaction.get": {
        const path = `${await this.workspacePath(fresh)}/interactions/${interactionCaseIdOf(raw)}`;
        return mapInteractionOne(await this.client.json("GET", path, undefined, signal)) as T;
      }
      // A decision: a side effect, so it takes no signal and goes with the CSRF header of every
      // POST, under the key of the person's one confirmed decision. A refusal carries the case as
      // it stands (`interactionConflictCase`); an unknown outcome is re-read, never sent again.
      case "interaction.resolve": {
        const { caseId, body, idempotencyKey } = interactionResolveOf(raw);
        const path = `${await this.workspacePath()}/interactions/${caseId}/resolve`;
        return mapInteractionResolve(body.decision, await this.client.json("POST", path, body, undefined, { idempotencyKey })) as T;
      }
      case "chat.file.open":
        return (await this.openFile(raw, signal)) as T;
      case "chat.file.image":
        return (await this.readImage(raw, signal)) as T;
      case "chat.media.upload":
        return (await this.upload(raw, options)) as T;
      case "live.status":
      case "live.start":
      case "live.stop": {
        const body = liveBody(method, raw);
        if (!body) throw invalid("Invalid live session request.");
        const operation = method.slice(5);
        const result = await this.client.json(
          "POST",
          `${await this.workspacePath()}/live/${operation}`,
          body,
          method === "live.status" ? signal : undefined,
        );
        return parseLiveResponse(method, result) as T;
      }
      case "chat.abort": {
        if (!p.sessionKey) throw invalid("A conversation is required.");
        const body: Record<string, string> = { session_key: p.sessionKey };
        if (p.agentId && AGENT_KEY.test(p.agentId)) body.agent_key = p.agentId;
        return (await this.client.json("POST", `${await this.workspacePath()}/chat/abort`, body)) as T;
      }
      default:
        if (isSourcesMethod(method)) {
          // The shared rules build the relay path from checked parts; the BFF checks them again.
          const call = sourcesCall(method, raw);
          if (call.method === "GET")
            return (await this.client.json("GET", `${await this.workspacePath(fresh)}/${call.path}`, undefined, signal)) as T;
          return (await this.client.json(call.method, `${await this.workspacePath()}/${call.path}`, call.body)) as T;
        }
        throw new ClientError("not-on-web", { code: "METHOD_NOT_FOUND", message: "This is not available in Dewee Chat on the web yet." });
    }
  }

  /** One read of a conversation's history (`readHistory`), each relay read a BFF request. */
  private async history(p: Params, { signal, fresh }: RequestOptions): Promise<HistoryPage> {
    if (!p.sessionKey) throw invalid("A conversation is required.");
    const sessionKey = p.sessionKey;
    // Positions are checked before the workspace is read, as each read would refuse them.
    relayPosition(p.before);
    relayPosition(p.since);
    const path = `${await this.workspacePath(fresh)}/chat/history`;
    return readHistory({ before: p.before, since: p.since }, (cursor, limit) =>
      this.client.json("POST", path, { session_key: sessionKey, cursor, limit }, signal),
    );
  }

  /**
   * Opens a file an agent linked in this person's conversation: posts the conversation and the
   * path as written, and resolves with the file's bytes, the safe name to save it under and the
   * type the BFF served it as (passive, or `application/octet-stream`). Only in the workspace the
   * click happened in: after a switch the open is refused, never sent to the new workspace.
   * Nothing is cached; every open asks the server again.
   */
  private async openFile(raw: unknown, signal: AbortSignal | undefined): Promise<OpenedFile> {
    const params = chatFileOpenOf(raw);
    const res = await this.askForFile(params, signal);
    const parts = await readFileBody(res, signal);
    const mimeType = servedFileType(res.headers.get("content-type"));
    const filename = dispositionFileName(res.headers.get("content-disposition"), agentFileBaseName(params.path));
    return { blob: new Blob(parts, { type: mimeType }), filename, mimeType };
  }

  /**
   * An image an agent delivered, to show in the conversation: the same request as `openFile`, but
   * only a raster type is read, at most `MAX_IMAGE_BYTES` of it, and only bytes that are the type
   * the BFF served are handed on (`chatImageType`). Aborting `signal` ends the read.
   */
  private async readImage(raw: unknown, signal: AbortSignal | undefined): Promise<Blob> {
    const res = await this.askForFile(chatFileOpenOf(raw), signal);
    const served = res.headers.get("content-type");
    if (!mayBeChatImage({ name: "", mimeType: servedFileType(served) })) {
      void res.body?.cancel().catch(() => {});
      throw notAnImage();
    }
    const blob = new Blob(await readFileBody(res, signal, MAX_IMAGE_BYTES));
    const type = chatImageType(served, new Uint8Array(await blob.slice(0, 16).arrayBuffer()));
    if (!type) throw notAnImage();
    return blob.slice(0, blob.size, type);
  }

  /** Asks for a file by checked params, only while the workspace it belongs to is the open one. */
  private async askForFile(params: FileOpenParams, signal: AbortSignal | undefined): Promise<Response> {
    if (this.source.workspaceId() !== params.workspaceId)
      throw new ClientError("incomplete-request", {
        code: "INVALID_REQUEST",
        message: "This file belongs to another workspace.",
        details: { relayCode: FILE_OTHER_WORKSPACE },
      });
    return this.client.call("POST", `${await this.workspacePath()}/chat/files/open`, chatFileOpenBody(params), signal);
  }

  /**
   * Uploads one chat file and resolves with the server's reference to it. The caller's signal
   * stops it, as does the session changing; a stopped upload may still have been stored, and
   * its reference is then simply never used.
   */
  private async upload(raw: unknown, { signal, onProgress }: RequestOptions): Promise<MediaRef> {
    const upload = uploadOfParams(raw);
    if (!upload) throw invalid("A file of at most 10 MB is required.");
    const path = `${await this.workspacePath()}/chat/media`;
    const controller = new AbortController();
    const stop = () => controller.abort();
    if (signal?.aborted) stop();
    signal?.addEventListener("abort", stop, { once: true });
    this.streams.add(controller);
    try {
      const answer = await this.client.upload(path, upload.file, upload.fileName, { signal: controller.signal, onProgress });
      const ref = parseMediaRef(answer);
      if (!ref) throw new ClientError("unexpected-answer", { code: "UNAVAILABLE", message: "The server gave an unexpected answer." });
      return ref;
    } finally {
      signal?.removeEventListener("abort", stop);
      this.streams.delete(controller);
    }
  }

  /**
   * Sends a message and streams the answer on the `agent` channel. Resolves once the run
   * started (the message was accepted); fails when the server refused it before that.
   * Without `sessionKey` the turn starts a new conversation: the server makes its key and
   * names it in `chat.started`, and the answer carries it. A turn that hands over an answered
   * setup card names it and says nothing itself (`chatTurnOf`).
   */
  private async send(p: Params, turn: ReturnType<typeof chatTurnOf>): Promise<{ runId?: string; sessionKey?: string }> {
    if (!p.agentId || !AGENT_KEY.test(p.agentId)) throw invalid("A message and an agent are required.");
    if (p.media === null) throw invalid("The attached files are not valid.");
    const path = `${await this.workspacePath()}/chat/stream`;
    const controller = new AbortController();
    this.streams.add(controller);
    let res: Response;
    try {
      res = await this.client.call(
        "POST",
        path,
        {
          agent_key: p.agentId,
          ...(p.sessionKey ? { session_key: p.sessionKey } : {}),
          message: turn.message,
          ...(turn.setupActionId ? { setup_action_id: turn.setupActionId } : {}),
          ...(p.media ? { media: mediaWire(p.media) } : {}),
        },
        controller.signal,
      );
    } catch (error) {
      this.streams.delete(controller);
      throw error;
    }
    if (!res.body) {
      this.streams.delete(controller);
      throw new ClientError("unexpected-answer", { code: "UNAVAILABLE", message: "The server gave an unexpected answer." });
    }
    const frames = readFrames(res.body);
    // Without a key the turn starts a new conversation; its key is learnt from `chat.started`.
    const ctx: RelayTurn = { agentId: p.agentId, sessionKey: p.sessionKey ?? "" };
    // An aborted stream delivers nothing more, even frames already read: the page that
    // stopped it (signed out, or its account ended) must not show them.
    const pump = async (first?: RelayFrame) => {
      let ended = false;
      try {
        if (first && !controller.signal.aborted) ended = this.emit(first, ctx);
        while (!ended && !controller.signal.aborted) {
          const next = await frames.next();
          if (next.done || controller.signal.aborted) break;
          ended = this.emit(next.value, ctx);
        }
      } catch {
        // The connection dropped; reported below as an interrupted answer unless it was stopped here.
      } finally {
        this.streams.delete(controller);
        if (!ended && !controller.signal.aborted) {
          this.agentEvents.emit({ ...ctx, type: "run.failed", payload: { message: "The answer was interrupted.", interrupted: true } });
        }
      }
    };

    // Wait for the run to start: an error before it means the message was not accepted.
    let first: IteratorResult<RelayFrame>;
    try {
      first = await frames.next();
    } catch {
      this.streams.delete(controller);
      throw new ClientError("unreadable-answer", { code: "UNAVAILABLE", message: "The answer could not be read." });
    }
    if (first.done) {
      this.streams.delete(controller);
      throw new ClientError("closed-early", { code: "UNAVAILABLE", message: "The server closed the answer early." });
    }
    if (first.value.event === "chat.error") {
      this.streams.delete(controller);
      throw new RpcError(chatErrorShape(first.value.data));
    }
    // The first frame (`chat.started`) is applied synchronously here, so `ctx` already holds its keys.
    void pump(first.value);
    // A key the server made goes into a link: one outside the key rule leaves the turn's
    // outcome unknown rather than naming a conversation this app cannot open.
    if (!p.sessionKey && ctx.sessionKey && !isSessionKey(ctx.sessionKey)) {
      throw new ClientError("unexpected-answer", {
        code: "UNAVAILABLE",
        message: "The server named the new conversation in an unexpected way.",
      });
    }
    return { runId: ctx.runId, ...(ctx.sessionKey ? { sessionKey: ctx.sessionKey } : {}) };
  }

  /** Emits one frame; true when it ended the run. */
  private emit(frame: RelayFrame, ctx: RelayTurn): boolean {
    const { event, ended } = takeFrame(frame, ctx);
    if (event) this.agentEvents.emit(event);
    return ended;
  }
}
