import type { SignedInAccount } from "../start/sign-in-flow";
import { draftNote, isDraftHeld, keptDrafts, onDraftsChange, restoreDraft, savedDraftsChanged, setSavedDraftCheck } from "./drafts";
import { draftHoldsSecret } from "./secret-text";
import { keepUntilSignOut, keyBelongsTo } from "./verified-key";

/**
 * Keeps verified drafts on the device so they survive a restart. The host supplies the store (an
 * encrypted file on desktop, IndexedDB on web); this module decides what goes into it:
 *
 * - only drafts under a verified identity (server, account, user, workspace and conversation),
 *   never one typed before the identity was known;
 * - never a draft that looks like it holds a password or key (`draftHoldsSecret`), nor one held
 *   back (a first message that may have been sent);
 * - nothing older than `DRAFT_MAX_AGE_MS`, and no more than the memory caps of `drafts.ts`;
 * - nothing of an account once it signs out on purpose: its whole store is purged. A session
 *   that expires or is revoked keeps it, hidden until the same identity signs in again.
 *
 * Attached files are not saved. A store that fails leaves drafts in memory only, and they keep
 * counting as unsent work.
 */

/** The account a store call is about: the adapter's id, and the tag that sets servers apart. */
export interface DraftAccount {
  server: string;
  where: string;
  id: string;
}

export interface StoredDraft {
  /** A verified key (`verifiedKey`). */
  key: string;
  /** Opaque to the store. */
  value: string;
}

/** Where a host keeps drafts, encrypted at rest. Every method rejects when it cannot. */
export interface DraftStore {
  load(account: DraftAccount): Promise<StoredDraft[]>;
  apply(account: DraftAccount, put: StoredDraft[], remove: string[]): Promise<void>;
  purge(account: DraftAccount): Promise<void>;
}

export const DRAFT_SAVE_DELAY_MS = 250;
export const DRAFT_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

interface Saved {
  account: DraftAccount;
  /** What the store holds, as key to the signature of the draft saved. */
  drafts: Map<string, string>;
  ready: boolean;
  loading: Promise<void>;
}

let store: DraftStore | null = null;
const accounts = new Map<string, Saved>();
const tagOf = (a: DraftAccount): string => JSON.stringify([a.server, a.where, a.id]);
const signature = (text: string, note: string): string => JSON.stringify([text, note]);
/** Store writes run one after another, so a purge never lands before an earlier save. */
let queue: Promise<unknown> = Promise.resolve();
let timer: ReturnType<typeof setTimeout> | undefined;
let soon = false;

function enqueue<T>(work: () => Promise<T>): Promise<T> {
  const next = queue.then(work);
  queue = next.catch(() => {});
  return next;
}

const belongs = (key: string, a: DraftAccount): boolean => keyBelongsTo(key, a as SignedInAccount);

/** The text a person wrote in a kept value: a room keeps its words inside an envelope. */
function written(key: string, value: string): string {
  try {
    const part = (JSON.parse(key) as unknown[])[5];
    if (typeof part !== "string" || !part.startsWith("native/")) return value;
    const d = JSON.parse(value) as { text?: unknown; pending?: { body_md?: unknown } };
    return `${typeof d.text === "string" ? d.text : ""}\n${typeof d.pending?.body_md === "string" ? d.pending.body_md : ""}`;
  } catch {
    return value;
  }
}

/** True when this draft may go to the store as it reads now. */
const saveable = (key: string, value: string): boolean => !isDraftHeld(key) && !draftHoldsSecret(written(key, value));

setSavedDraftCheck((key) => {
  for (const saved of accounts.values()) {
    const at = saved.drafts.get(key);
    if (at === undefined) continue;
    for (const [k, text] of keptDrafts()) if (k === key) return at === signature(text, draftNote(k));
  }
  return false;
});

interface Change {
  put: StoredDraft[];
  remove: string[];
  signatures: [string, string][];
}

function changesFor(saved: Saved): Change {
  const change: Change = { put: [], remove: [], signatures: [] };
  const wanted = new Set<string>();
  for (const [key, text] of keptDrafts()) {
    if (!belongs(key, saved.account) || !saveable(key, text)) continue;
    wanted.add(key);
    const note = draftNote(key);
    const now = signature(text, note);
    if (saved.drafts.get(key) === now) continue;
    change.put.push({ key, value: JSON.stringify({ text, note, at: Date.now() }) });
    change.signatures.push([key, now]);
  }
  for (const key of saved.drafts.keys()) if (!wanted.has(key)) change.remove.push(key);
  return change;
}

