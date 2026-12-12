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
 * from the request's host, and this client has no way to learn that URL. Both hosts therefore
 * accept only a link on the origin this account signed in to (the sign-in issuer). On Dewee Cloud
 * and staging the two are the same origin, so the rule holds. On a self-hosted install whose
 * public app URL is another host than the one the client signs in to (an alias), every reconnect
 * fails closed as `handoff_refused`: the link is never opened, by design, until the server
 * advertises its canonical app origin.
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
 * The reconnect answer to pass on, built again from its two fields, or null when it is not one
 * this client opens. `handoff_url` must be an absolute https URL with no user info whose host
 * and port are those of `server`, the server the client API was called on (outside tests that
 * server is always https, so this is its exact origin). `expires_at` must be a string of 1 to 64
 * characters with no control character. Any other field is dropped.
 */
export function reconnectHandoff(input: unknown, server: string): ReconnectHandoff | null {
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
  if (link.hostname !== origin.hostname || portOf(link) !== portOf(origin)) return null;
  return { handoff_url: link.href, expires_at: expires };
}
