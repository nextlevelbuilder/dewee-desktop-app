import { useSession } from "../../shell/session";
import { type SignInAdapter, useSignInSession } from "../start/sign-in-adapter";
import type { SignedInAccount } from "../start/sign-in-flow";

/** The key `useVerifiedKey` returns for `account` and `part`. */
export function verifiedKey(account: SignedInAccount, part: string): string {
  return JSON.stringify([account.server, account.where, account.id, account.user.id, account.workspace?.id ?? null, part]);
}

/**
 * Key for something this device keeps for the app session (in memory only) on behalf of
 * one verified identity: server, signed-in account, user and workspace from the sign-in
 * adapter, plus `part` (a conversation, say). Null when there is no verified identity,
 * so nothing is ever kept under unverified data.
 *
 * Every identity part comes from the adapter's signed-in account, and only while the shell
 * session agrees with it, so a key never pairs two identities during a switch.
 */
export function useVerifiedKey(part: string | null): string | null {
  const { session } = useSignInSession();
  const user = useSession((s) => s.user);
  const workspace = useSession((s) => s.workspace);
  if (!part || session.status !== "signed-in" || !user) return null;
  const a = session.account;
  if (a.user.id !== user.id || (a.workspace?.id ?? null) !== (workspace?.id ?? null)) return null;
  return verifiedKey(a, part);
}

/** The account part of a key (server, where, account id), or null for a key not made by `verifiedKey`. */
function accountOf(key: string): string | null {
  try {
    const parts: unknown = JSON.parse(key);
    return Array.isArray(parts) && parts.length === 6 ? JSON.stringify(parts.slice(0, 3)) : null;
  } catch {
    return null;
  }
}

function accountTag(account: SignedInAccount): string {
  return JSON.stringify([account.server, account.where, account.id]);
}

/** True when `key` (from `useVerifiedKey`) belongs to `account`, in any of its workspaces. */
export function keyBelongsTo(key: string, account: SignedInAccount): boolean {
  return accountOf(key) === accountTag(account);
}

/** Something kept on this device per verified key that signing its account out discards. */
export interface KeptPerIdentity {
  keys(): Iterable<string>;
  /** Drops these keys (all of them belong to the account that signed out). */
  discard(keys: string[]): void;
}

const stores = new Set<KeptPerIdentity>();

/**
 * Registers `store` so that an explicit sign-out of an account, in this window or another
 * window of this app, discards that account's keys. A session that ends otherwise (expiry,
 * revocation) discards nothing: what is kept stays hidden until the same verified identity
 * signs in again, so signing back in restores context.
 */
export function keepUntilSignOut(store: KeptPerIdentity): () => void {
  stores.add(store);
  return () => {
    stores.delete(store);
  };
}

function discardAccount(tag: string): void {
  for (const store of stores) {
    try {
      const gone = [...store.keys()].filter((key) => accountOf(key) === tag);
      if (gone.length) store.discard(gone);
    } catch (error) {
      // One store failing never keeps another from discarding the account's data.
      console.error("Sign-out cleanup failed", error);
    }
  }
}

/**
 * Discards what this device keeps for `account`, here at once and in the app's other
 * windows by the time it resolves (it never rejects). The sign-out flow calls it through
 * `signOutAccount`; call it directly only where the account is known to be signed out
 * on purpose.
 */
export function announceSignOut(account: SignedInAccount): Promise<void> {
  const tag = accountTag(account);
  discardAccount(tag);
  return tellOtherWindows(tag);
}

/**
 * Signs `account` out through the adapter, then discards what this device keeps for it
 * when the account is no longer signed in. The session decides, not the promise: a
 * sign-out that ended the session and then rejected (credentials removed, server revoke
 * failed) still discards, and one that left the account signed in discards nothing.
 * Returns whether the account is signed out.
 */
export async function signOutAccount(
  adapter: SignInAdapter,
  account: SignedInAccount,
  signal: AbortSignal = new AbortController().signal,
): Promise<boolean> {
  try {
    await adapter.signOut(account.id, signal);
  } catch (error) {
    // The session read below is the outcome; the caller reports a sign-out that did not happen.
    console.warn("Sign-out did not complete", error);
  }
  return discardIfSignedOut(adapter, account);
}

/**
 * The decision `signOutAccount` makes once the adapter answers: when `account` is no longer
 * signed in, discards what this device keeps for it and resolves true. A sign-out flow that
 * stops waiting on a slow adapter (a time limit) calls it to settle the outcome it can see.
 */
export async function discardIfSignedOut(adapter: SignInAdapter, account: SignedInAccount): Promise<boolean> {
  const now = adapter.getSession();
  const ended = now.status === "signed-out" || accountTag(now.account) !== accountTag(account);
  if (ended) await announceSignOut(account);
  return ended;
}

// Other windows of this app (same origin) hear about an explicit sign-out too. The message
// carries only a SHA-256 digest of the account part of the key: no ids, names or secrets.
const CHANNEL = "dewee:sign-out";
const DIGEST = /^[0-9a-f]{64}$/;

interface SignOutMessage {
  v: 1;
  account: string;
}

function isSignOutMessage(data: unknown): data is SignOutMessage {
  if (typeof data !== "object" || data === null) return false;
  const m = data as Record<string, unknown>;
  return m.v === 1 && typeof m.account === "string" && DIGEST.test(m.account);
}

async function digest(tag: string): Promise<string | null> {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) return null;
  const bytes = await subtle.digest("SHA-256", new TextEncoder().encode(`${CHANNEL}\n${tag}`));
  return Array.from(new Uint8Array(bytes), (b) => b.toString(16).padStart(2, "0")).join("");
}

let channel: BroadcastChannel | null = null;

async function tellOtherWindows(tag: string): Promise<void> {
  try {
    const account = await digest(tag);
    if (!account) {
      console.warn("Other windows were not told about this sign-out: Web Crypto is unavailable");
      return;
    }
    const message: SignOutMessage = { v: 1, account };
    if (channel) channel.postMessage(message);
    else if (typeof localStorage !== "undefined") {
      // Fallback for engines without BroadcastChannel: the storage event reaches the other
      // windows. The entry holds only the digest and a nonce, and is removed at once.
      localStorage.setItem(CHANNEL, JSON.stringify({ ...message, nonce: crypto.randomUUID() }));
      localStorage.removeItem(CHANNEL);
    }
  } catch (error) {
    console.error("Other windows were not told about this sign-out", error);
  }
}

async function heardSignOut(data: unknown): Promise<void> {
  if (!isSignOutMessage(data)) return;
  const tags = new Set<string>();
  for (const store of stores) {
    for (const key of store.keys()) {
      const tag = accountOf(key);
      if (tag) tags.add(tag);
    }
  }
  for (const tag of tags) {
    if ((await digest(tag)) === data.account) {
      discardAccount(tag);
      return;
    }
  }
}

function report(error: unknown) {
  console.error("Couldn't apply a sign-out from another window", error);
}

function listen(): void {
  if (typeof window === "undefined") return;
  if (typeof BroadcastChannel === "function") {
    channel = new BroadcastChannel(CHANNEL);
    channel.onmessage = (e: MessageEvent<unknown>) => heardSignOut(e.data).catch(report);
    return;
  }
  window.addEventListener("storage", (e) => {
    if (e.key !== CHANNEL || !e.newValue) return;
    let data: unknown;
    try {
      data = JSON.parse(e.newValue);
    } catch {
      return;
    }
    heardSignOut(data).catch(report);
  });
}

listen();
