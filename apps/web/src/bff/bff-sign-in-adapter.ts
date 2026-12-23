/**
 * Sign-in for the web/PWA build through the same-origin Worker BFF. The browser step is a
 * full-page navigation (`/bff/auth/login` -> Dewee -> `/bff/auth/callback` -> back to the
 * app), so `begin` never resolves in this page: the app restarts signed in. Only display
 * identity ever reaches this code; the tokens stay in the BFF.
 */
import type {
  OwnServer,
  ServerInfo,
  SessionWorkspace,
  SignedInAccount,
  SignInAdapter,
  SignInSession,
  WorkspaceListSource,
} from "@dewee/app-core";
import { SignInFailure, WorkspaceSwitchIncomplete, WorkspaceSwitchRefused } from "@dewee/app-core";
import { RpcError, readWorkspaceListing, sameWorkspaceListing, type WorkspaceListing } from "@dewee/core";
import type { BffClient, BffSessionInfo } from "./bff-client";
import type { NoticeReason } from "./sign-in-notice";

/** How long the Dewee sign-in page may take before the BFF forgets the pending sign-in. */
export const BROWSER_STEP_MS = 10 * 60_000;
/** A workspace list that takes longer than this does not hold up the first screen. */
export const WORKSPACE_READ_MS = 2_500;
const CONTRACT = "client/v1";
/** The workspace list as the upstream has it now; without `fresh` the BFF may reuse a recent "none open" answer. */
const FRESH_WORKSPACES = "/bff/api/workspaces?fresh=1";

export interface Navigator {
  /** Leaves the page for `url` (same-origin BFF path). */
  assign(url: string): void;
  /** The in-app path sign-in should return to. */
  returnPath(): string;
  /** Loads the current page again. */
  reload(): void;
}

/** Where the chosen workspace is remembered between visits; failures only lose the preference. */
export interface ChoiceStorage {
  get(key: string): string | null;
  set(key: string, value: string): void;
}

export interface BffAdapterOptions {
  storage?: ChoiceStorage;
  /** Receives `session_ended` when a session ends without the user signing out. */
  notify?: (reason: NoticeReason) => void;
  /** Who runs the issuer, as `/bff/session` reports it; unset reads as Dewee Cloud. */
  issuerKind?: OwnServer["kind"];
}

const sameList = (a: readonly SessionWorkspace[], b: readonly SessionWorkspace[]) =>
  a.length === b.length && a.every((w, i) => w.id === b[i]?.id && w.name === b[i]?.name);

const SIGNED_OUT: SignInSession = { status: "signed-out" };

/**
 * Why this page can no longer go on as it is:
 * - `account-changed`: another tab of the browser signed `from` out and another account in.
 *   This is the end of `from`'s session on this device: the page sends nothing more, shows
 *   nothing of `from`, and its unsent work is discarded. The one way on is to continue as the
 *   account now signed in (`to`, its name, or null when it could not be read).
 * - `client-outdated`: the BFF was updated past this page; the one way on is to reload.
 * An account change replaces an outdated page, never the other way round.
 */
export type PageStop = { reason: "account-changed"; from: SignedInAccount; to: string | null } | { reason: "client-outdated" };

/** Every workspace this member can open now (active or ready), in the BFF's order. */
export function openWorkspaces(raw: unknown): SessionWorkspace[] {
  return [...readWorkspaceListing(raw).open];
}

export class BffSignInAdapter implements SignInAdapter {
  /** The BFF signs in only to the issuer it is configured for (see `discover`). */
  readonly servers = "own";
  /** That issuer, so the sign-in screen names the server this BFF actually signs in to. */
  readonly ownServer: OwnServer;
  private session: SignInSession = SIGNED_OUT;
  private workspaces: SessionWorkspace[] = [];
  private readonly listeners = new Set<() => void>();
  private readonly listListeners = new Set<() => void>();
  /** The last list read for this session, with the workspaces that cannot be opened. */
  private listing: WorkspaceListing | null = null;
  private readonly listingListeners = new Set<() => void>();
  private readonly hooks = new Set<(session: SignInSession) => void>();
  private readonly issuer: URL;
  private signingOut = false;
  private loadingWorkspace: { fresh: boolean; done: Promise<string | null> } | null = null;
  /** Bumped by every switch and confirmation: only the latest may change the workspace. */
  private switchSeq = 0;
  private stop: PageStop | null = null;
  /** The other account's name once the client reported a change (kept if start-up had not finished). */
  private changedTo: string | null | undefined = undefined;
  private readonly stopListeners = new Set<() => void>();
  /**
   * Whether the server this page is signed in to takes the `workspace_controls` scope, as its own
   * capability read proved. Set by the host once the capabilities exist; unset asks for nothing.
   */
  asksWorkspaceControls?: () => boolean;
  private rechecking: Promise<void> | null = null;

