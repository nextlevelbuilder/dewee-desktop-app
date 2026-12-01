import type { ServerInfo, SignInError } from "../../features/start/sign-in-flow";
import { useT } from "../../runtime";
import { loginMessages } from "./messages";

/** Human explanation for each sign-in failure. */
export function useErrorText() {
  const t = useT(loginMessages);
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
        return t("errSecureStore");
      case "failed":
        return t("errFailed");
    }
  };
}
