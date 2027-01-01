import { useCallback, useSyncExternalStore } from "react";
import { useRuntime } from "../../runtime";
import type { CertificateWarning } from "./server-trust";

/** The standing certificate warning of the signed-in server; always null where the host cannot tell. */
export function useCertificateWarning(): CertificateWarning | null {
  const refusal = useRuntime().serverTrust?.refusal;
  const subscribe = useCallback((listener: () => void) => refusal?.subscribe(listener) ?? (() => {}), [refusal]);
  const snapshot = () => refusal?.get() ?? null;
  return useSyncExternalStore(subscribe, snapshot, snapshot);
}
