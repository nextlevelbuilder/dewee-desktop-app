/**
 * One BFF session (or one pending sign-in), held in its own Durable Object.
 *
 * Why a Durable Object: the upstream rotates the refresh token on every refresh and
 * treats a second use of a rotated token, even a concurrent legitimate one, as a replay
 * that ends the whole sign-in. Refreshes must therefore be serialized per session in a
 * strongly consistent store. A Durable Object is a single instance per id, so an
 * in-memory single-flight promise plus storage writes before the result is handed out
 * gives that guarantee. An encrypted cookie cannot (two tabs would each refresh), and KV
 * is eventually consistent.
 *
 * This module is the whole logic and has no Cloudflare imports, so it is unit tested
 * directly; `session-object.ts` only binds it to Durable Object storage.
 */
import { safeEqual } from "./http";
import { loggableCode, type TokenClient, type TokenSet, type UserIdentity } from "./oauth";

/** The subset of Durable Object storage this store uses. */
export interface SessionStorage {
  get<T>(key: string): Promise<T | undefined>;
  put<T>(key: string, value: T): Promise<void>;
  delete(key: string): Promise<boolean>;
  deleteAll(): Promise<void>;
}

export interface PendingLogin {
  state: string;
  codeVerifier: string;
  returnTo: string;
  /** Epoch ms. */
  expiresAt: number;
  /** `state` values of the earlier sign-ins this browser started and this one replaced. */
  superseded?: string[];
  /** The console origin the server check named when this sign-in started. */
  consoleOrigin?: string;
}

/** What a completed sign-in stores. */
export type NewSession = Omit<StoredSession, "createdAt"> & { consoleOrigin?: string };

interface StoredSession {
  tokens: TokenSet;
  user: UserIdentity;
  csrf: string;
  createdAt: number;
}

export interface SessionView {
  user: UserIdentity;
  csrf: string;
  /** Epoch ms when the session ends without a refresh (the refresh token's expiry). */
  expiresAt: number;
  /** The console origin the server named last, at sign-in or after a token refresh; absent when it named none. */
  consoleOrigin?: string;
}

/**
 * The outcome of returning to a pending sign-in: `taken` (it is now spent), `expired` (none,
 * already spent, or past its lifetime), `superseded` (the `state` of an earlier sign-in this
 * one replaced: the return of an older tab), or `mismatch` (wrong `state`; the pending sign-in is
 * kept, so a forged or stale callback cannot burn the one in progress).
 */
export type TakeLoginResult = { ok: true; pending: PendingLogin } | { ok: false; reason: "expired" | "superseded" | "mismatch" };

/** How many replaced sign-ins a pending sign-in remembers. */
export const MAX_SUPERSEDED = 4;

export type AccessResult = { ok: true; token: string } | { ok: false; reason: "ended" | "unavailable" };

/** The session API the Worker calls; the Durable Object exposes exactly these methods over RPC. */
export interface SessionApi {
  startLogin(pending: PendingLogin): Promise<void>;
  takeLogin(state: string): Promise<TakeLoginResult>;
  /**
   * Ends this pending sign-in because a newer one replaces it, and returns the `state` values
   * it answers to (its own, then those it replaced), newest first. Empty when there is no live
   * pending sign-in here; a session is never touched.
   */
  supersedeLogin(): Promise<string[]>;
  create(input: NewSession): Promise<void>;
  view(): Promise<SessionView | null>;
  /**
   * The session as stored (account, CSRF token, end of its refresh lifetime), or null when
   * there is none or its refresh lifetime is over. Unlike `view`, it never refreshes, so a
   * request can be refused on it before anything reaches the upstream.
   */
  identity(): Promise<SessionView | null>;
  accessToken(): Promise<AccessResult>;
  /** Called after the upstream refused `rejected`: refresh unless another request already did. */
  refreshAfterReject(rejected: string): Promise<AccessResult>;
  signOut(): Promise<{ revoked: boolean }>;
  /** Deletes everything once its lifetime is over; returns the next expiry to wake up at, if any. */
  expire(): Promise<number | null>;
  /** A recent workspace list with no open workspace (JSON text), or null when none is cached or it expired. */
  cachedEmptyWorkspaces(): Promise<string | null>;
  /** Remembers a workspace list with no open workspace for `EMPTY_WORKSPACES_TTL_MS`. */
  cacheEmptyWorkspaces(body: string): Promise<void>;
  /** Drops the cached list (explicit retry). Sign-in and every refresh drop it as well. */
  forgetWorkspaces(): Promise<void>;
}

