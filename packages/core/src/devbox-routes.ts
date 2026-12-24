/**
 * The DevBox routes of the first-party client contract
 * (`/api/client/v1/workspaces/{id}/devboxes…`) under the one rule every host applies: the web
 * Worker and the clients here, the desktop host in Rust (`devboxes`, `devbox_tasks` in
 * `auth/session.rs`, the actions in `auth/devbox_control.rs`). This module has no imports, so the
 * Worker can apply the same rule without bundling the rest of the core package.
 *
 * The reads, both behind the `devbox` scope and the workspace's DevBox flag:
 * - `GET devboxes` answers `{devboxes: [{id, name, state, preset, revision?, can_control?}],
 *   truncated}`, at most 100, the boxes this person may read. The last two come only with the
 *   `devbox_control` scope and flag.
 * - `GET devboxes/{devbox_id}/tasks` answers `{tasks: [{id, runtime, state, created_at, started_at,
 *   finished_at}]}`, at most 50, newest first; never a prompt or an output.
 * Neither takes a query, and neither wakes a box. The upstream's read of one box answers the same
 * fields as its row in the list, so this client does not ask for it.
 *
 * The actions, behind the `devbox` and `devbox_control` scopes and their own flag:
 * - `POST devboxes/{devbox_id}/wake|sleep|stop` takes `{revision, interrupt_tasks?}` and answers
 *   `{devbox, checks_waiting?}`: 200 when it is done, 202 when a wake runs on in the background.
 *   It can take over a minute, so every host waits `DEVBOX_ACTION_TIMEOUT_MS` for it.
 * An action is sent once. No host sends one again after a refused token, a lost connection or an
 * answer it can't read; the person decides from the box's state as it is read again.
 */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** The state of a box as the server last knew it: opaque, sent back as it came. */
const REVISION = /^[A-Za-z0-9_-]{1,128}$/;
/** A state, size or runtime: a short identifier from a set that may grow, never free text. */
const IDENTIFIER = /^[a-z][a-z0-9_-]{0,31}$/;

/** The most rows the upstream puts in each list. */
export const DEVBOXES_MAX = 100;
export const DEVBOX_TASKS_MAX = 50;

/** A DevBox id: a UUID in any case, never trimmed. */
export function isDevboxId(v: unknown): v is string {
  return typeof v === "string" && UUID.test(v);
}

export function isDevboxRevision(v: unknown): v is string {
  return typeof v === "string" && REVISION.test(v);
}

const isRec = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * Whether a server check (`GET /api/client/v1/meta`) says the DevBox reads are served and the
 * `devbox` sign-in scope is known. A server that does not know a scope refuses the whole sign-in
 * naming it, so the hosts ask for `devbox` only when this holds: exactly `true`, nothing else.
 */
export function serverKnowsDevboxScope(meta: unknown): boolean {
  return isRec(meta) && isRec(meta.supports) && meta.supports.devbox === true;
}

/** The sign-in scope of the actions, which the server takes only together with `devbox`. */
export const DEVBOX_CONTROL_SCOPE = "devbox_control";

/**
 * Whether a server check says the actions are served and the `devbox_control` sign-in scope is
 * known. The server refuses that scope without `devbox`, so both have to be exactly `true`.
 */
export function serverKnowsDevboxControlScope(meta: unknown): boolean {
  return serverKnowsDevboxScope(meta) && isRec(meta) && isRec(meta.supports) && meta.supports.devbox_control === true;
}

export interface Devbox {
  id: string;
  name: string;
  /** `unprovisioned`, `provisioning`, `ready`, `sleeping`, `stopped`, `failed`, or one added later. */
  state: string;
  /** `small`, `medium`, `large`, `xlarge`, or one added later. */
  preset: string;
  /** What an action has to name. Left out unless this sign-in covers the actions. */
  revision?: string;
  /** Whether this person may wake, sleep and stop this box. Left out counts as no. */
  canControl?: boolean;
}

export interface DevboxList {
  devboxes: Devbox[];
  /** The person may read more boxes than the list holds. */
  truncated: boolean;
}

export interface DevboxTask {
  id: string;
  /** `claude`, `codex`, `pi`, or one added later. */
  runtime: string;
  /** `queued`, `running`, `succeeded`, `failed`, `cancelled`, `interrupted`, or one added later. */
  state: string;
  createdAt: Date;
  /** Null until the task starts. */
  startedAt: Date | null;
  /** Null until the task ends. */
  finishedAt: Date | null;
}

const identifier = (v: unknown): v is string => typeof v === "string" && IDENTIFIER.test(v);

function parseDevbox(raw: unknown): Devbox | undefined {
  if (!isRec(raw)) return undefined;
  const { id, name, state, preset } = raw;
  const { revision, can_control: canControl } = raw;
  if (!isDevboxId(id) || typeof name !== "string" || !identifier(state) || !identifier(preset)) return undefined;
  if (revision !== undefined && !isDevboxRevision(revision)) return undefined;
  if (canControl !== undefined && typeof canControl !== "boolean") return undefined;
  return { id, name, state, preset, ...(revision === undefined ? {} : { revision }), ...(canControl === undefined ? {} : { canControl }) };
}

const RFC3339 = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/i;

function time(raw: unknown): Date | undefined {
  if (typeof raw !== "string" || !RFC3339.test(raw)) return undefined;
  const at = new Date(raw);
  return Number.isNaN(at.getTime()) ? undefined : at;
}

