/**
 * Dewee Gateway WebSocket RPC v3 frame shapes, as consumed by this client.
 * The Gateway is authoritative; these types describe only what the client reads.
 */
export const PROTOCOL_VERSION = 3;

export interface RequestFrame<P = unknown> {
  type: "req";
  id: string;
  method: string;
  params?: P;
}

export interface ErrorShape {
  code: string;
  message: string;
  details?: unknown;
  /**
   * Present only when the Gateway sent it; the Gateway omits it unless it is true.
   * Relays pass it through only when the Gateway sent it, and never fill in a default
   * false: an explicit false overrides the retryable default of kinds such as
   * `unavailable` and `rate-limited` (see `RpcError` and `classifyError`).
   */
  retryable?: boolean;
  retryAfterMs?: number;
}

export interface ResponseFrame<T = unknown> {
  type: "res";
  id: string;
  ok: boolean;
  payload?: T;
  error?: ErrorShape;
}

export interface EventFrame<T = unknown> {
  type: "event";
  event: string;
  payload?: T;
  seq?: number;
  stateVersion?: number;
}

export type Frame = RequestFrame | ResponseFrame | EventFrame;

/**
 * Methods the client UI may call. Both credential-holding relays (desktop Rust host
 * and web BFF) are meant to enforce this same allowlist; anything else is refused
 * before it reaches the Gateway. Credential-bearing `connect` is never callable from
 * the UI.
 *
 * PROPOSAL: this list is the client's request, not a verified contract. It becomes
 * authoritative only once the upstream first-party client contract (an upstream request)
 * lands, and the relays do not exist yet; until then the Gateway's own scope and
 * ACL checks are the only enforcement.
 */
