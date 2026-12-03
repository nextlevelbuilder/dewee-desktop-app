import { type ManagedServer, parseManagedServer } from "@dewee/app-core";
import type { HostBridge } from "./desktop-session";

/**
 * Longest the first render waits for the host's answer. The host may read the secure store
 * to name excluded accounts, and a store that does not answer must never leave the window
 * blank.
 */
export const MANAGED_SERVER_WAIT_MS = 3000;

/**
 * The server policy the native host read at start, for the sign-in screen and Settings.
 * A host that cannot answer, does not answer within `MANAGED_SERVER_WAIT_MS`, or sends an
 * answer that is not one counts as no policy for the screens: the host still enforces
 * whatever it read, so a fault never opens a server.
 */
export async function loadManagedServer(bridge: HostBridge): Promise<ManagedServer | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<"late">((resolve) => {
    timer = setTimeout(() => resolve("late"), MANAGED_SERVER_WAIT_MS);
  });
  try {
    const value = await Promise.race([bridge.invoke<unknown>("auth_managed_server"), late]);
    if (value === "late") {
      console.warn(`Dewee went on without the managed server policy: the host did not answer within ${MANAGED_SERVER_WAIT_MS} ms`);
      return null;
    }
    const managed = parseManagedServer(value);
    if (!managed) console.warn("Dewee ignored an unexpected managed server answer from the host");
    return managed;
  } catch (error) {
    console.warn("Dewee could not read the managed server policy", error);
    return null;
  } finally {
    clearTimeout(timer);
  }
}
