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
 *   serves the mini-app view proxy on, routed to it by Host. It uses the app's own scheme
 *   (`https` in every deployment) and a host name other than the app's, never a
 *   desktop-only form such as a loopback host or a custom scheme. Any other form of its host
 *   name (scheme, port, trailing dot) is refused. Unset, malformed or equal to `APP_ORIGIN`, it turns views off: no proxy
 *   is served and the app frames nothing.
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

/** The domain Dewee runs Dewee Cloud under (production signs in at `app.dewee.sh`). */
export const DEWEE_CLOUD_DOMAIN = "dewee.sh";

/**
 * Who runs this environment's issuer, so the sign-in page can name it: Dewee Cloud for an
 * issuer on Dewee's own domain, a self-hosted server for any other. Only Dewee can serve a
 * host under that domain, so no deployment needs a setting for it. Display only: the issuer
 * stays the authority on sign-in, and this Worker signs in to it alone either way.
 */
export function issuerKind(issuer: string): "cloud" | "self-hosted" {
  const host = new URL(issuer).hostname;
  return host === DEWEE_CLOUD_DOMAIN || host.endsWith(`.${DEWEE_CLOUD_DOMAIN}`) ? "cloud" : "self-hosted";
}

export function resolveConfig(vars: WorkerVars): BffConfig | null {
  const appOrigin = exactOrigin(vars.APP_ORIGIN);
  if (!appOrigin) return null;
  const views = workerAppViewOrigin(vars.DEWEE_CHAT_APP_VIEW_ORIGIN, appOrigin);
  if (vars.DEWEE_CHAT_SIGN_IN_ENABLED !== "1") return { appOrigin, appViewOrigin: views, signIn: { available: false, reason: "disabled" } };
  const issuer = exactOrigin(vars.DEWEE_ISSUER);
  const secret = vars.DEWEE_CHAT_WEB_CLIENT_SECRET ?? "";
  if (!issuer || !CLIENT_SECRET.test(secret))
    return { appOrigin, appViewOrigin: views, signIn: { available: false, reason: "not_configured" } };
  return { appOrigin, appViewOrigin: views, signIn: { available: true, issuer, clientSecret: secret } };
}

/**
 * The sandbox origin this Worker can serve: valid for every host (`appViewOrigin`), in the
 * app's own scheme, and on a host name of its own. A loopback or custom-scheme origin, valid
 * for the desktop app, would point a deployed page at whatever answers on each user's
 * machine; the app's host name on another port would share the app's cookies, which ignore
 * ports, and leave the Worker unable to tell the two apart by host name.
 */
function workerAppViewOrigin(raw: string | undefined, appOrigin: string): string | null {
  const views = appViewOrigin(raw, appOrigin);
  if (views === null) return null;
  const scheme = (origin: string) => origin.slice(0, origin.indexOf("://"));
  if (scheme(views) !== scheme(appOrigin)) return null;
  if (new URL(views).hostname === new URL(appOrigin).hostname) return null;
  if (scheme(views) === "https") return views;
  // Plain http is for local development only: both on a loopback host.
  return LOCAL_HTTP.test(views) && LOCAL_HTTP.test(appOrigin) ? views : null;
}

const LOCAL_HTTP = /^http:\/\/(localhost|[a-z0-9-]+\.localhost|127\.0\.0\.1)(:\d+)?$/;
