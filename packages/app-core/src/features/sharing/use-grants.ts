import { onlineManager, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useAvailability, useRuntime } from "../../runtime";
import { readRequest, useReadRetry } from "../../shared/read-retry";
import { useSession } from "../../shell/session";
import { shouldLoadDevices } from "./devices";
import { revokeAnswer, toGrantList } from "./grants";

/** The cache key of one scope's grants read: connection kind, workspace and principal. */
function grantsKey(kind: string, workspaceId: string | null, principalId: string | null) {
  return ["devices.grants.list", kind, workspaceId, principalId] as const;
}

/**
 * Device grants for the current principal and workspace. Read under the same gate as the
 * device list (live, or labelled fixtures in a demo runtime), and only once the device
 * list itself was read, so a screen that cannot list devices asks for no grants. Nothing is
 * read unless the server reports the devices group live (`device-grants` resolves from the same
 * `devices` entry and scope as the list), so a server without the routes is never called.
 * Retries follow the shared read rule, and an offline read fails with a retry instead of
 * waiting without a word. `desktop` says whether desktop (Computer Use) grants may be
 * shown: only when the server's capability read reports `computer_use` on.
 */
export function useDeviceGrants(devicesLoaded: boolean) {
  const { transport, demo } = useRuntime();
  const availability = useAvailability("devices");
  // Live from the server, or labelled fixtures in a demo runtime (never the network).
  const grantsAvailability = useAvailability("device-grants");
  const routes = grantsAvailability === "live" || (demo && grantsAvailability === "demo");
  const desktop = useAvailability("desktop-grants") === "live";
  const workspaceId = useSession((s) => s.workspace?.id ?? null);
  const principalId = useSession((s) => s.user?.id ?? null);
  const enabled = routes && devicesLoaded && shouldLoadDevices(availability, demo) && workspaceId !== null && principalId !== null;
  const queryKey = grantsKey(transport.kind, workspaceId, principalId);
  const query = useQuery({
    queryKey,
    queryFn: async (ctx) => toGrantList(await transport.request("devices.grants.list", undefined, readRequest(ctx))),
    enabled,
    networkMode: "always",
    refetchOnReconnect: true,
    ...useReadRetry(queryKey),
  });
  return { ...query, queryKey, enabled, desktop };
}

export interface RevokeRequest {
  grantId: string;
  /** One per person's revoke action; the same key is sent again on that action's Try again. */
  idempotencyKey: string;
}

/**
 * Revokes one grant. Never optimistic and never retried automatically: the caller shows
 * a pending state until the server answers. The answer counts as done only when it
 * returns this grant no longer active (`revokeAnswer`); anything else is an unknown
 * outcome. On every outcome the grants and the device list are read again, so the screen
 * reconciles against the server. The device stays enrolled either way.
 */
export function useRevokeGrant() {
  const { transport } = useRuntime();
  const qc = useQueryClient();
  const workspaceId = useSession((s) => s.workspace?.id ?? null);
  const principalId = useSession((s) => s.user?.id ?? null);
  return useMutation({
    mutationKey: ["devices.grants.revoke", transport.kind, workspaceId, principalId],
    retry: false,
    // Send now or fail now: a paused revoke would be replayed on reconnect without the person.
    networkMode: "always",
    mutationFn: async ({ grantId, idempotencyKey }: RevokeRequest) =>
      revokeAnswer(await transport.request("devices.grants.revoke", { grantId, idempotencyKey }), grantId),
    // Online, the answer waits for the re-read so both arrive together; offline the re-read
    // cannot help, and the answer shows at once.
    onSettled: () => {
      const done = Promise.all([
        qc.invalidateQueries({ queryKey: grantsKey(transport.kind, workspaceId, principalId) }),
        qc.invalidateQueries({ queryKey: ["browser.device.list", transport.kind, workspaceId, principalId] }),
      ]);
      return onlineManager.isOnline() ? done : undefined;
    },
  });
}

/** A fresh idempotency key for one revoke action. */
export function newIdempotencyKey(): string {
  return globalThis.crypto.randomUUID();
}