const timeOrNull = (raw: unknown): Date | null | undefined => (raw === null ? null : time(raw));

function parseTask(raw: unknown): DevboxTask | undefined {
  if (!isRec(raw)) return undefined;
  const { id, runtime, state } = raw;
  const createdAt = time(raw.created_at);
  const startedAt = timeOrNull(raw.started_at);
  const finishedAt = timeOrNull(raw.finished_at);
  if (typeof id !== "string" || !id || !identifier(runtime) || !identifier(state)) return undefined;
  if (!createdAt || startedAt === undefined || finishedAt === undefined) return undefined;
  return { id, runtime, state, createdAt, startedAt, finishedAt };
}

/** Every row read, or undefined when the list is too long or one row breaks the contract. */
function rows<T>(raw: unknown, max: number, parse: (row: unknown) => T | undefined): T[] | undefined {
  if (!Array.isArray(raw) || raw.length > max) return undefined;
  const read = raw.map(parse);
  return read.some((row) => row === undefined) ? undefined : (read as T[]);
}

/**
 * The DevBox list as the contract shapes it, or undefined for anything else: a partly read list
 * would pass for a complete one. A state or size this client does not know is kept as it is.
 */
export function parseDevboxList(raw: unknown): DevboxList | undefined {
  if (!isRec(raw) || typeof raw.truncated !== "boolean") return undefined;
  const devboxes = rows(raw.devboxes, DEVBOXES_MAX, parseDevbox);
  return devboxes && { devboxes, truncated: raw.truncated };
}

/** One DevBox's recent tasks as the contract shapes them, or undefined for anything else. */
export function parseDevboxTasks(raw: unknown): DevboxTask[] | undefined {
  return isRec(raw) ? rows(raw.tasks, DEVBOX_TASKS_MAX, parseTask) : undefined;
}

/** What a person can ask of a box. */
export type DevboxAction = "wake" | "sleep" | "stop";
const ACTIONS: ReadonlySet<unknown> = new Set<DevboxAction>(["wake", "sleep", "stop"]);

export function isDevboxAction(v: unknown): v is DevboxAction {
  return ACTIONS.has(v);
}

/** The largest action body, in bytes, as the upstream takes it. */
export const DEVBOX_ACTION_BODY_MAX = 1024;
/** The largest refusal of an action a host reads, in bytes. */
export const DEVBOX_REFUSAL_MAX = 16 * 1024;
/**
 * How long a host waits for an action's answer, in milliseconds. The server itself waits up to 90
 * seconds and then says the result is not known, so a host gives up later than that.
 */
export const DEVBOX_ACTION_TIMEOUT_MS = 110_000;

/** The relay code of a server that could not reach or use the DevBox; `details.reason` says more. */
export const DEVBOX_RUNTIME_UNAVAILABLE = "runtime_unavailable";
/** The reason for "it may or may not have happened". A host also gives it when no usable answer came. */
export const DEVBOX_RESULT_UNKNOWN = "devbox_result_unknown";
/** The reasons a host passes on beside `runtime_unavailable`. Without one of them the result is not known. */
export const DEVBOX_UNAVAILABLE_REASONS: ReadonlySet<string> = new Set(["devbox_unavailable", DEVBOX_RESULT_UNKNOWN]);
/**
 * A host's own code: the server refused the action because the access token had ended. The host got
 * a new one and did not send the action again, so the person can press the button once more.
 */
export const DEVBOX_NOT_REPEATED = "devbox_not_repeated";
/** A host's own code: the action never left the host, so nothing happened. */
export const DEVBOX_NOT_SENT = "not_sent";
/**
 * A host's own code: the server refused the action because the access token had ended, and the host
 * could not get a new one for the same account. The action was not carried out and not sent again.
 */
export const DEVBOX_NOT_DONE = "devbox_not_done";

export interface DevboxActionBody {
  revision: string;
  interrupt_tasks?: true;
}

/**
 * An action's body, built again from its two known fields, or undefined when it is not one. Only
 * sleep and stop can interrupt tasks, and only `true` says so.
 */
export function devboxActionBody(action: DevboxAction, raw: unknown): DevboxActionBody | undefined {
  if (!isRec(raw) || !isDevboxRevision(raw.revision)) return undefined;
  if (Object.keys(raw).some((key) => key !== "revision" && key !== "interrupt_tasks")) return undefined;
  if (raw.interrupt_tasks === undefined) return { revision: raw.revision };
  if (raw.interrupt_tasks !== true || action === "wake") return undefined;
  return { revision: raw.revision, interrupt_tasks: true };
}

export interface DevboxActionResult {
  devbox: Devbox;
  /** Finished work on the box still waits for its checks, which run once the box is awake. */
  checksWaiting: boolean;
}

/** An action's answer about the box it was sent for, or undefined for anything else. */
export function parseDevboxActionResult(raw: unknown, devboxId: string): DevboxActionResult | undefined {
  if (!isRec(raw)) return undefined;
  const devbox = parseDevbox(raw.devbox);
  if (!devbox || devbox.id.toLowerCase() !== devboxId.toLowerCase()) return undefined;
  if (raw.checks_waiting !== undefined && typeof raw.checks_waiting !== "boolean") return undefined;
  return { devbox, checksWaiting: raw.checks_waiting === true };
}