const LOGIN_KEY = "login";
const SESSION_KEY = "session";
const EMPTY_WORKSPACES_KEY = "empty_workspaces";
/** Kept apart from the session, so writing it can never put back a token pair that was rotated since. */
const CONSOLE_KEY = "console_origin";
/** How long "no open workspace" is reused before the upstream is asked again. */
export const EMPTY_WORKSPACES_TTL_MS = 45_000;
/** Refresh this long before the access token expires, so a request never races its expiry. */
export const REFRESH_SKEW_MS = 60_000;

export class SessionStore implements SessionApi {
  private refreshing: Promise<AccessResult> | null = null;
  private readingConsole: Promise<void> | null = null;

  constructor(
    private readonly storage: SessionStorage,
    private readonly tokens: () => TokenClient,
    private readonly now: () => number = Date.now,
    /** The console origin the server names now (null: none), or undefined when it gave no usable answer. */
    private readonly readConsole: () => Promise<string | null | undefined> = async () => undefined,
  ) {}

  async startLogin(pending: PendingLogin): Promise<void> {
    await this.storage.put(LOGIN_KEY, pending);
  }

  /**
   * One-time: a pending sign-in is spent by the first return that carries its `state`, and
   * by its expiry. A return with another `state` leaves it in place for the real one.
   */
  async takeLogin(state: string): Promise<TakeLoginResult> {
    const pending = await this.storage.get<PendingLogin>(LOGIN_KEY);
    if (!pending || pending.expiresAt <= this.now()) {
      await this.storage.deleteAll();
      return { ok: false, reason: "expired" };
    }
    if (!state || !safeEqual(state, pending.state)) {
      const replaced = (pending.superseded ?? []).some((earlier) => safeEqual(state, earlier));
      return { ok: false, reason: replaced ? "superseded" : "mismatch" };
    }
    await this.storage.deleteAll();
    return { ok: true, pending };
  }

  async supersedeLogin(): Promise<string[]> {
    if (await this.storage.get<StoredSession>(SESSION_KEY)) return [];
    const pending = await this.storage.get<PendingLogin>(LOGIN_KEY);
    await this.storage.deleteAll();
    if (!pending || pending.expiresAt <= this.now()) return [];
    return [pending.state, ...(pending.superseded ?? [])].slice(0, MAX_SUPERSEDED);
  }

  async create(input: NewSession): Promise<void> {
    const { consoleOrigin, ...rest } = input;
    const session: StoredSession = { ...rest, createdAt: this.now() };
    await this.storage.delete(EMPTY_WORKSPACES_KEY);
    await this.keepConsole(consoleOrigin ?? null);
    await this.storage.put(SESSION_KEY, session);
  }

  async cachedEmptyWorkspaces(): Promise<string | null> {
    const cached = await this.storage.get<{ body: string; until: number }>(EMPTY_WORKSPACES_KEY);
    if (!cached) return null;
    if (cached.until <= this.now() || !(await this.load())) {
      await this.storage.delete(EMPTY_WORKSPACES_KEY);
      return null;
    }
    return cached.body;
  }

  async cacheEmptyWorkspaces(body: string): Promise<void> {
    // Never outlives the session: nothing is written once it ended.
    if (!(await this.load())) return;
    await this.storage.put(EMPTY_WORKSPACES_KEY, { body, until: this.now() + EMPTY_WORKSPACES_TTL_MS });
  }

  async forgetWorkspaces(): Promise<void> {
    await this.storage.delete(EMPTY_WORKSPACES_KEY);
  }

  private async load(): Promise<StoredSession | null> {
    const s = await this.storage.get<StoredSession>(SESSION_KEY);
    if (!s) return null;
    if (s.tokens.refreshExpiresAt <= this.now()) {
      await this.storage.deleteAll();
      return null;
    }
    return s;
  }

  async view(): Promise<SessionView | null> {
    const access = await this.accessToken();
    if (!access.ok && access.reason === "ended") return null;
    // The page reads its session once, at start: it gets the origin read after this refresh.
    await this.readingConsole;
    return this.identity();
  }

  private async keepConsole(origin: string | null): Promise<void> {
    if (origin) await this.storage.put(CONSOLE_KEY, origin);
    else await this.storage.delete(CONSOLE_KEY);
  }

  /** Reads the console origin again. No usable answer keeps the last one; a session that ended meanwhile gets none. */
  private async rereadConsole(): Promise<void> {
    try {
      const origin = await this.readConsole();
      if (origin !== undefined && (await this.load())) await this.keepConsole(origin);
    } catch {
      // Links keep the last origin; the next refresh asks again.
    }
  }

  async identity(): Promise<SessionView | null> {
    const s = await this.load();
    if (!s) return null;
    const { user, csrf, tokens } = s;
    const consoleOrigin = await this.storage.get<string>(CONSOLE_KEY);
    return { user, csrf, expiresAt: tokens.refreshExpiresAt, ...(consoleOrigin ? { consoleOrigin } : {}) };
  }

