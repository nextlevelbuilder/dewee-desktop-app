/**
 * The server an organization presets for this device, as the desktop host reports it
 * (`auth_managed_server`). Only the native host reads the policy, from where only an
 * administrator can write it, and it enforces the lock itself: this is what the screens
 * show, never what decides access. Web and PWA have none; their deployment sets the server.
 */

/** The preset server. */
export interface ManagedServerPreset {
  /** The origin, as accounts store it. */
  origin: string;
  /** The host and any port, as the person reads it: an internationalized name in Unicode. */
  host: string;
  /** This build's Dewee Cloud, so the screen selects Dewee Cloud. */
  cloud: boolean;
}

interface ManagedServerFacts {
  /** The server of the account the start did not restore because the policy excludes it. */
  restoreSkipped: string | null;
  /** Ids of stored accounts on servers the policy excludes: listed, never switched to. */
  excludedAccounts: readonly string[];
  /** The local log file that holds the reason, when the host has one. */
  log: string | null;
  /** The organization set a certificate pin that this version does not enforce. */
  pinNotEnforced: boolean;
}

export type ManagedServer = ManagedServerFacts &
  (
    | { state: "absent" }
    | { state: "set"; server: ManagedServerPreset | null; locked: boolean }
    /** Present but unusable: no server is allowed until the administrator fixes it. */
    | { state: "invalid"; source: string; problems: readonly string[] }
  );

const isString = (value: unknown): value is string => typeof value === "string";
const isStringList = (value: unknown): value is string[] => Array.isArray(value) && value.every(isString);
const nullableString = (value: unknown): string | null | undefined => (value === null ? null : isString(value) ? value : undefined);

function preset(value: unknown): ManagedServerPreset | null | undefined {
  if (value === null) return null;
  if (typeof value !== "object") return undefined;
  const { origin, host, cloud } = value as Record<string, unknown>;
  if (!isString(origin) || !isString(host) || typeof cloud !== "boolean") return undefined;
  try {
    const url = new URL(origin);
    // The host may show an internationalized name in Unicode; it must still be the origin's.
    if (url.protocol !== "https:" || url.origin !== origin) return undefined;
    if (/[/?#@\\\s]/.test(host) || new URL(`https://${host}`).host !== url.host) return undefined;
  } catch {
    return undefined;
  }
  return { origin, host, cloud };
}

/**
 * The host's answer, or null when it is not one: the screens then show no preset, and
 * the host still refuses any server its policy excludes.
 */
export function parseManagedServer(value: unknown): ManagedServer | null {
  if (typeof value !== "object" || value === null) return null;
  const v = value as Record<string, unknown>;
  const restoreSkipped = nullableString(v.restoreSkipped);
  const log = nullableString(v.log);
  if (restoreSkipped === undefined || log === undefined || !isStringList(v.excludedAccounts)) return null;
  // Shown, never enforced here: anything but `true` shows nothing.
  const facts: ManagedServerFacts = {
    restoreSkipped,
    excludedAccounts: v.excludedAccounts,
    log,
    pinNotEnforced: v.pinNotEnforced === true,
  };
  switch (v.state) {
    case "absent":
      return { state: "absent", ...facts };
    case "set": {
      const server = preset(v.server);
      if (server === undefined || typeof v.locked !== "boolean") return null;
      return { state: "set", server, locked: v.locked, ...facts };
    }
    case "invalid":
      if (!isString(v.source) || !isStringList(v.problems)) return null;
      return { state: "invalid", source: v.source, problems: v.problems, ...facts };
    default:
      return null;
  }
}

/** The one server the device may use, when the policy locks it to one. */
export function lockedServer(managed: ManagedServer | undefined): ManagedServerPreset | null {
  return managed?.state === "set" && managed.locked ? managed.server : null;
}

/** The server the policy preselects, locked or not. */
export function presetServer(managed: ManagedServer | undefined): ManagedServerPreset | null {
  return managed?.state === "set" ? managed.server : null;
}
