import { parseTrustList, parseTrustOutcome, type ServerTrustHost, type TrustOutcome } from "@dewee/app-core";
import type { Locale } from "@dewee/core";
import type { HostBridge } from "./desktop-session";

/**
 * Server certificates as the native host handles them. Only an origin and the app's
 * language go to the host; it draws and answers its own windows.
 */
export function createServerTrustHost(bridge: Pick<HostBridge, "invoke">, locale: () => Locale): ServerTrustHost {
  const ask = async (command: string, origin: string): Promise<TrustOutcome> => {
    const outcome = parseTrustOutcome(await bridge.invoke<unknown>(command, { origin, locale: locale() }));
    if (!outcome) throw new Error(`Unexpected answer from ${command}`);
    return outcome;
  };
  return {
    async list() {
      const list = parseTrustList(await bridge.invoke<unknown>("server_trust_list"));
      if (!list) throw new Error("Unexpected answer from server_trust_list");
      return list;
    },
    review: (origin) => ask("server_trust_review", origin),
    remove: (origin) => ask("server_trust_remove", origin),
  };
}
