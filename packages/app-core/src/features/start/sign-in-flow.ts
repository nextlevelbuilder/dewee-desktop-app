/**
 * Pure sign-in state machine shared by every sign-in implementation (demo today;
 * desktop loopback PKCE and web BFF when the server supports them). It holds no
 * credentials: an adapter performs the handoff and returns only display identity.
 */

/** Dewee Cloud for a build that names no other target: stable builds. */
export const PRODUCTION_CLOUD_ORIGIN = "https://dewee.sh";

/**
 * Dewee Cloud for a build's target, `VITE_DEWEE_CLOUD_ISSUER`: none, or empty, means
 * production. A desktop beta build is compiled with the staging issuer, the same value the
 * native host compiles in. The host decides where a sign-in goes and ignores the address
 * the app sends for Dewee Cloud; this is what the app shows and checks against.
 */
export function cloudOriginFor(target: string | undefined): string {
  return target ? target : PRODUCTION_CLOUD_ORIGIN;
}

/** Dewee Cloud in this build, fixed when it was built: nothing at run time changes it. */
export const DEWEE_CLOUD_ORIGIN = cloudOriginFor(import.meta.env.VITE_DEWEE_CLOUD_ISSUER);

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
  /**
   * The exact origin (scheme, host and port) of the server this account signed in to, as the
   * host's verified session holds it: the desktop host's stored issuer, the web BFF's configured
   * issuer. Never taken from a message. Only this origin may receive the file token the server
   * signs into an agent's file link (`MarkdownText`). Unset: no link gets a token.
   */
  origin?: string;
  /**
   * The origin of that server's console, as its server check last named it: it can differ
   * from `origin` (an alias host, or a console on its own host). For links the person opens only:
   * no token ever goes to it. Unset: the console is taken to be on `origin`.
   */
  consoleOrigin?: string;
}

/**
 * Why sign-in stopped. `not-offered`: the server answers but does not offer sign-in for
 * this app (switched off, or a server without it). `secure-store`: the device cannot keep
 * a session safely, so the app refuses to start one rather than store it in plain text.
 * `account-limit`: the device already keeps the most accounts it can. `local-check`: the
 * system does not let the app check that the browser's return comes from this computer
 * account, so the app does not start a sign-in it could not protect. `managed-server`: the
 * organization's policy does not allow this server on this device. `certificate-untrusted`:
 * the operating system does not trust the server's certificate. `certificate-changed`: it
 * does, but not through the authority this server is limited to. Nothing was sent either way.
 */
export type SignInError =
  | "invalid-address"
  | "not-https"
  | "unreachable"
  | "not-offered"
  | "unsupported-version"
  | "expired"
  | "denied"
  | "secure-store"
  | "account-limit"
  | "local-check"
  | "managed-server"
  | "certificate-changed"
  | "certificate-untrusted"
  | "failed";

/** Typed failure an adapter throws so the UI can explain it and offer the right next step. */
export class SignInFailure extends Error {
  readonly reason: SignInError;
  constructor(reason: SignInError) {
    super(reason);
    this.name = "SignInFailure";
    this.reason = reason;
  }
}

/**
 * Something the person should know while the browser step is pending. `other-account`:
 * for a while only another computer account has reached the app on this device, so the
 * browser may run under another account, whose return the app turns away.
 */
export type SignInHint = "other-account";

export type SignInStatus = "unavailable" | "idle" | "checking" | "ready" | "starting" | "waiting-browser" | "error" | "done";

export interface SignInState {
  status: SignInStatus;
  server: ServerInfo | null;
  /** Epoch ms when the browser handoff link expires (waiting-browser only). */
  expiresAt: number | null;
  error: SignInError | null;
  /**
   * The server of the account a failed switch was for. Null when the failure is about the
   * server chosen on the form.
   */
  failedAccount: { origin: string | null; host: string } | null;
  /** What the person should know while waiting for the browser (waiting-browser only). */
  hint: SignInHint | null;
  /** The last attempt was cancelled by the user; nothing was saved. */
  cancelled: boolean;
  account: SignedInAccount | null;
}

export type SignInEvent =
  | { type: "check" }
  | { type: "found"; server: ServerInfo }
  | { type: "start" }
  | { type: "waiting"; expiresAt: number }
  | { type: "hint"; hint: SignInHint | null }
  | { type: "done"; account: SignedInAccount }
  | { type: "fail"; error: SignInError; account?: SignInState["failedAccount"] }
  | { type: "cancel" }
  | { type: "expire" }
  | { type: "reset" };

export function initialSignInState(available: boolean): SignInState {
  return {
    status: available ? "idle" : "unavailable",
    server: null,
    expiresAt: null,
    error: null,
    failedAccount: null,
    hint: null,
    cancelled: false,
    account: null,
  };
}

export function signInReducer(state: SignInState, event: SignInEvent): SignInState {
  if (state.status === "unavailable") return state;
  switch (event.type) {
    case "check":
      return { ...state, status: "checking", error: null, failedAccount: null, cancelled: false };
    case "found":
      return {
        ...state,
        status: event.server.compatible ? "ready" : "error",
        server: event.server,
        error: event.server.compatible ? null : "unsupported-version",
      };
    case "start":
      return { ...state, status: "starting", error: null, failedAccount: null, cancelled: false, expiresAt: null, hint: null };
    case "waiting":
      return state.status === "starting" ? { ...state, status: "waiting-browser", expiresAt: event.expiresAt } : state;
    case "hint":
      return state.status === "waiting-browser" ? { ...state, hint: event.hint } : state;
    case "done":
      return { ...state, status: "done", expiresAt: null, hint: null, account: event.account };
    case "fail":
      return { ...state, status: "error", error: event.error, failedAccount: event.account ?? null, expiresAt: null, hint: null };
    case "cancel":
      return state.status === "starting" || state.status === "waiting-browser" || state.status === "checking"
        ? { ...state, status: state.server?.compatible ? "ready" : "idle", expiresAt: null, hint: null, cancelled: true }
        : state;
    case "expire":
      return state.status === "waiting-browser" ? { ...state, status: "error", error: "expired", expiresAt: null, hint: null } : state;
    case "reset":
      return initialSignInState(true);
  }
}
