import { DRAFT_MAX_AGE_MS, type DraftAccount, type DraftStore, type StoredDraft } from "@dewee/app-core";

/**
 * Drafts kept across restarts in IndexedDB, one record each, encrypted with an AES-GCM key that
 * the browser stores and never hands to script (non-extractable). Account and conversation are
 * named only by digest; the ids are inside the ciphertext.
 *
 * What this protects against is someone reading the stored records, not script running on this
 * origin or someone holding the whole browser profile. Each record also carries when it was last
 * written, so one older than `DRAFT_MAX_AGE_MS` is deleted even if its account never returns.
 *
 * Every purge moves the account's epoch on. A tab writes only under the epoch it loaded, so a tab
 * that has not yet heard of a sign-out in another one cannot put the drafts back.
 */

export const DRAFT_DB = "dewee-drafts";
const KEYS = "keys";
const DRAFTS = "drafts";
const EPOCHS = "epochs";

interface Row {
  account: string;
  draft: string;
  iv: Uint8Array<ArrayBuffer>;
  data: ArrayBuffer;
  /** When it was last written. */
  at: number;
}

const bytes = (text: string) => new TextEncoder().encode(text);

async function digest(text: string): Promise<string> {
  const hash = await crypto.subtle.digest("SHA-256", bytes(text));
  return Array.from(new Uint8Array(hash), (b) => b.toString(16).padStart(2, "0")).join("");
}

const accountDigest = (a: DraftAccount) => digest(JSON.stringify([a.server, a.where, a.id]));

const request = <T>(r: IDBRequest<T>): Promise<T> =>
  new Promise((resolve, reject) => {
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });

const finished = (tx: IDBTransaction): Promise<void> =>
  new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error ?? new Error("the draft store aborted the write"));
    tx.onerror = () => reject(tx.error);
  });

/** All rows of one account: an array key sorts after every string. */
const rowsOf = (account: string) => IDBKeyRange.bound([account], [account, []]);

export function createWebDraftStore(factory: IDBFactory = indexedDB): DraftStore {
  let database: Promise<IDBDatabase> | null = null;
  let secret: Promise<CryptoKey> | null = null;
  /** The epoch each account was loaded under. */
  const loaded = new Map<string, number>();

  function open(): Promise<IDBDatabase> {
    database ??= new Promise<IDBDatabase>((resolve, reject) => {
      const r = factory.open(DRAFT_DB, 1);
      r.onupgradeneeded = () => {
        r.result.createObjectStore(KEYS);
        r.result.createObjectStore(EPOCHS);
        r.result.createObjectStore(DRAFTS, { keyPath: ["account", "draft"] });
      };
      r.onsuccess = () => resolve(r.result);
      r.onerror = () => reject(r.error);
    }).catch((error: unknown) => {
      database = null;
      throw error;
    });
    return database;
  }

  async function storedKey(db: IDBDatabase): Promise<CryptoKey | undefined> {
    return request<CryptoKey | undefined>(db.transaction(KEYS).objectStore(KEYS).get("drafts"));
  }

  function key(db: IDBDatabase): Promise<CryptoKey> {
    secret ??= (async () => {
      const kept = await storedKey(db);
      if (kept) return kept;
      const made = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
      try {
        const tx = db.transaction(KEYS, "readwrite");
        tx.objectStore(KEYS).add(made, "drafts");
        await finished(tx);
        return made;
      } catch (error) {
        // Another tab made it first.
        const theirs = await storedKey(db);
        if (theirs) return theirs;
        throw error;
      }
    })().catch((error: unknown) => {
      secret = null;
      throw error;
    });
    return secret;
  }

  const params = (account: string, draft: string, iv: Uint8Array<ArrayBuffer>): AesGcmParams => ({
    name: "AES-GCM",
    iv,
    additionalData: bytes(`${account}\n${draft}`),
  });

  /** Deletes what any account left longer ago than drafts are kept. */
  async function sweep(db: IDBDatabase): Promise<void> {
    const tx = db.transaction(DRAFTS, "readwrite");
    const done = finished(tx);
    const cursor = tx.objectStore(DRAFTS).openCursor();
    cursor.onsuccess = () => {
      const found = cursor.result;
      if (!found) return;
      if (Date.now() - (found.value as Row).at > DRAFT_MAX_AGE_MS) found.delete();
      found.continue();
    };
    await done;
  }

  return {
    async load(who) {
      const db = await open();
      await sweep(db).catch((error: unknown) => console.warn("Old saved drafts were not deleted", error));
      const account = await accountDigest(who);
      const secretKey = await key(db);
      const tx = db.transaction([DRAFTS, EPOCHS]);
      const [epoch, rows] = await Promise.all([
        request<number | undefined>(tx.objectStore(EPOCHS).get(account)),
        request<Row[]>(tx.objectStore(DRAFTS).getAll(rowsOf(account))),
      ]);
      loaded.set(account, epoch ?? 0);
      const found: StoredDraft[] = [];
      for (const row of rows) {
        try {
          const plain = await crypto.subtle.decrypt(params(account, row.draft, row.iv), secretKey, row.data);
          const draft = JSON.parse(new TextDecoder().decode(plain)) as StoredDraft;
          if (typeof draft.key === "string" && typeof draft.value === "string") found.push(draft);
        } catch (error) {
          console.warn("A saved draft could not be read and was left out", error);
        }
      }
      return found;
    },

    async apply(who, put, remove) {
      const db = await open();
      const account = await accountDigest(who);
      const secretKey = await key(db);
      // Encrypted before the transaction opens: it would close while waiting.
      const rows: Row[] = await Promise.all(
        put.map(async (item) => {
          const draft = await digest(item.key);
          const iv = crypto.getRandomValues(new Uint8Array(12));
          const data = await crypto.subtle.encrypt(params(account, draft, iv), secretKey, bytes(JSON.stringify(item)));
          return { account, draft, iv, data, at: Date.now() };
        }),
      );
      const gone = await Promise.all(remove.map(digest));
      const tx = db.transaction([DRAFTS, EPOCHS], "readwrite");
      const done = finished(tx);
      const current = tx.objectStore(EPOCHS).get(account);
      current.onsuccess = () => {
        if (loaded.get(account) !== ((current.result as number | undefined) ?? 0)) {
          tx.abort();
          return;
        }
        for (const row of rows) tx.objectStore(DRAFTS).put(row);
        for (const draft of gone) tx.objectStore(DRAFTS).delete([account, draft]);
      };
      await done;
    },

    async purge(who) {
      const db = await open();
      const account = await accountDigest(who);
      loaded.delete(account);
      const tx = db.transaction([DRAFTS, EPOCHS], "readwrite");
      const done = finished(tx);
      const current = tx.objectStore(EPOCHS).get(account);
      current.onsuccess = () => {
        tx.objectStore(EPOCHS).put(((current.result as number | undefined) ?? 0) + 1, account);
        tx.objectStore(DRAFTS).delete(rowsOf(account));
      };
      await done;
    },
  };
}
