/**
 * Sign-in for the web/PWA build through the same-origin Worker BFF. The browser step is a
 * full-page navigation (`/bff/auth/login` -> Dewee -> `/bff/auth/callback` -> back to the
 * app), so `begin` never resolves in this page: the app restarts signed in. Only display
 * identity ever reaches this code; the tokens stay in the BFF.
 */
import type { ServerInfo, SignedInAccount, SignInAdapter, SignInSession } from "@dewee/app-core";
import { SignInFailure } from "@dewee/app-core";
import type { BffClient, BffSessionInfo } from "./bff-client";

/** How long the Dewee sign-in page may take before the BFF forgets the pending sign-in. */
export const BROWSER_STEP_MS = 10 * 60_000;
const CONTRACT = "client/v1";

export interface Navigator {
  /** Leaves the page for `url` (same-origin BFF path). */
  assign(url: string): void;
  /** The in-app path sign-in should return to. */
  returnPath(): string;
}

interface Workspace {
  id: string;
  name: string;
}

const SIGNED_OUT: SignInSession = { status: "signed-out" };

/** The first workspace this member can open, as the BFF lists them. */
export function pickWorkspace(raw: unknown): Workspace | null {
  const list = typeof raw === "object" && raw !== null ? (raw as { workspaces?: unknown }).workspaces : undefined;
  if (!Array.isArray(list)) return null;
  const rows = list.flatMap((w) => {
    if (typeof w !== "object" || w === null) return [];
    const r = w as Record<string, unknown>;
    return typeof r.id === "string" && r.id ? [{ id: r.id, name: typeof r.name === "string" ? r.name : "", status: r.status }] : [];
  });
  const open = rows.find((w) => w.status === "active" || w.status === "ready");
  return open ? { id: open.id, name: open.name } : null;
}

export class BffSignInAdapter implements SignInAdapter {
  private session: SignInSession = SIGNED_OUT;
  private readonly listeners = new Set<() => void>();
  private readonly hooks = new Set<(session: SignInSession) => void>();
  private readonly issuer: URL;

  constructor(
    private readonly client: BffClient,
    issuer: string,
    private readonly nav: Navigator,
  ) {
    this.issuer = new URL(issuer);
    client.onSessionEnded = () => this.set(SIGNED_OUT);
  }

  /** Restores the session the BFF reports on start-up, with the workspace to open. */
  async restore(info: BffSessionInfo, signal?: AbortSignal): Promise<void> {
    if (!info.session) return this.set(SIGNED_OUT);
    const user = info.session.user;
    let workspace: Workspace | null = null;
    try {
      workspace = pickWorkspace(await this.client.json("GET", "/bff/api/workspaces", undefined, signal));
    } catch {
      // A session without a readable workspace list still signs in; screens explain the missing workspace.
    }
    // The workspace read may have found the session already gone.
    if (!this.client.hasSession) return this.set(SIGNED_OUT);
    this.set({
      status: "signed-in",
      account: {
        id: user.id,
        user: { id: user.id, name: user.displayName || user.email },
        workspace,
        server: "cloud",
        where: this.issuer.host,
      },
    });
  }

  /** Runs before subscribers are notified, so the transport drops the old session's work first. */
  onChange(hook: (session: SignInSession) => void): () => void {
    this.hooks.add(hook);
    return () => this.hooks.delete(hook);
  }

  private set(next: SignInSession): void {
    const same =
      next.status === this.session.status &&
      (next.status === "signed-out" ||
        (this.session.status === "signed-in" &&
          next.account.id === this.session.account.id &&
          next.account.workspace?.id === this.session.account.workspace?.id));
    if (same) return;
    this.session = next;
    if (next.status === "signed-out") this.client.forget();
    for (const hook of this.hooks) hook(next);
    for (const listener of this.listeners) listener();
  }

  workspaceId(): string | null {
    return this.session.status === "signed-in" ? (this.session.account.workspace?.id ?? null) : null;
  }

  /** This web app signs in only to the server its BFF is configured for. */
  async discover(origin: string, kind: ServerInfo["kind"], signal: AbortSignal): Promise<ServerInfo> {
    if (kind === "self-hosted" && origin !== this.issuer.origin) throw new SignInFailure("unreachable");
    let info: BffSessionInfo;
    try {
      info = await this.client.session(signal);
    } catch (error) {
      if (error instanceof DOMException && error.name === "AbortError") throw error;
      throw new SignInFailure("unreachable");
    }
    if (info.signIn !== "available") throw new SignInFailure("unreachable");
    return {
      origin: this.issuer.origin,
      host: this.issuer.host,
      kind,
      version: CONTRACT,
      requiredVersion: CONTRACT,
      compatible: true,
      signInMethod: "Dewee",
      privateCa: false,
    };
  }

  begin(_server: ServerInfo, opts: { signal: AbortSignal; onWaiting: (expiresAt: number) => void }): Promise<SignedInAccount> {
    return new Promise((_resolve, reject) => {
      const abort = () => reject(new DOMException("Sign-in cancelled", "AbortError"));
      if (opts.signal.aborted) return abort();
      opts.signal.addEventListener("abort", abort, { once: true });
      opts.onWaiting(Date.now() + BROWSER_STEP_MS);
      // The page leaves for the Dewee sign-in and comes back signed in; nothing resolves here.
      this.nav.assign(`/bff/auth/login?return_to=${encodeURIComponent(this.nav.returnPath())}`);
    });
  }

  async listAccounts(): Promise<readonly SignedInAccount[]> {
    return this.session.status === "signed-in" ? [this.session.account] : [];
  }

  async switchTo(id: string): Promise<SignedInAccount> {
    if (this.session.status === "signed-in" && this.session.account.id === id) return this.session.account;
    // The web app holds one session per browser; another account means signing in again.
    throw new SignInFailure("failed");
  }

  getSession(): SignInSession {
    return this.session;
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Ends the sign-in on the server (the BFF revokes it and deletes its tokens), then locally. */
  async signOut(_accountId: string, signal: AbortSignal): Promise<void> {
    await this.client.json("POST", "/bff/auth/logout", {}, signal);
    this.set(SIGNED_OUT);
  }
}