  constructor(
    private readonly client: BffClient,
    issuer: string,
    private readonly nav: Navigator,
    private readonly opts: BffAdapterOptions = {},
  ) {
    this.issuer = new URL(issuer);
    this.ownServer = { origin: this.issuer.origin, host: this.issuer.host, kind: opts.issuerKind ?? "cloud" };
    client.onSessionEnded = () => {
      // Signing out ends the session on purpose; only an unexpected end asks to sign in again.
      if (this.session.status === "signed-in" && !this.signingOut) this.opts.notify?.("session_ended");
      this.set(SIGNED_OUT);
    };
    client.onAccountChanged = (to) => {
      this.changedTo = to ? to.displayName || to.email || null : null;
      this.raiseChange();
    };
    client.onClientOutdated = () => {
      if (this.stop) return;
      this.setStop({ reason: "client-outdated" });
    };
  }

  /**
   * The session is never switched to the other account, which would carry this page's
   * account and its work into it. The host ends this account on the device instead.
   */
  private raiseChange(): void {
    if (this.stop?.reason === "account-changed" || this.changedTo === undefined || this.session.status !== "signed-in") return;
    this.setStop({ reason: "account-changed", from: this.session.account, to: this.changedTo });
  }

  private setStop(stop: PageStop): void {
    this.stop = stop;
    for (const listener of this.stopListeners) listener();
  }

  /** Why this page can no longer go on as it is, or null while it can. */
  readonly stopped = (): PageStop | null => this.stop;

  /** Called when `stopped` changes. */
  readonly onStopped = (listener: () => void): (() => void) => {
    this.stopListeners.add(listener);
    return () => this.stopListeners.delete(listener);
  };

  /**
   * Continues as the account now signed in: the app starts again from its home page, so
   * nothing of this page's account (route, conversation) is carried into it.
   */
  continueAsSignedInAccount(): void {
    this.nav.assign("/");
  }

  /** Loads the page again, with the app the BFF serves now. */
  reloadPage(): void {
    this.nav.reload();
  }

  /**
   * Reads the session again while this page is signed in and can go on, because another tab
   * may have signed its account out (and another in) while this page sat idle: another account
   * raises `account-changed`, no session ends this one. One read at a time; a failed read
   * (offline, throttled) changes nothing, and the next request finds out instead.
   */
  recheckSession(): Promise<void> {
    if (this.session.status !== "signed-in" || this.signingOut || this.stop?.reason === "account-changed") return Promise.resolve();
    this.rechecking ??= this.client
      .recheck()
      .catch(() => undefined)
      .finally(() => {
        this.rechecking = null;
      });
    return this.rechecking;
  }

  /** Another tab says it signed the account out: a request refused before that is not sent again. */
  signOutAnnounced(): void {
    this.client.noteSignOut();
  }

