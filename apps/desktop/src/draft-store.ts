import type { DraftStore, StoredDraft } from "@dewee/app-core";
import type { HostBridge } from "./desktop-session";

/** Drafts kept across restarts by the native host, encrypted under a key in the OS secure store. */
export function createDesktopDraftStore(invoke: HostBridge["invoke"]): DraftStore {
  return {
    load: (account) => invoke<StoredDraft[]>("drafts_load", { accountId: account.id }),
    apply: (account, put, remove) => invoke<void>("drafts_apply", { accountId: account.id, put, remove }),
    purge: (account) => invoke<void>("drafts_purge", { accountId: account.id }),
  };
}
