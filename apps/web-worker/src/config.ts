import { appViewOrigin } from "@dewee/core/app-view";

/**
 * Worker configuration. Sign-in ships dark: it is available only when the operator
 * turned it on for this environment AND both secrets are present. Deleting the client
 * secret is the immediate kill switch (`wrangler secret delete`); the upstream has its
 * own flags as well, and it stays the authority.
 *
 * - `APP_ORIGIN` (var): this app's exact origin; the redirect URI and the CSRF origin check derive from it.
 * - `DEWEE_CHAT_SIGN_IN_ENABLED` (var): exactly "1" turns sign-in on.
 * - `DEWEE_ISSUER` (secret): the Dewee issuer origin for this environment. Kept out of the repository.
 * - `DEWEE_CHAT_WEB_CLIENT_SECRET` (secret): the confidential client secret (`dcs_…`).
 * - `DEWEE_CHAT_APP_VIEW_ORIGIN` (var): the exact origin (lowercase, no path) this Worker
 *   serves the mini-app view proxy on, routed to it by Host. Unset, malformed or equal to
 *   `APP_ORIGIN`, it turns views off: no proxy is served and the app frames nothing.
 */
export interface WorkerVars {
  APP_ORIGIN?: string;
  DEWEE_CHAT_SIGN_IN_ENABLED?: string;
  DEWEE_ISSUER?: string;
  DEWEE_CHAT_WEB_CLIENT_SECRET?: string;
  DEWEE_CHAT_APP_VIEW_ORIGIN?: string;
}

export type SignInConfig =
  | { available: true; issuer: string; clientSecret: string }
  | { available: false; reason: "disabled" | "not_configured" };

export interface BffConfig {
  appOrigin: string;
  signIn: SignInConfig;
  /** The sandbox origin views are framed from, or null while views are off. */
  appViewOrigin: string | null;
}

const CLIENT_SECRET = /^dcs_[A-Za-z0-9_-]{43}$/;

/** Returns the origin of an absolute URL that is only an origin, or null. Plain http only for localhost. */
export function exactOrigin(raw: string | undefined): string | null {
  if (!raw) return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  const local = url.hostname === "localhost" || url.hostname === "127.0.0.1";
  if (url.protocol !== "https:" && !(local && url.protocol === "http:")) return null;
  if (url.username || url.password || url.search || url.hash || (url.pathname !== "/" && url.pathname !== "")) return null;
  return url.origin;
}

export function resolveConfig(vars: WorkerVars): BffConfig | null {
  const appOrigin = exactOrigin(vars.APP_ORIGIN);
  if (!appOrigin) return null;
  const views = appViewOrigin(vars.DEWEE_CHAT_APP_VIEW_ORIGIN, appOrigin);
  if (vars.DEWEE_CHAT_SIGN_IN_ENABLED !== "1") return { appOrigin, appViewOrigin: views, signIn: { available: false, reason: "disabled" } };
  const issuer = exactOrigin(vars.DEWEE_ISSUER);
  const secret = vars.DEWEE_CHAT_WEB_CLIENT_SECRET ?? "";
  if (!issuer || !CLIENT_SECRET.test(secret))
    return { appOrigin, appViewOrigin: views, signIn: { available: false, reason: "not_configured" } };
  return { appOrigin, appViewOrigin: views, signIn: { available: true, issuer, clientSecret: secret } };
}
