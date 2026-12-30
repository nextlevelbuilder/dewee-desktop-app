import { useCallback, useEffect, useSyncExternalStore } from "react";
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
  const { session, adapter } = useSignInSession();
  // The adapter that confirms sign-outs heard from other windows (see `heardSignOut`).
  useEffect(() => {
    if (adapter) setSignOutAdapter(adapter);
  }, [adapter]);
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
  /**
   * The account signed out, whether or not this store held keys for it: for what lies outside
   * memory. `signOutAccount` and `announceSignOut` resolve only once it settles.
   */
  signedOut?(account: { server: string; where: string; id: string }): Promise<void>;
}

const stores = new Set<KeptPerIdentity>();

/**
 * Registers `store` so that an explicit sign-out of an account, in this window or another
 * window of this app, discards that account's keys. A session that ends otherwise (expiry,
 * revocation) discards nothing: what is kept stays hidden until the same verified identity
 * signs in again, so signing back in restores context. (On the web host a session that ends
 * right after another tab's sign-out claim for the account is that sign-out; see
 * `SignInAdapter.listAccounts`.)
 */
export function keepUntilSignOut(store: KeptPerIdentity): () => void {
  stores.add(store);
  return () => {
    stores.delete(store);
  };
}

/** How often each account was signed out on purpose, by account tag. Counts only, for the app session. */
const signOuts = new Map<string, number>();
const signOutListeners = new Set<() => void>();

/**
 * How often the account of `key` has been signed out on purpose; 0 for a key without a verified
 * identity. A view that reads what is kept notes this count with it: once the count differs, its
 * copy is from before the sign-out and must not be kept again, whoever signs in next.
 */
export function signOutCount(key: string | null | undefined): number {
  const tag = key ? accountOf(key) : null;
  return (tag && signOuts.get(tag)) || 0;
}

/** `signOutCount(key)` for a component, which renders again when that account signs out. */
export function useSignOutCount(key: string | null): number {
  const now = useCallback(() => signOutCount(key), [key]);
  return useSyncExternalStore(onSignOut, now, now);
}

/**
 * Tells whether the account of `key` has signed out on purpose since this component last rendered.
 * A write under `key` asks it first: a handler of before the sign-out must not keep anything again.
 */
export function useSignedOutCheck(key: string | null): () => boolean {
  const signOuts = useSignOutCount(key);
  return useCallback(() => signOutCount(key) !== signOuts, [key, signOuts]);
}

/** Calls `listener` whenever an account was signed out on purpose, here or in another window. */
export function onSignOut(listener: () => void): () => void {
  signOutListeners.add(listener);
  return () => {
    signOutListeners.delete(listener);
  };
}

function discardAccount(tag: string): Promise<unknown> {
  const [server, where, id] = JSON.parse(tag) as [string, string, string];
  const pending: Promise<void>[] = [];
  signOuts.set(tag, (signOuts.get(tag) ?? 0) + 1);
  for (const store of stores) {
    try {
      const gone = [...store.keys()].filter((key) => accountOf(key) === tag);
      if (gone.length) store.discard(gone);
      const purge = store.signedOut?.({ server, where, id });
      if (purge) pending.push(purge.catch((error: unknown) => console.error("Sign-out cleanup failed", error)));
    } catch (error) {
      // One store failing never keeps another from discarding the account's data.
      console.error("Sign-out cleanup failed", error);
    }
  }
  for (const listener of signOutListeners) listener();
  return Promise.all(pending);
}

/**
 * Discards what this device keeps for `account`, here at once and in the app's other
 * windows by the time it resolves (it never rejects). The sign-out flow calls it through
 * `signOutAccount`; call it directly only where the account is known to be signed out
 * on purpose.
 */
export function announceSignOut(account: SignedInAccount): Promise<void> {
  const tag = accountTag(account);
  const purged = discardAccount(tag);
  return Promise.all([purged, tellOtherWindows(tag)]).then(() => {});
}

