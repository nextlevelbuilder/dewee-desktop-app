/**
 * The devices group's routes of the first-party client contract
 * (`/api/client/v1/workspaces/{id}/devices…`) under the one rule every host applies: the web
 * Worker and the clients here, the desktop host in Rust (`devices`, `device_revoke` in
 * `auth/session.rs`). This module has no imports, so the Worker can apply the same rule without
 * bundling the rest of the core package.
 *
 * Served upstream, all behind the `devices` scope and the workspace's devices flag, for the
 * signed-in person's own devices only:
 * - `GET devices` answers `{devices: [{kind, id, name, platform, broker_version, last_seen_at,
 *   state}]}`, `state` one of `online`, `offline`, `revoked`.
 * - `GET devices/grants` answers `{grants: [...]}`, the active grants on those devices.
 * - `POST devices/{device_id}/revoke` ends the device's enrolment, its grants and its session, and
 *   answers `{device}` with `state: "revoked"`.
 * - `POST devices/grants/{grant_id}/revoke` ends one grant, leaves the device enrolled, and
 *   answers `{grant}`.
 * Neither read takes a query. Each revoke takes no fields (`{}`) and a required
 * `Idempotency-Key` header.
 */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** A device or device grant id: a UUID in any case, never trimmed. */
export function isDeviceRouteId(v: unknown): v is string {
  return typeof v === "string" && UUID.test(v);
}

/**
 * The key one revoke is sent under: a UUID in any case, never trimmed. This client makes one when
 * the person confirms and sends it again only on that action's Try again. The upstream takes any
 * 1 to 128 printable ASCII characters; both hosts take only a UUID.
 */
export function isDeviceRevokeKey(v: unknown): v is string {
  return typeof v === "string" && UUID.test(v);
}

/** The upstream's largest revoke request body, in bytes. */
export const DEVICE_REVOKE_BODY_MAX = 1024;