  /** Restores the session the BFF reports on start-up, with the workspace to open. */
  async restore(info: BffSessionInfo, signal?: AbortSignal): Promise<void> {
    if (!info.session) return this.set(SIGNED_OUT);
    const user = info.session.user;
    let workspace: SessionWorkspace | null = null;
    try {
      // Start-up is an explicit read: never a cached "none open" answer from before a reload.
      this.setListing(readWorkspaceListing(await this.client.json("GET", FRESH_WORKSPACES, undefined, signal)));
      workspace = this.preferred(user.id);
    } catch {
      // A slow or failed list does not hold up sign-in; the first workspace request reads it again.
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
        // The issuer the Worker is configured for (`/bff/session`), which also serves the
        // server's file routes: the only origin an agent's file link may take its token to.
        origin: this.issuer.origin,
        ...(info.session.consoleOrigin ? { consoleOrigin: info.session.consoleOrigin } : {}),
      },
    });
    // Another account may have signed in while start-up read the workspaces.
    this.raiseChange();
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
    if (next.status === "signed-out") {
      this.client.forget();
      this.setListing(null);
    }
    for (const hook of this.hooks) hook(next);
    for (const listener of this.listeners) listener();
  }

  workspaceId(): string | null {
    return this.session.status === "signed-in" ? (this.session.account.workspace?.id ?? null) : null;
  }

  private choiceKey(userId: string): string {
    return `dewee.web.workspace:${this.issuer.host}:${userId}`;
  }

  /** The workspace chosen last time when it is still open, else the first open one. */
  private preferred(userId: string): SessionWorkspace | null {
    let saved: string | null = null;
    try {
      saved = this.opts.storage?.get(this.choiceKey(userId)) ?? null;
    } catch {
      // Storage blocked: open the first workspace.
    }
    return this.workspaces.find((w) => w.id === saved) ?? this.workspaces[0] ?? null;
  }

  private remember(userId: string, workspaceId: string): void {
    try {
      this.opts.storage?.set(this.choiceKey(userId), workspaceId);
    } catch {
      // Storage blocked or full: the choice lasts for this visit only.
    }
  }

  private setList(list: SessionWorkspace[]): void {
    if (sameList(list, this.workspaces)) return;
    this.workspaces = list;
    for (const l of this.listListeners) l();
  }

  private setListing(listing: WorkspaceListing | null): void {
    this.setList(listing ? [...listing.open] : []);
    if (sameWorkspaceListing(listing, this.listing)) return;
    this.listing = listing;
    for (const l of this.listingListeners) l();
  }

  /**
   * With no workspace open this is `ensureWorkspace`, which opens the first one that can be. With
   * one open the list is only read: the workspace in use stays, whatever the answer says, and an
   * answer overtaken by a switch or a session change is dropped.
   */
  readonly workspaceList: WorkspaceListSource = {
    get: () => this.listing,
    subscribe: (listener) => {
      this.listingListeners.add(listener);
      return () => this.listingListeners.delete(listener);
    },
    recheck: async (signal) => {
      if (this.session.status !== "signed-in" || this.signingOut || this.stop) return;
      if (!this.workspaceId()) return void (await this.ensureWorkspace(true));
      const before = this.session;
      const seq = this.switchSeq;
      const listing = readWorkspaceListing(await this.client.json("GET", FRESH_WORKSPACES, undefined, signal));
      if (this.session === before && seq === this.switchSeq) this.setListing(listing);
    },
  };

  /** Workspaces this member can open, as last listed by the BFF. */
  listWorkspaces(): readonly SessionWorkspace[] {
    return this.workspaces;
  }

  /** Called when the listed workspaces change (the session itself is followed with `subscribe`). */
  onWorkspacesChanged(listener: () => void): () => void {
    this.listListeners.add(listener);
    return () => this.listListeners.delete(listener);
  }

  /**
   * Opens another workspace: the shell's `WorkspaceSwitcher`. Membership is read from the
   * server again first: a workspace that is no longer open is refused
   * (`WorkspaceSwitchRefused`) and the current one stays. Only this page moves the person, and
   * only after it read the list, so a switch whose read failed, or that a later switch or
   * confirmation overtook, never changes the workspace afterwards: it throws
   * `WorkspaceSwitchIncomplete`. After any such failure the shell holds side effects until
   * `confirmWorkspace` settles which workspace is active. A session that changed meanwhile
   * throws as well, and says nothing about the switch.
   */
  readonly switchWorkspace = async (id: string): Promise<SessionWorkspace> => {
    const before = this.session;
    const seq = ++this.switchSeq;
    if (before.status !== "signed-in") throw new RpcError({ code: "UNAUTHENTICATED", message: "Sign in to continue." });
    let listing: WorkspaceListing;
    try {
      listing = readWorkspaceListing(await this.client.json("GET", FRESH_WORKSPACES));
    } catch (cause) {
      if (this.session === before) throw new WorkspaceSwitchIncomplete({ cause });
      throw cause;
    }
    if (this.session !== before) throw new Error("The session changed during the workspace switch");
    const target = listing.open.find((w) => w.id === id);
    const overtaken = seq !== this.switchSeq;
    if (!overtaken) this.setListing(listing);
    if (!target) throw new WorkspaceSwitchRefused();
    if (overtaken) throw new WorkspaceSwitchIncomplete();
    this.remember(before.account.user.id, target.id);
    this.set({ status: "signed-in", account: { ...before.account, workspace: target } });
    return target;
  };

  /**
   * Which workspace is active, after a switch left it unconfirmed. The list is read again:
   * the current workspace is kept while it is still open; otherwise the remembered or
   * first open one is opened (or none, when the member has none). Resolves null when no
   * workspace is open; throws when the list cannot be read, so the caller retries.
   */
  async confirmWorkspace(): Promise<SessionWorkspace | null> {
    const before = this.session;
    // Any switch still waiting for its answer no longer applies: this answer settles it.
    const seq = ++this.switchSeq;
    if (before.status !== "signed-in") return null;
    const listing = readWorkspaceListing(
      await this.client.json("GET", FRESH_WORKSPACES, undefined, AbortSignal.timeout(WORKSPACE_READ_MS)),
    );
    if (this.session !== before) throw new Error("The session changed while confirming the workspace");
    if (seq !== this.switchSeq) throw new Error("A later switch or confirmation took over");
    this.setListing(listing);
    const current = listing.open.find((w) => w.id === before.account.workspace?.id);
    if (current) return current;
    const next = this.preferred(before.account.user.id);
    this.set({ status: "signed-in", account: { ...before.account, workspace: next } });
    return next;
  }

  /**
   * The open workspace, reading the list again when start-up could not (slow or failed) or
   * the member had none. One read at a time. Resolves null when no workspace is open and
   * rejects with the read's own error when the list could not be read. A `fresh` read (the
   * request follows a person's Try again, see `RequestOptions.fresh`) asks the upstream
   * again past the BFF's cached "no open workspace" answer; automatic reads may use it.
   */
  ensureWorkspace(fresh = false): Promise<string | null> {
    const current = this.workspaceId();
    if (current || this.session.status !== "signed-in") return Promise.resolve(current);
    // Join a read in flight unless this one must be fresh and that one is not.
    if (this.loadingWorkspace && (this.loadingWorkspace.fresh || !fresh)) return this.loadingWorkspace.done;
    const flight = { fresh, done: Promise.resolve<string | null>(null) };
    flight.done = (async () => {
      const before = this.session;
      try {
        const path = fresh ? FRESH_WORKSPACES : "/bff/api/workspaces";
        const listing = readWorkspaceListing(await this.client.json("GET", path, undefined, AbortSignal.timeout(WORKSPACE_READ_MS)));
        if (this.session !== before || before.status !== "signed-in") return this.workspaceId();
        this.setListing(listing);
        const workspace = this.preferred(before.account.user.id);
        if (workspace) this.set({ status: "signed-in", account: { ...before.account, workspace } });
        return workspace?.id ?? null;
      } catch (err) {
        // A read the session outlived says nothing about it; otherwise the failure explains itself.
        if (this.session !== before) return this.workspaceId();
        throw err;
      } finally {
        if (this.loadingWorkspace === flight) this.loadingWorkspace = null;
      }
    })();
    this.loadingWorkspace = flight;
    return flight.done;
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
      const controls = this.asksWorkspaceControls?.() ? "&controls=1" : "";
      this.nav.assign(`/bff/auth/login?return_to=${encodeURIComponent(this.nav.returnPath())}${controls}`);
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
    this.signingOut = true;
    try {
      await this.client.json("POST", "/bff/auth/logout", {}, signal, { signsOut: true });
      this.set(SIGNED_OUT);
    } finally {
      this.signingOut = false;
    }
  }
}