/**
 * Signs `account` out through the adapter, then discards what this device keeps for it
 * once the account is signed out (`isSignedOut`). The adapter's state decides, not the
 * promise: a sign-out that ended the session and then rejected (credentials removed, server
 * revoke failed) still discards; one that left the account active, or stored while another
 * account became active, discards nothing. Returns whether the account is signed out.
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
  setSignOutAdapter(adapter);
  return discardIfSignedOut(adapter, account);
}

/**
 * True when `tag`'s account is signed out on this device. While it is the active account
 * it is not. Otherwise the proof needed depends on who signed it out:
 * - `"session"` (this window's own sign-out): no active session is enough. With another
 *   account active it is not (the adapter keeps several accounts and switches between
 *   them), so the account must also be gone from the accounts stored here.
 * - `"stored"` (a sign-out heard from another window): the account must be gone from the
 *   stored accounts even with no active session. Where windows hold sessions of their own,
 *   one that merely expired leaves its account stored, so a heard claim, forged or not,
 *   never turns an expiry there into a discard. On the web host every tab shares one
 *   session and only the active account is listed, so a session ending after a claim for
 *   the same account counts as that sign-out, and so does a claim arriving after the
 *   session ended (`SignInAdapter.listAccounts`).
 * A list that cannot be read, or not within `SIGN_OUT_CHECK_MS`, confirms nothing, so a
 * slow adapter never holds up a sign-out's time limit or a waiting send.
 */
async function isSignedOut(adapter: SignInAdapter, tag: string, proof: "session" | "stored"): Promise<boolean> {
  const decided = (): boolean | null => {
    const now = adapter.getSession();
    if (now.status === "signed-out") return proof === "session" ? true : null;
    return accountTag(now.account) === tag ? false : null;
  };
  const first = decided();
  if (first !== null) return first;
  let stored: readonly SignedInAccount[];
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    stored = await Promise.race([
      adapter.listAccounts(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("timed out")), SIGN_OUT_CHECK_MS);
      }),
    ]);
  } catch (error) {
    console.warn("Couldn't confirm the sign-out: the stored accounts did not load", error);
    return false;
  } finally {
    clearTimeout(timer);
  }
  // The session may have changed while the list loaded.
  return decided() ?? !stored.some((a) => accountTag(a) === tag);
}
/** How long a sign-out check waits for the stored accounts. */
export const SIGN_OUT_CHECK_MS = 3_000;

/** Discard decisions under way; a send that could be discarded waits for them (`signOutsSettled`). */
const settling = new Set<Promise<unknown>>();

function track<T>(work: Promise<T>): Promise<T> {
  settling.add(work);
  const done = () => settling.delete(work);
  work.then(done, done);
  return work;
}

/**
 * Resolves once every sign-out decision under way here has finished: from this window's
 * sign-out flow or from a sign-out heard from another window. A send that must not go out
 * for a discarded message awaits this, then checks again that the message is still kept.
 */
export async function signOutsSettled(): Promise<void> {
  while (settling.size) await Promise.allSettled([...settling]);
}

/**
 * The decision `signOutAccount` makes once the adapter answers: when `account` is signed out
 * (`isSignedOut`), discards what this device keeps for it and resolves true. A sign-out flow
 * that stops waiting on a slow adapter (a time limit) calls it to settle what it can see.
 */
export function discardIfSignedOut(adapter: SignInAdapter, account: SignedInAccount): Promise<boolean> {
  return discardOnProof(adapter, account, "session");
}

/**
 * The same decision for a stored account this window signed out that was not the active
 * account, where no session change can prove anything: only once `account` is gone from
 * the accounts stored here (`isSignedOut` with `"stored"`) does it discard what this
 * device keeps for it and resolve true.
 */
export function discardIfGone(adapter: SignInAdapter, account: SignedInAccount): Promise<boolean> {
  return discardOnProof(adapter, account, "stored");
}

