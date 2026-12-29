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

/**
 * What to tell the person about how a session ended. With `account`, the sign-out was of
 * that stored account, not of the session in use; the states and wording are the same.
 */
export function useNoticeText() {
  const t = useT(loginMessages);
  const store = useStoreName();
  const entry = useSignInAdapter().adapter?.secureStoreEntry;
  return (notice: SignedOutNotice, account?: string): string => {
    switch (notice) {
      case "local-copy-pending":
        return account ? t("noticeLocalCopyPendingFor", { account, store }) : t("noticeLocalCopyPending", { store });
      case "local-copy-kept": {
        const kept = account ? t("noticeLocalCopyKeptFor", { account, store }) : t("noticeLocalCopyKept", { store });
        // Name the entries only when the host said which: a beta build keeps its own.
        return entry ? `${kept} ${t("noticeDeleteEntries", { store, entry })}` : kept;
      }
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
  const managed = useRuntime().managedServer;
  // The server the organization allows, not the one the person tried.
  const allowed = lockedServer(managed);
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
      case "certificate-untrusted":
        return t("errCertificateUntrusted", { host: host ?? "" });
      case "certificate-changed":
        return t("errCertificateChanged", { host: host ?? "" });
      case "managed-server":
        if (allowed) return t("errManagedServer", { host: allowed.host });
        // Without the host's answer, say only that the server is not allowed.
        return managed?.state === "invalid" ? t("errManagedServerNone") : t("errManagedServerUnknown");
      case "failed":
        return t("errFailed");
    }
  };
}
