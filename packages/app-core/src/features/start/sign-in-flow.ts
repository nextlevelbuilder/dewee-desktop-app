/**
 * Pure sign-in state machine shared by every sign-in implementation (demo today;
 * desktop loopback PKCE and web BFF when the server supports them). It holds no
 * credentials: an adapter performs the handoff and returns only display identity.
 */

export const DEWEE_CLOUD_ORIGIN = "https://dewee.sh";

export type ServerChoice = { kind: "cloud" } | { kind: "self-hosted"; address: string };

export type AddressResult = { ok: true; origin: string; host: string } | { ok: false; reason: "empty" | "not-https" | "invalid" };

/**
 * Normalise a typed server address to an https origin. A missing scheme means
 * https; plain http, embedded credentials and non-web schemes are refused, and any
 * path, query or fragment is dropped (the client never builds sign-in URLs itself).
 */
export function parseServerAddress(input: string): AddressResult {
  const raw = input.trim();
  if (!raw) return { ok: false, reason: "empty" };
  // "host:port" is not a scheme; "scheme://" and opaque schemes such as javascript: are.
  const hasScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw) || /^(javascript|data|file|mailto|vbscript|blob|about):/i.test(raw);
  if (hasScheme && !/^https:\/\//i.test(raw)) return { ok: false, reason: "not-https" };
  let url: URL;
  try {
    url = new URL(hasScheme ? raw : `https://${raw}`);
  } catch {
    return { ok: false, reason: "invalid" };
  }
  if (url.protocol !== "https:" || url.username || url.password || !url.hostname || url.hostname.includes(" ")) {
    return { ok: false, reason: url.protocol !== "https:" ? "not-https" : "invalid" };
  }
  return { ok: true, origin: url.origin, host: url.host };
}

const RETURN_BASE = "https://return.invalid";

/**
 * The in-app page to return to after sign-in, from untrusted navigation state.
 * Accepts only an app path with a single leading "/": rejects "//" (another host),
 * schemes, backslashes, control characters and anything that resolves off the app.
 * `/login` itself is refused so sign-in never returns to sign-in. Null means Home.
 */
export function safeReturnPath(value: unknown): string | null {
  if (typeof value !== "string" || value.length > 2048) return null;
  if (!value.startsWith("/") || value.startsWith("//")) return null;
  // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what this rejects.
  if (/[\\\u0000-\u001f\u007f]/.test(value)) return null;
  let url: URL;
  try {
    url = new URL(value, RETURN_BASE);
  } catch {
    return null;
  }
  if (url.origin !== RETURN_BASE || url.pathname === "/login") return null;
  return `${url.pathname}${url.search}${url.hash}`;
}

export function resolveServer(choice: ServerChoice): AddressResult {
  return choice.kind === "cloud" ? parseServerAddress(DEWEE_CLOUD_ORIGIN) : parseServerAddress(choice.address);
}

/** What discovery tells us about a server. Only display facts, no secrets. */
export interface ServerInfo {
  origin: string;
  host: string;
  kind: ServerChoice["kind"];
  version: string;
  /** Oldest server version this app supports, as the adapter reports it. */
  requiredVersion: string;
  compatible: boolean;
  signInMethod: string;
  /** True when the certificate chains to a private CA rather than a public one. */
  privateCa: boolean;
  fingerprint?: string;
}

/** Display identity returned after a completed sign-in. Never a token. */
export interface SignedInAccount {
  id: string;
  user: { id: string; name: string };
  workspace: { id: string; name: string; region?: string } | null;
  server: ServerChoice["kind"];
  /** Region for Dewee Cloud, host for a self-hosted server. */
  where: string;
}

export type SignInError = "invalid-address" | "not-https" | "unreachable" | "unsupported-version" | "expired" | "denied" | "failed";

/** Typed failure an adapter throws so the UI can explain it and offer the right next step. */
export class SignInFailure extends Error {
  readonly reason: SignInError;
  constructor(reason: SignInError) {
    super(reason);
    this.name = "SignInFailure";
    this.reason = reason;
  }
}

export type SignInStatus = "unavailable" | "idle" | "checking" | "ready" | "starting" | "waiting-browser" | "error" | "done";

export interface SignInState {
  status: SignInStatus;
  server: ServerInfo | null;
  /** Epoch ms when the browser handoff link expires (waiting-browser only). */
  expiresAt: number | null;
  error: SignInError | null;
  /** The last attempt was cancelled by the user; nothing was saved. */
  cancelled: boolean;
  account: SignedInAccount | null;
}

export type SignInEvent =
  | { type: "check" }
  | { type: "found"; server: ServerInfo }
  | { type: "start" }
  | { type: "waiting"; expiresAt: number }
  | { type: "done"; account: SignedInAccount }
  | { type: "fail"; error: SignInError }
  | { type: "cancel" }
  | { type: "expire" }
  | { type: "reset" };

export function initialSignInState(available: boolean): SignInState {
  return { status: available ? "idle" : "unavailable", server: null, expiresAt: null, error: null, cancelled: false, account: null };
}

export function signInReducer(state: SignInState, event: SignInEvent): SignInState {
  if (state.status === "unavailable") return state;
  switch (event.type) {
    case "check":
      return { ...state, status: "checking", error: null, cancelled: false };
    case "found":
      return {
        ...state,
        status: event.server.compatible ? "ready" : "error",
        server: event.server,
        error: event.server.compatible ? null : "unsupported-version",
      };
    case "start":
      return { ...state, status: "starting", error: null, cancelled: false, expiresAt: null };
    case "waiting":
      return state.status === "starting" ? { ...state, status: "waiting-browser", expiresAt: event.expiresAt } : state;
    case "done":
      return { ...state, status: "done", expiresAt: null, account: event.account };
    case "fail":
      return { ...state, status: "error", error: event.error, expiresAt: null };
    case "cancel":
      return state.status === "starting" || state.status === "waiting-browser" || state.status === "checking"
        ? { ...state, status: state.server?.compatible ? "ready" : "idle", expiresAt: null, cancelled: true }
        : state;
    case "expire":
      return state.status === "waiting-browser" ? { ...state, status: "error", error: "expired", expiresAt: null } : state;
    case "reset":
      return initialSignInState(true);
  }
}