export const CLIENT_METHODS = [
  "collab.directory",
  "collab.list",
  "collab.create",
  "collab.dm",
  "collab.get",
  "collab.add_member",
  "collab.remove_member",
  "collab.history",
  "collab.defaults",
  "collab.add_agent",
  "collab.remove_agent",
  "collab.messages",
  "collab.send",
  "collab.sync",
  "collab.accept",
  "collab.read",
  "collab.update",
  "agents.list",
  "agent.identity.get",
  "sessions.list",
  "sessions.preview",
  "sessions.patch",
  "chat.send",
  "chat.media.upload",
  // PROPOSAL (client method name): open a file an agent linked in this person's own
  // conversation (`POST …/chat/files/open`). Takes `{workspaceId, sessionKey, path}` (see
  // `chatFileOpenOf`); a host answers the file, never a link to it.
  "chat.file.open",
  // PROPOSAL (client method name): the same file, over the same route and params, when it is a
  // raster image to show in the conversation. A host answers a `Blob` of at most
  // `MAX_IMAGE_BYTES` whose bytes are the type it names (`chatImageType`), and saves nothing.
  "chat.file.image",
  "chat.history",
  "chat.abort",
  "live.status",
  "live.start",
  "live.stop",
  "chat.session.status",
  "chat.feedback",
  "tenants.mine",
  "exec.approval.list",
  // PROPOSAL (client method name): this person's own approvals that are no longer waiting
  // (approved, denied or expired), read only as theirs (`scope=mine`). Takes nothing and answers
  // `{decided}` (see `readDecidedApprovals`).
  "exec.approval.decided",
  "exec.approval.approve",
  "exec.approval.deny",
  "teams.list",
  "teams.get",
  "teams.tasks.list",
  "teams.tasks.get",
  // Deciding a team task in review: `{teamId, taskId, comment?, idempotencyKey}` to approve and
  // `reason?` in place of `comment?` to reject (see `teamReviewOf`). Both answer `{reviewed, task}`.
  "teams.tasks.approve",
  "teams.tasks.reject",
  "native_task.list",
  "native_task.get",
  // Stops the person's own running task: `{taskId, idempotencyKey}`, never a reason (see `taskStopOf`).
  "native_task.stop",
  "skills.list",
  "usage.summary",
  "quota.usage",
  // PROPOSAL (client method names): the spend cap writes of the open workspace (`…/usage/caps`).
  // `usage.caps.create` takes `{policy}`, `usage.caps.update` `{policyId, policy}` and
  // `usage.caps.delete` `{policyId}` (see `capWriteOf`). Each is sent once: the server has no
  // idempotency key for them.
  "usage.caps.create",
  "usage.caps.update",
  "usage.caps.delete",
  "browser.device.list",
  // Revoking one of the person's devices (`POST .../devices/{id}/revoke`), the grants on those
  // devices (`GET .../devices/grants`) and revoking one grant (`POST .../devices/grants/{id}/revoke`):
  // served routes under this client's own method names. Revoke params are `{deviceId | grantId,
  // idempotencyKey}`; a host sends `idempotencyKey` as the `Idempotency-Key` header.
  "devices.revoke",
  "devices.grants.list",
  "devices.grants.revoke",
  // The open workspace's Computer Use policy (`GET` and `PUT …/computer/policy`), for its owner or
  // an admin, under this client's own method names. `computer.policy.get` takes nothing;
  // `computer.policy.set` takes `{change}` (see `computerPolicyChangeOf`). Both answer the policy
  // (`parseComputerPolicy`). A change ends every live grant, so it is sent once.
  "computer.policy.get",
  "computer.policy.set",
  // The DevBoxes this person may read (`GET .../devboxes`, takes nothing) and the recent tasks of one
  // (`GET .../devboxes/{id}/tasks`, takes `{devboxId}`): served routes under this client's own method
  // names. Both answer the server's JSON unchanged (`devbox-routes.ts` reads it); neither wakes a box.
  "devboxes.list",
  "devboxes.tasks",
  // Waking a DevBox, putting it to sleep and stopping it (`POST .../devboxes/{id}/wake|sleep|stop`),
  // under this client's own method names. Each takes `{devboxId, revision}`, and sleep and stop also
  // `interruptTasks: true` once the person agreed to it (see `devboxActionOf`). They answer the
  // server's JSON unchanged (`parseDevboxActionResult`) and are sent once, never again on their own.
  "devboxes.wake",
  "devboxes.sleep",
  "devboxes.stop",
  // The setup cards of one conversation and answering one (`GET .../actions`, `POST
  // .../actions/{id}/respond`): served routes under this client's own method names. The list takes
  // `{sessionKey, status?: "pending" | "resolved"}` (see `setupActionsOf`), the answer `{actionId, response}`
  // (see `setupRespondOf`). Handing an answer over to the agent is `chat.send` with `setupActionId`.
  "setup.actions.list",
  "setup.actions.respond",
  // Creating an agent and changing its tool rules (`POST .../agents`, `POST
  // .../agents/{agent}/tools`), under this client's own method names. `agents.create` takes `{body,
  // idempotencyKey}`, `agents.tools.write` `{agentId, body, idempotencyKey}` (see
  // `agentChangeOf`). Both answer the server's JSON unchanged: the result, or `{approval}` while a
  // person has not decided. A preview (`validate_only`) changes nothing.
  "agents.create",
  "agents.tools.write",
  "run.timeline.get",
  // PROPOSAL (client method names): the interaction cases of the open workspace, the questions
  // and approvals an agent asked a person (`…/interactions`). `interaction.list` takes nothing and
  // answers `{cases, more}` (see `mapInteractionPages`); `interaction.get` takes `{caseId}` and
  // answers `{case}`; `interaction.resolve` takes `{caseId, decision, expectedActionHash,
  // response?, idempotencyKey}` (see `interactionResolveOf`) and answers `{resolved, case}`. A host
  // sends `idempotencyKey` as the `Idempotency-Key` header.
  "interaction.list",
  "interaction.get",
  "interaction.resolve",
  // Connected sources (Google sign-in handoff and the source-agnostic typed reads): see `sources.ts`.
  "sources.bindings.list",
  "sources.events.list",
  "sources.rows.read",
  "connectors.google.status",
  "connectors.google.connect",
  "connectors.google.confirm",
  "connectors.google.cancel",
  "connectors.google.disconnect",
  "connectors.google.sheets.pick",
  "connectors.google.sheets.pick.status",
  // PROPOSAL (client method names): the Knowledge Base reads of the open workspace, both
  // served by the client relay. `knowledge.documents.list` takes `{filter?, cursor?}` (see
  // `knowledgeDocumentsQuery`), `knowledge.documents.get` takes `{documentId}`.
  "knowledge.documents.list",
  "knowledge.documents.get",
  // PROPOSAL (client method name): the Knowledge Base search of the open workspace, served by
  // the client relay as a POST read. Takes `{query, limit?}` (see `knowledgeSearchOf`) and
  // answers `{results: [{document, score?}]}`.
  "knowledge.documents.search",
  // PROPOSAL (client method name): add one text document (`POST …/knowledge/documents`). Takes
  // `{agentId, title, content, scope, idempotencyKey}` (see `knowledgeCreateOf`) and answers the
  // server's `{document}`. A host sends `idempotencyKey` as the `Idempotency-Key` header.
  "knowledge.documents.create",
  // PROPOSAL (client method name, after the upstream operation of the same name): the workspace
  // search of the open workspace across knowledge, the person's own tasks, team tasks and agents,
  // served by the client relay as a POST read. Takes `{q, scopes?, limit?, cursor?}` (see
  // `workspaceSearchOf`) and answers `{sections}` (see `mapWorkspaceSearch`).
  "search.query",
  // PROPOSAL (client method names): the activity and connectors reads of the open workspace,
  // served by the client relay. `activity.list` takes `{outcome?, cursor?}` (see
  // `activityQuery`), `connectors.list` takes nothing, `installed.list` takes `{kind}`
  // (`skill` or `package`, see `installedKindOf`).
  "activity.list",
  "connectors.list",
  "installed.list",
  // PROPOSAL (client method name): the reconnect of one connector, served by the client relay
  // as a POST with an `Idempotency-Key` (a side effect: it writes an audit row, once per key).
  // Takes `{connectorId, idempotencyKey}`: an `mcp_`/`channel_` id and a UUID the app makes when
  // the person confirms, both never trimmed (see `connectorReconnectOf`). Answers
  // `{handoffUrl, expiresAt}`, the Dewee console page where an owner or admin authorizes the MCP
  // server again, only once each host checked the link is https on the signed-in server's origin
  // or on the console origin it advertises (`reconnectHandoff`, else relay code
  // `handoff_refused`); a link the mapping will not pass on
  // is `{linkRefused: true}`, and an answer without both strings is `{}` (see
  // `mapConnectorReconnect`). Never retried automatically; a person's Try again reuses the key.
  "connectors.reconnect",
  // PROPOSAL (client method name): the trace behind an Audit log row, served by the client
  // relay under the activity group. Takes `{traceId}`, a UUID (see `traceIdOf`).
  "activity.trace.get",
] as const;

export type ClientMethod = (typeof CLIENT_METHODS)[number];

const allowed = new Set<string>(CLIENT_METHODS);
export function isClientMethod(method: string): method is ClientMethod {
  return allowed.has(method);
}

/** Streaming run events delivered on the `agent` event channel. */
export type AgentEventType =
  | "run.started"
  | "run.completed"
  | "run.failed"
  | "run.cancelled"
  | "run.retrying"
  | "chunk"
  | "thinking"
  | "tool.call"
  | "tool.result"
  | "block.reply"
  | "activity"
  | "message";

export interface AgentEvent {
  type: AgentEventType;
  runId?: string;
  agentId?: string;
  sessionKey?: string;
  payload?: { content?: string; id?: string; name?: string; arguments?: unknown; [k: string]: unknown };
}