/** Writes what changed to the store now; the timer, a page going away and tests call it. */
export function flushDrafts(): Promise<void> {
  clearTimeout(timer);
  timer = undefined;
  soon = false;
  return enqueue(async () => {
    let wrote = false;
    for (const [tag, saved] of accounts) {
      if (!store || !saved.ready) continue;
      const { put, remove, signatures } = changesFor(saved);
      if (!put.length && !remove.length) continue;
      try {
        await store.apply(saved.account, put, remove);
      } catch (error) {
        console.warn("Drafts were not saved on this device", error);
        continue;
      }
      // Signed out while it was written: the purge queued behind this removes it.
      if (accounts.get(tag) !== saved) continue;
      for (const [key, now] of signatures) saved.drafts.set(key, now);
      for (const key of remove) saved.drafts.delete(key);
      wrote = true;
    }
    if (wrote) savedDraftsChanged();
  });
}

function schedule(): void {
  if (!store || accounts.size === 0) return;
  // Something saved that must not stay (sent, cleared, or now a secret) goes at once.
  const kept = new Map(keptDrafts());
  const urgent = [...accounts.values()].some((saved) =>
    [...saved.drafts.keys()].some((key) => {
      const text = kept.get(key);
      return text === undefined || !saveable(key, text);
    }),
  );
  if (urgent && !soon) {
    clearTimeout(timer);
    soon = true;
    timer = setTimeout(() => void flushDrafts(), 0);
  } else if (!urgent) {
    clearTimeout(timer);
    soon = false;
    timer = setTimeout(() => void flushDrafts(), DRAFT_SAVE_DELAY_MS);
  }
}

onDraftsChange(schedule);
if (typeof window !== "undefined") window.addEventListener("pagehide", () => void flushDrafts());

keepUntilSignOut({
  // So a sign-out heard from another window finds an account known only by what is saved.
  keys: () => [...accounts.values()].flatMap((s) => [...s.drafts.keys()]),
  discard() {},
  signedOut(account) {
    accounts.delete(tagOf(account));
    const current = store;
    return current ? enqueue(() => current.purge(account)) : Promise.resolve();
  },
});

/** Sets the host's store (none: drafts stay in memory only). */
export function configureDraftStore(next: DraftStore | null): void {
  if (next === store) return;
  store = next;
  accounts.clear();
  clearTimeout(timer);
  soon = false;
}

function parse(value: string): { text: string; note: string; at: number } | null {
  try {
    const d = JSON.parse(value) as { text?: unknown; note?: unknown; at?: unknown };
    if (typeof d.text !== "string" || typeof d.note !== "string" || typeof d.at !== "number") return null;
    return { text: d.text, note: d.note, at: d.at };
  } catch {
    return null;
  }
}

async function load(from: DraftStore, saved: Saved): Promise<void> {
  const records = await enqueue(() => from.load(saved.account));
  if (accounts.get(tagOf(saved.account)) !== saved) return;
  const found = records
    .filter((r) => belongs(r.key, saved.account))
    .map((r) => ({ key: r.key, draft: parse(r.value) }))
    .sort((a, b) => (a.draft?.at ?? 0) - (b.draft?.at ?? 0));
  for (const { key, draft } of found) {
    // Unreadable or too old: listed as saved and not restored, so the next write removes it.
    if (!draft || Date.now() - draft.at > DRAFT_MAX_AGE_MS || draftHoldsSecret(written(key, draft.text))) {
      saved.drafts.set(key, "");
    } else if (restoreDraft(key, draft.text, draft.note)) {
      saved.drafts.set(key, signature(draft.text, draft.note));
    } else {
      // Written or cleared before the load answered: what is in memory stands, so the next write
      // saves it over this record, or removes the record when nothing is left.
      saved.drafts.set(key, "");
    }
  }
  saved.ready = true;
  schedule();
  savedDraftsChanged();
}

/** True once `account`'s saved drafts are back in memory, or there is nothing to wait for. */
export function draftsRestored(account: DraftAccount): boolean {
  return !store || accounts.get(tagOf(account))?.ready === true;
}

/**
 * Brings `account`'s saved drafts back, in every workspace of it, once per sign-in. Rejects when
 * the store cannot be read; nothing of that account is saved or removed then, until a later call.
 */
export function restoreDrafts(account: DraftAccount): Promise<void> {
  const from = store;
  if (!from) return Promise.resolve();
  const tag = tagOf(account);
  const known = accounts.get(tag);
  if (known) return known.loading;
  const saved: Saved = {
    account: { server: account.server, where: account.where, id: account.id },
    drafts: new Map(),
    ready: false,
    loading: Promise.resolve(),
  };
  accounts.set(tag, saved);
  saved.loading = load(from, saved).catch((error: unknown) => {
    if (accounts.get(tag) === saved) accounts.delete(tag);
    throw error;
  });
  return saved.loading;
}

/** True when drafts of `key` are kept on the device (its account's store answered). */
export function draftsKeptOnDevice(key: string | null): boolean {
  return key !== null && [...accounts.values()].some((s) => s.ready && belongs(key, s.account));
}
