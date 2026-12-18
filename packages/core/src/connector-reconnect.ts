/**
 * The connector reconnect (`POST /api/client/v1/workspaces/{id}/connectors/{connector_id}/reconnect`)
 * under the one rule every host applies: the web Worker and the clients here, the desktop host in
 * Rust (`connector_reconnect` checks the key as a UUID, `reconnect_handoff` the answer). This module has no imports, so the Worker can
 * apply the same rule without bundling the rest of the core package.
 *
 * The upstream takes no fields (an empty body or `{}`, at most 1 KiB) and a required
 * `Idempotency-Key` header, and answers `{handoff_url, expires_at}`: a link to the Dewee console
 * page where a workspace owner or admin authorizes the MCP server again. It starts no OAuth flow
 * and returns no token. A replay of the same key, from the same client and person, for the same
 * connector in the same workspace, within the answer's life (10 minutes) answers the same link
 * without a second audit row, so a person's Try again with the same key is safe.
 *
 * The upstream builds the link from its configured public app URL (`DEWEE_APP_PUBLIC_URL`), never
 * from the request's host, and advertises that URL's origin as `console_origin` in its server check
 * (`GET /api/client/v1/meta`, read with no credential; `null` when unset or not https). Both hosts
 * accept a link on the origin this account signed in to (the sign-in issuer) or exactly on that
 * advertised console origin, and read the server check only for a well-formed link off the sign-in
 * origin (`needsConsoleOrigin`). A `null`, absent or malformed `console_origin` (an older server,
 * whose check is missing or a page) leaves the sign-in origin as the only one accepted, so a link
 * anywhere else fails closed as `handoff_refused` and is never opened. A server check that got no
 * usable answer (no answer, a timeout, a server failure, a body that cannot be read) opens nothing
 * either, but is an unknown outcome, so the person may try again under the same key.
 */

/**
 * The key one reconnect action is sent under: a UUID in any case, never trimmed. This client
 * makes one when the person confirms and sends it again only on that action's Try again. The
 * upstream takes any 1 to 128 printable ASCII characters; both hosts take only a UUID.
 */
export const RECONNECT_KEY = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The upstream's largest reconnect request body, in bytes. */
export const RECONNECT_BODY_MAX = 1024;

/** The longest `expires_at` passed on; the upstream sends an ISO 8601 time of 24 characters. */
export const RECONNECT_EXPIRY_MAX = 64;

/** A reconnect answer as it is passed on: the two fields the upstream sends, and nothing else. */
export interface ReconnectHandoff {
  handoff_url: string;
  expires_at: string;
}

// biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are exactly what this refuses
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;

/** The port a URL is reached on: its own, or its scheme's default. */
function portOf(url: URL): string {
  if (url.port) return url.port;
  return url.protocol === "https:" ? "443" : url.protocol === "http:" ? "80" : "";
}

/**
 * The console origin a server check (`GET /api/client/v1/meta`) advertises, or null. It must be a
 * string that is exactly an https origin as the URL standard writes it: no user info, path, query
 * or fragment (so a trailing slash, a default port written out or an upper-case host is refused
 * too). Any other value, an answer without the field (an older server) and an answer that is not an
 * object are null: the server advertises none.
 */
export function consoleOriginOf(meta: unknown): string | null {
  if (typeof meta !== "object" || meta === null || Array.isArray(meta)) return null;
  const raw = (meta as Record<string, unknown>).console_origin;
  if (typeof raw !== "string") return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || url.username || url.password) return null;
  return url.origin === raw ? raw : null;
}

/**
 * The reconnect answer to pass on, built again from its two fields, or null when it is not one
 * this client opens. `handoff_url` must be an absolute https URL with no user info whose host
 * and port are those of `server`, the server the client API was called on (outside tests that
 * server is always https, so this is its exact origin), or whose origin is exactly `meta`'s
 * console origin (`consoleOriginOf`; the server check's answer, omitted when it was not read).
 * `expires_at` must be a string of 1 to 64 characters with no control character. Any other field
 * is dropped.
 */
export function reconnectHandoff(input: unknown, server: string, meta?: unknown): ReconnectHandoff | null {
  if (typeof input !== "object" || input === null || Array.isArray(input)) return null;
  const body = input as Record<string, unknown>;
  const raw = body.handoff_url;
  const expires = body.expires_at;
  if (typeof raw !== "string" || typeof expires !== "string") return null;
  if (!expires || expires.length > RECONNECT_EXPIRY_MAX || CONTROL.test(expires)) return null;
  let link: URL;
  let origin: URL;
  try {
    link = new URL(raw);
    origin = new URL(server);
  } catch {
    return null;
  }
  if (link.protocol !== "https:" || link.username || link.password) return null;
  const onServer = link.hostname === origin.hostname && portOf(link) === portOf(origin);
  if (!onServer && link.origin !== consoleOriginOf(meta)) return null;
  return { handoff_url: link.href, expires_at: expires };
}

/**
 * Whether the server check decides this reconnect answer: it is refused on `server` alone, and
 * would be passed on if the server advertised its link's origin as the console origin. So a host
 * reads the server check only for a well-formed answer whose link is off the sign-in origin, never
 * for one any console origin would still refuse (http, user info, a malformed expiry).
 */
export function needsConsoleOrigin(input: unknown, server: string): boolean {
  if (reconnectHandoff(input, server) !== null) return false;
  const raw = typeof input === "object" && input !== null ? (input as Record<string, unknown>).handoff_url : undefined;
  if (typeof raw !== "string") return false;
  let origin: string;
  try {
    origin = new URL(raw).origin;
  } catch {
    return false;
  }
  return reconnectHandoff(input, server, { console_origin: origin }) !== null;
}