function discardOnProof(adapter: SignInAdapter, account: SignedInAccount, proof: "session" | "stored"): Promise<boolean> {
  return track(
    (async () => {
      if (!(await isSignedOut(adapter, accountTag(account), proof))) return false;
      await announceSignOut(account);
      return true;
    })(),
  );
}

// Other windows of this app (same origin) hear about an explicit sign-out too. The message
// carries only a SHA-256 digest of the account part of the key: no ids, names or secrets.
/** The cross-window channel (and storage key fallback) a sign-out is announced on. */
export const SIGN_OUT_CHANNEL = "dewee:sign-out";
const CHANNEL = SIGN_OUT_CHANNEL;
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

/**
 * Accounts another window said it signed out that this window's adapter has not confirmed
 * yet, with when the claim lapses. They are checked again on every session change here
 * until then, and confirmed only once the account is gone from the accounts stored here
 * (`isSignedOut` with `"stored"`). Where an expiry leaves the account stored, a claim, forged
 * or not, never turns an expiry into a discard; on the web host, whose tabs share one
 * session, the session ending after a claim confirms it, and a claim heard after the
 * session ended is confirmed at once. A claim not confirmed in time
 * lapses, and what it named stays hidden until that account signs out here. With no claim
 * heard, a session that ends discards nothing.
 */
const heard = new Map<string, number>();
/** How long a heard sign-out waits for this window's adapter to confirm it. */
export const HEARD_SIGN_OUT_MS = 60_000;
let signOutAdapter: SignInAdapter | null = null;
let stopWatching: (() => void) | null = null;

/** Discards the heard accounts this window's adapter now confirms are signed out. */
function confirmHeard(): Promise<void> {
  const adapter = signOutAdapter;
  if (!adapter || heard.size === 0) return Promise.resolve();
  return track(
    (async () => {
      for (const [tag, until] of [...heard]) {
        if (Date.now() > until) {
          heard.delete(tag);
          continue;
        }
        if (!(await isSignedOut(adapter, tag, "stored"))) continue;
        heard.delete(tag);
        discardAccount(tag);
      }
    })(),
  );
}

/**
 * The adapter that confirms sign-outs heard from other windows. `useVerifiedKey` and
 * `signOutAccount` set it; without one, a heard sign-out discards nothing.
 */
export function setSignOutAdapter(adapter: SignInAdapter | null): void {
  if (adapter === signOutAdapter) return;
  stopWatching?.();
  signOutAdapter = adapter;
  stopWatching = adapter ? adapter.subscribe(() => void confirmHeard().catch(report)) : null;
}

/**
 * A message is a hint, never proof: any page of this origin could post one. It names the
 * account only by digest, so this window finds the account among the keys it holds and the
 * account signed in here (which may keep something before its session ends), then discards
 * only once its own adapter confirms that account is gone from this device (now, or at a
 * later session change within `HEARD_SIGN_OUT_MS`, since the other window's sign-out may
 * reach this adapter later; see `SignInAdapter.subscribe`).
 */
async function heardSignOut(data: unknown): Promise<void> {
  if (!isSignOutMessage(data)) return;
  const tags = new Set<string>();
  const session = signOutAdapter?.getSession();
  if (session?.status === "signed-in") tags.add(accountTag(session.account));
  for (const store of stores) {
    for (const key of store.keys()) {
      const tag = accountOf(key);
      if (tag) tags.add(tag);
    }
  }
  for (const tag of tags) {
    if ((await digest(tag)) === data.account) {
      heard.set(tag, Date.now() + HEARD_SIGN_OUT_MS);
      await confirmHeard();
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
    channel.onmessage = (e: MessageEvent<unknown>) => void track(heardSignOut(e.data)).catch(report);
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
    void track(heardSignOut(data)).catch(report);
  });
}

listen();
