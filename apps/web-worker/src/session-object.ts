/**
 * Durable Object binding of `SessionStore`: one instance per session id (or pending
 * sign-in id), with an alarm that deletes it when its lifetime ends. All logic lives in
 * `session-store.ts`; this file only adapts storage, alarms and configuration.
 */
import { DurableObject } from "cloudflare:workers";
import { consoleOriginOf } from "@dewee/core/connector-reconnect";
import { resolveConfig, type WorkerVars } from "./config";
import { createTokenClient, redirectUriFor, type TokenClient } from "./oauth";
import { readMeta } from "./server-check";
import {
  type AccessResult,
  type NewSession,
  type PendingLogin,
  type SessionApi,
  SessionStore,
  type SessionView,
  type TakeLoginResult,
} from "./session-store";

/** Used while sign-in is switched off or not configured: nothing is refreshed or revoked. */
const offline: TokenClient = {
  exchange: async () => ({ ok: false, kind: "unavailable", code: "not_configured" }),
  refresh: async () => ({ ok: false, kind: "unavailable", code: "not_configured" }),
  revoke: async () => false,
  me: async () => null,
};

export class BffSession extends DurableObject<WorkerVars> implements SessionApi {
  private readonly store: SessionStore;

  constructor(ctx: DurableObjectState, env: WorkerVars) {
    super(ctx, env);
    const tokens = () => {
      const config = resolveConfig(env);
      if (!config?.signIn.available) return offline;
      return createTokenClient({
        issuer: config.signIn.issuer,
        clientSecret: config.signIn.clientSecret,
        redirectUri: redirectUriFor(config.appOrigin),
      });
    };
    const readConsole = async () => {
      const signIn = resolveConfig(env)?.signIn;
      const check = signIn?.available ? await readMeta(signIn.issuer, fetch) : null;
      return check ? consoleOriginOf(check.meta) : undefined;
    };
    this.store = new SessionStore(ctx.storage, tokens, Date.now, readConsole);
  }

  private async schedule(): Promise<void> {
    const due = await this.store.expire();
    const current = await this.ctx.storage.getAlarm();
    if (due === null) {
      if (current !== null) await this.ctx.storage.deleteAlarm();
    } else if (current !== due) {
      await this.ctx.storage.setAlarm(due);
    }
  }

  async startLogin(pending: PendingLogin): Promise<void> {
    await this.store.startLogin(pending);
    await this.schedule();
  }

  takeLogin(state: string): Promise<TakeLoginResult> {
    return this.store.takeLogin(state);
  }

  supersedeLogin(): Promise<string[]> {
    return this.store.supersedeLogin();
  }

  async create(input: NewSession): Promise<void> {
    await this.store.create(input);
    await this.schedule();
  }

  view(): Promise<SessionView | null> {
    return this.store.view();
  }

  identity(): Promise<SessionView | null> {
    return this.store.identity();
  }

  async accessToken(): Promise<AccessResult> {
    const result = await this.store.accessToken();
    if (result.ok) await this.schedule();
    return result;
  }

  async refreshAfterReject(rejected: string): Promise<AccessResult> {
    const result = await this.store.refreshAfterReject(rejected);
    if (result.ok) await this.schedule();
    return result;
  }

  signOut(): Promise<{ revoked: boolean }> {
    return this.store.signOut();
  }

  expire(): Promise<number | null> {
    return this.store.expire();
  }

  cachedEmptyWorkspaces(): Promise<string | null> {
    return this.store.cachedEmptyWorkspaces();
  }

  cacheEmptyWorkspaces(body: string): Promise<void> {
    return this.store.cacheEmptyWorkspaces(body);
  }

  forgetWorkspaces(): Promise<void> {
    return this.store.forgetWorkspaces();
  }

  override async alarm(): Promise<void> {
    await this.schedule();
  }
}
