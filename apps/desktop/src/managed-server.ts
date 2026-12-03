import { type ManagedServer, parseManagedServer } from "@dewee/app-core";
import type { HostBridge } from "./desktop-session";

/**
 * The server policy the native host read at start, for the sign-in screen and Settings.
 * A host that cannot answer, or an answer that is not one, counts as no policy for the
 * screens: the host still enforces whatever it read, so a fault never opens a server.
 */
export async function loadManagedServer(bridge: HostBridge): Promise<ManagedServer | null> {
  try {
    const value = await bridge.invoke<unknown>("auth_managed_server");
    const managed = parseManagedServer(value);
    if (!managed) console.warn("Dewee ignored an unexpected managed server answer from the host");
    return managed;
  } catch (error) {
    console.warn("Dewee could not read the managed server policy", error);
    return null;
  }
}