  async accessToken(): Promise<AccessResult> {
    const s = await this.load();
    if (!s) return { ok: false, reason: "ended" };
    if (s.tokens.accessExpiresAt - REFRESH_SKEW_MS > this.now()) return { ok: true, token: s.tokens.accessToken };
    return this.refreshOnce();
  }

  async refreshAfterReject(rejected: string): Promise<AccessResult> {
    const s = await this.load();
    if (!s) return { ok: false, reason: "ended" };
    // Compare-and-swap: only the token that was refused triggers a refresh.
    if (s.tokens.accessToken !== rejected) return { ok: true, token: s.tokens.accessToken };
    return this.refreshOnce();
  }

  /** Single flight: every caller during a refresh awaits the same upstream call. */
  private refreshOnce(): Promise<AccessResult> {
    if (!this.refreshing) {
      this.refreshing = this.refresh().finally(() => {
        this.refreshing = null;
      });
    }
    return this.refreshing;
  }

  private async refresh(): Promise<AccessResult> {
    // Read again inside the flight, so the newest refresh token is the one spent.
    const s = await this.load();
    if (!s) return { ok: false, reason: "ended" };
    // Known limit, tracked upstream: when the upstream rotated
    // the pair but its answer never arrived (network loss, the refresh timeout, this object
    // restarting during a deploy), the next refresh sends the old token, the upstream treats it
    // as a replay (`token_revoked`) and the sign-in ends. The app then asks to sign in again and
    // restores the page. Nothing here can recover the lost pair until the upstream offers a
    // grace window or an idempotent refresh.
    const result = await this.tokens().refresh(s.tokens.refreshToken);
    if (result.ok) {
      // Compare-and-swap: a sign-out during the call deleted the session, and must not be undone.
      const latest = await this.storage.get<StoredSession>(SESSION_KEY);
      if (latest?.tokens.refreshToken !== s.tokens.refreshToken) {
        await this.tokens()
          .revoke(result.tokens.refreshToken)
          .catch(() => false);
        return { ok: false, reason: "ended" };
      }
      // Persist the rotated pair before anyone can use it, so the old refresh token is never sent again.
      await this.storage.put(SESSION_KEY, { ...s, tokens: result.tokens });
      // A refresh is a fresh look at the member's access: read the workspace list again next time.
      await this.storage.delete(EMPTY_WORKSPACES_KEY);
      // Not awaited here: a relayed request never waits for it.
      const reading = this.rereadConsole().finally(() => {
        if (this.readingConsole === reading) this.readingConsole = null;
      });
      this.readingConsole = reading;
      return { ok: true, token: result.tokens.accessToken };
    }
    if (result.kind === "rejected") {
      await this.storage.deleteAll();
      return { ok: false, reason: "ended" };
    }
    // The session is kept; operators alert on this event (wrong or half-rotated client secret).
    if (result.kind === "client_auth")
      console.error(JSON.stringify({ event: "bff.client_auth_failed", step: "refresh", code: result.code }));
    // A refusal this client cannot classify keeps the session (it answers unavailable every time
    // until the refresh lifetime ends), so it is logged to make an upstream code change visible.
    // Only the code, and only when it looks like one: never the body, never a token.
    if (result.unrecognised) console.warn(JSON.stringify({ event: "bff.refresh_unknown_code", code: loggableCode(result.code) }));
    return { ok: false, reason: "unavailable" };
  }

  async signOut(): Promise<{ revoked: boolean }> {
    // Wait for a refresh in flight, so the token revoked is the current one.
    if (this.refreshing) await this.refreshing.catch(() => undefined);
    const current = await this.storage.get<StoredSession>(SESSION_KEY);
    await this.storage.deleteAll();
    if (!current) return { revoked: false };
    // Revoking the refresh token ends the whole sign-in, access tokens included.
    const revoked = await this.tokens()
      .revoke(current.tokens.refreshToken)
      .catch(() => false);
    return { revoked };
  }

  async expire(): Promise<number | null> {
    const pending = await this.storage.get<PendingLogin>(LOGIN_KEY);
    const session = await this.storage.get<StoredSession>(SESSION_KEY);
    const due = Math.min(pending?.expiresAt ?? Number.POSITIVE_INFINITY, session?.tokens.refreshExpiresAt ?? Number.POSITIVE_INFINITY);
    if (!Number.isFinite(due)) {
      await this.storage.deleteAll();
      return null;
    }
    if (due <= this.now()) {
      await this.storage.deleteAll();
      return null;
    }
    return due;
  }
}
