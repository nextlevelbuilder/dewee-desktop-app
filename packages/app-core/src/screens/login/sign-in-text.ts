import { lockedServer } from "../../features/start/managed-server";
import { type SecureStoreKind, type SignedOutNotice, useSignInAdapter } from "../../features/start/sign-in-adapter";
import type { ServerInfo, SignInError } from "../../features/start/sign-in-flow";
import { useRuntime, useT } from "../../runtime";
import { loginMessages } from "./messages";

const STORE_NAME = {
  keychain: "storeKeychain",
  "credential-manager": "storeCredentialManager",
  "secret-service": "storeSecretService",
} as const satisfies Record<SecureStoreKind, keyof (typeof loginMessages)["en"]>;

/** The name of the secure store the current adapter uses, as the person knows it. */
function useStoreName(): string {
  const t = useT(loginMessages);
  const kind = useSignInAdapter().adapter?.secureStore;
  return t(kind ? STORE_NAME[kind] : "storeGeneric");
}

/** What to tell the person about how their last session ended. */
export function useNoticeText() {
  const t = useT(loginMessages);
  const store = useStoreName();
  const entry = useSignInAdapter().adapter?.secureStoreEntry;
  return (notice: SignedOutNotice): string => {
    switch (notice) {
      case "local-copy-pending":
        return t("noticeLocalCopyPending", { store });
      case "local-copy-kept":
        // Name the entries only when the host said which: a beta build keeps its own.
        return entry
          ? `${t("noticeLocalCopyKept", { store })} ${t("noticeDeleteEntries", { store, entry })}`
          : t("noticeLocalCopyKept", { store });
      case "record-unreadable":
        return t("noticeRecordUnreadable");
      case "record-unavailable":
        return t("noticeRecordUnavailable");
      case "ended-for-safety":
        return t("noticeEndedForSafety");
    }
  };
}

/** Human explanation for each sign-in failure. */
export function useErrorText() {
  const t = useT(loginMessages);
  const store = useStoreName();
  // The server the organization allows, not the one the person tried.
  const allowed = lockedServer(useRuntime().managedServer);
  return (error: SignInError, host: string | null, server?: ServerInfo | null): string => {
    switch (error) {
      case "invalid-address":
        return t("errInvalid");
      case "not-https":
        return t("errNotHttps");
      case "unreachable":
        return t("errUnreachable", { host: host ?? "" });
      case "not-offered":
        return t("errNotOffered", { host: host ?? "" });
      case "unsupported-version":
        return t("errVersion", { version: server?.version ?? "?", required: server?.requiredVersion ?? "?" });
      case "expired":
        return t("errExpired");
      case "denied":
        return t("errDenied");
      case "secure-store":
        return t("errSecureStore", { store });
      case "account-limit":
        return t("errAccountLimit");
      case "local-check":
        return t("errLocalCheck");
      case "managed-server":
        return allowed ? t("errManagedServer", { host: allowed.host }) : t("errManagedServerNone");
      case "failed":
        return t("errFailed");
    }
  };
}
