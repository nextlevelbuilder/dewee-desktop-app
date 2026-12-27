/**
 * The DevBox reads of the first-party client contract
 * (`/api/client/v1/workspaces/{id}/devboxes…`) under the one rule every host applies: the web
 * Worker and the clients here, the desktop host in Rust (`devboxes`, `devbox_tasks` in
 * `auth/session.rs`). This module has no imports, so the Worker can apply the same rule without
 * bundling the rest of the core package.
 *
 * Served upstream, both behind the `devbox` scope and the workspace's DevBox flag:
 * - `GET devboxes` answers `{devboxes: [{id, name, state, preset}], truncated}`, at most 100, the
 *   boxes this person may read.
 * - `GET devboxes/{devbox_id}/tasks` answers `{tasks: [{id, runtime, state, created_at, started_at,
 *   finished_at}]}`, at most 50, newest first; never a prompt or an output.
 * Neither takes a query, and neither wakes a box. The upstream's read of one box answers the same
 * four fields as its row in the list, so this client does not ask for it.
 */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** A state, size or runtime: a short identifier from a set that may grow, never free text. */
const IDENTIFIER = /^[a-z][a-z0-9_-]{0,31}$/;

/** The most rows the upstream puts in each list. */
export const DEVBOXES_MAX = 100;
export const DEVBOX_TASKS_MAX = 50;

/** A DevBox id: a UUID in any case, never trimmed. */
export function isDevboxId(v: unknown): v is string {
  return typeof v === "string" && UUID.test(v);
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

export interface Devbox {
  id: string;
  name: string;
  /** `unprovisioned`, `provisioning`, `ready`, `sleeping`, `stopped`, `failed`, or one added later. */
  state: string;
  /** `small`, `medium`, `large`, `xlarge`, or one added later. */
  preset: string;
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
  if (!isDevboxId(id) || typeof name !== "string" || !identifier(state) || !identifier(preset)) return undefined;
  return { id, name, state, preset };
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
