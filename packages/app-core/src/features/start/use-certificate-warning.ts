import { useCallback, useMemo, useSyncExternalStore } from "react";
import { useRuntime, useT } from "../../runtime";
import { shellMessages } from "../../shell/messages";
import type { CertificateWarning } from "./server-trust";

/** The standing certificate warning of the signed-in server; always null where the host cannot tell. */
export function useCertificateWarning(): CertificateWarning | null {
  const refusal = useRuntime().serverTrust?.refusal;
  const subscribe = useCallback((listener: () => void) => refusal?.subscribe(listener) ?? (() => {}), [refusal]);
  const snapshot = () => refusal?.get() ?? null;
  return useSyncExternalStore(subscribe, snapshot, snapshot);
}

/**
 * The words of a failure notice while a certificate warning stands: a refused certificate is
 * never a connection to check, nor an answer the server gave. Without a warning, the notice's
 * own words pass through.
 */
export function useCertificateCopy(): { title(own: string): string; body(own: string): string } {
  const refused = useCertificateWarning() !== null;
  const t = useT(shellMessages);
  // The same object until the words change, so an effect may depend on it.
  return useMemo(
    () => ({
      title: (own: string) => (refused ? t("capCertificateTitle") : own),
      body: (own: string) => (refused ? t("capCertificateBody") : own),
    }),
    [refused, t],
  );
}
