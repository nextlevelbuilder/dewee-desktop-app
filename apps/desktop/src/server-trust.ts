import { type CertificateRefusal, parseTrustList, parseTrustOutcome, type ServerTrustHost, type TrustOutcome } from "@dewee/app-core";
import type { Locale } from "@dewee/core";
import type { HostBridge } from "./desktop-session";

/**
 * Server certificates as the native host handles them. Only an origin and the app's
 * language go to the host; it draws and answers its own windows.
 */
export function createServerTrustHost(
  bridge: Pick<HostBridge, "invoke">,
  locale: () => Locale,
  refusal?: CertificateRefusal,
): ServerTrustHost {
  const ask = async (command: string, origin: string): Promise<TrustOutcome> => {
    const outcome = parseTrustOutcome(await bridge.invoke<unknown>(command, { origin, locale: locale() }));
    if (!outcome) throw new Error(`Unexpected answer from ${command}`);
    return outcome;
  };
  return {
    ...(refusal ? { refusal } : {}),
    async list() {
      const list = parseTrustList(await bridge.invoke<unknown>("server_trust_list"));
      if (!list) throw new Error("Unexpected answer from server_trust_list");
      return list;
    },
    async review(origin) {
      const outcome = await ask("server_trust_review", origin);
      // The certificate may have been fixed, or installed on this computer, while the window was open.
      if (outcome !== "already-open") refusal?.recheck();
      return outcome;
    },
    async remove(origin) {
      const outcome = await ask("server_trust_remove", origin);
      // The warning names a requirement that no longer stands; the next request checks again.
      if (outcome === "removed") refusal?.forget(origin);
      return outcome;
    },
  };
}
