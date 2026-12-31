import { useSyncExternalStore } from "react";
import { VISIBLE } from "./agent-name";

/**
 * What the desktop host shows of Computer Use (`apps/desktop/src-tauri/src/computer_use`).
 * Display state only: the host keeps the sign-in, the relay key and the consent prompt, and
 * nothing here can answer a consent request or grant anything.
 */
export type ComputerUseStatus = "off" | "starting" | "running" | "unavailable";

/** Why Computer Use cannot run on this device now. */
export type ComputerUseUnavailable =
  | "not-in-this-build"
  | "unsupported-platform"
  | "macos-too-old"
  | "missing"
  | "could-not-start"
  | "ended-early"
  | "no-answer"
  | "capability-off"
  | "provider-unavailable"
  | "failed"
  | "kept-ending"
  | "gateway-address-refused"
  /** The virtual screen only: no X server to run it on (Xvfb) is installed, or it would not start. */
  | "virtual-display-missing";

/** Why the device is not connected to the Gateway while Computer Use runs. */
export type ComputerUseNotConnected =
  | "no-socket-configured"
  | "insecure-socket"
  | "enrolment-refused"
  | "secure-store"
  | "sign-in-again"
  | "server-unavailable"
  | "server-refused";

/**
 * An approval the person gave that did not take effect: `not-created` (the agent has to ask
 * again) or `approve-again` (access has to be approved again).
 */
export type ComputerUseGrantFailed = "not-created" | "approve-again";

/**
 * What is wrong with the native window that says who has access, while an agent holds it:
 * `may-be-covered` (this system does not say whether another window is over it) or
 * `not-shown` (it is not on screen, so the host lets no agent do anything).
 */
export type ComputerUseIndicator = "may-be-covered" | "not-shown";

/** The times, in minutes, the person may keep the computer awake for (`keep_awake::CHOICES_MIN`). */
export const KEEP_AWAKE_MINUTES = [30, 60, 120, 240] as const;
export type KeepAwakeMinutes = (typeof KEEP_AWAKE_MINUTES)[number];
export const KEEP_AWAKE_PRESET: KeepAwakeMinutes = 60;

/**
 * Why keeping awake ended without the person asking: the time ran out, the screen was locked,
 * or this system would not be kept awake (or does not say when it is locked).
 */
export type ComputerUseKeepAwakeEnded = "expired" | "locked" | "unavailable";

/** The system the host runs on, for the words that differ between them. */
export type ComputerUsePlatform = "macos" | "linux" | "windows" | "other";

/** The strongest access an agent holds now, and how many permissions are live beside it. */
export interface ComputerUseGrant {
  agentId: string;
  /**
   * The agent's name in the request the person approved: untrusted, already plain, bounded and
   * safe to put in quotes. Left out when it has no visible character.
   */
  agentName?: string;
  mode: { access: string; presence: string };
  resource: string;
  actions: readonly string[];
  /** Unix milliseconds. */
  expiresAtMs: number;
  /** How many permissions are live, this one included. */
  liveGrants: number;
  /** How many agents hold them, this one's included. */
  liveAgents: number;
}

/** One live grant, listed so the person can end it and keep the others. */
export type ComputerUseLiveGrant = Omit<ComputerUseGrant, "liveGrants" | "liveAgents"> & { grantId: string };

/**
 * The virtual screen (Linux): a second desktop beside the person's, with its own opt-in, grants
 * and consent. It runs only while Computer Use on the computer itself does, and Stop, Pause,
 * Resume and Try again reach both.
 */
export interface ComputerUseVirtualScreen {
  optIn: boolean;
  status: ComputerUseStatus;
  unavailable?: ComputerUseUnavailable;
  notConnected?: ComputerUseNotConnected;
  stopped: boolean;
  paused: boolean;
  activeGrant?: ComputerUseGrant;
  /** Every live grant on this screen; left out when none, or the host does not list them. */
  grants?: readonly ComputerUseLiveGrant[];
  grantFailed?: ComputerUseGrantFailed;
  /** What is wrong with the window that shows its access; `not-shown` holds its agent. */
  indicator?: ComputerUseIndicator;
}

export interface ComputerUseView {
  platform: ComputerUsePlatform;
  optIn: boolean;
  /** `unconfirmed`: reads of the switch have failed for a while, so Computer Use is stopped. */
  serverSwitch: "unknown" | "on" | "off" | "unconfirmed";
  status: ComputerUseStatus;
  unavailable?: ComputerUseUnavailable;
  relay?: "connecting" | "attached" | "offline";
  notConnected?: ComputerUseNotConnected;
  stopped: boolean;
  paused: boolean;
  /** Who paused it: the person, or a takeover of the mouse or keyboard. Left out when unknown. */
  pausedBy?: "person" | "takeover";
  /** The server's certificate did not match its pins, so this computer is not connected. */
  certificateRefused?: boolean;
  activeGrant?: ComputerUseGrant;
  /** Every live grant on the computer; left out when none, or the host does not list them. */
  grants?: readonly ComputerUseLiveGrant[];
  lastActivity?: { action: string; atMs: number };
  grantFailed?: ComputerUseGrantFailed;
  /** Left out when the native indicator is on screen, or no agent has access. */
  indicator?: ComputerUseIndicator;
  /**
   * The person's choice to keep the computer awake, for one session of access. `holding`: the
   * system is held awake now, which is only while an agent holds access.
   */
  keepAwake?: { untilMs: number; holding: boolean };
  keepAwakeEnded?: ComputerUseKeepAwakeEnded;
  /** The person removed this computer in the app, which turned the opt-in off. */
  removedHere?: boolean;
  /** Left out where this system has no virtual screen (any but Linux). */
  virtualScreen?: ComputerUseVirtualScreen;
}

/** A macOS permission Computer Use needs. */
export type ComputerUsePermission = "accessibility" | "screen-recording";

/**
 * Where a permission stands: `needed` (not asked yet: the button shows macOS's prompt),
 * `asked` (still off: the button opens its System Settings pane) or `granted`.
 */
export type ComputerUsePermissionStep = "granted" | "needed" | "asked";

export interface ComputerUsePermissions {
  accessibility: ComputerUsePermissionStep;
  screenRecording: ComputerUsePermissionStep;
}

const STEPS: ReadonlySet<string> = new Set<ComputerUsePermissionStep>(["granted", "needed", "asked"]);

/** The host's permission steps, checked: anything it does not know reads as none. */
export function parseComputerUsePermissions(raw: unknown): ComputerUsePermissions | null {
  if (typeof raw !== "object" || raw === null) return null;
  const { accessibility, screenRecording } = raw as Record<string, unknown>;
  if (typeof accessibility !== "string" || !STEPS.has(accessibility)) return null;
  if (typeof screenRecording !== "string" || !STEPS.has(screenRecording)) return null;
  return { accessibility, screenRecording } as ComputerUsePermissions;
}

/** The desktop host's Computer Use, as the app uses it. */
export interface ComputerUseHost {
  view(): ComputerUseView;
  subscribe(listener: () => void): () => void;
  /** Turns the person's opt-in on this device on or off. Rejects when it could not be saved. */
  setOptIn(on: boolean): Promise<void>;
  /**
   * Turns the virtual screen's own opt-in on or off. Rejects when it could not be saved, or
   * Computer Use itself is off. Absent in hosts without one.
   */
  setVirtualScreen?(on: boolean): Promise<void>;
  /** Stops everything at once. A local call: it never waits on the network. */
  stop(): void;
  /** Ends one grant at once and leaves the others. Absent in hosts that cannot. */
  stopGrant?(grantId: string): void;
  /** Ends the agent's running action and starts no other until resume; access stays. */
  pause(): void;
  resume(): void;
  /** Try again after Computer Use showed as unavailable. */
  retry(): void;
  /** The person has read that an approval did not take effect. */
  dismissGrantFailed(): void;
  /**
   * Keeps the computer awake for that long while an agent holds access; null turns it off.
   * Absent in hosts that cannot.
   */
  keepAwake?(minutes: KeepAwakeMinutes | null): void;
  /**
   * Where the macOS permissions stand; null where there is nothing to show (not macOS, or no
   * broker in this build). Never prompts. Absent in hosts without the steps.
   */
  permissions?(): Promise<ComputerUsePermissions | null>;
  /** macOS's own prompt the first time, then the permission's System Settings pane. */
  requestPermission?(permission: ComputerUsePermission): Promise<void>;
  /**
   * Quits and reopens Dewee, which macOS needs before a new Screen Recording grant applies.
   * Resolves `unsent-work` when the host refused because unsent work would be lost; rejects
   * on failure.
   */
  restartApp?(): Promise<"restarting" | "unsent-work">;
}

export const COMPUTER_USE_OFF: ComputerUseView = {
  platform: "other",
  optIn: false,
  serverSwitch: "unknown",
  status: "off",
  stopped: false,
  paused: false,
};

const STATUSES: ReadonlySet<string> = new Set<ComputerUseStatus>(["off", "starting", "running", "unavailable"]);
const UNAVAILABLE: ReadonlySet<string> = new Set<ComputerUseUnavailable>([
  "not-in-this-build",
  "unsupported-platform",
  "macos-too-old",
  "missing",
  "could-not-start",
  "ended-early",
  "no-answer",
  "capability-off",
  "provider-unavailable",
  "failed",
  "kept-ending",
  "gateway-address-refused",
  "virtual-display-missing",
]);
const NOT_CONNECTED: ReadonlySet<string> = new Set<ComputerUseNotConnected>([
  "no-socket-configured",
  "insecure-socket",
  "enrolment-refused",
  "secure-store",
  "sign-in-again",
  "server-unavailable",
  "server-refused",
]);
const PLATFORMS: ReadonlySet<string> = new Set<ComputerUsePlatform>(["macos", "linux", "windows", "other"]);
const SWITCHES: ReadonlySet<string> = new Set(["unknown", "on", "off", "unconfirmed"]);
const RELAYS: ReadonlySet<string> = new Set(["connecting", "attached", "offline"]);
const GRANT_FAILED: ReadonlySet<string> = new Set<ComputerUseGrantFailed>(["not-created", "approve-again"]);

const INDICATOR: ReadonlySet<string> = new Set<ComputerUseIndicator>(["may-be-covered", "not-shown"]);
const KEEP_AWAKE_ENDED: ReadonlySet<string> = new Set<ComputerUseKeepAwakeEnded>(["expired", "locked", "unavailable"]);

const isRec = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown): v is string => typeof v === "string";

/** A count that includes the grant shown, so never below one. */
const countOf = (v: unknown): number => (typeof v === "number" && Number.isInteger(v) && v > 1 ? v : 1);

function grantOf(raw: unknown): ComputerUseGrant | undefined {
  if (!isRec(raw) || !isRec(raw.mode)) return undefined;
  const { agentId, resource, actions, expiresAtMs, mode } = raw;
  if (!str(agentId) || !str(resource) || !Array.isArray(actions) || typeof expiresAtMs !== "number") return undefined;
  if (!str(mode.access) || !str(mode.presence)) return undefined;
  return {
    agentId,
    ...(str(raw.agentName) && VISIBLE.test(raw.agentName) ? { agentName: raw.agentName } : {}),
    resource,
    actions: actions.filter(str),
    expiresAtMs,
    liveGrants: countOf(raw.liveGrants),
    liveAgents: countOf(raw.liveAgents),
    mode: { access: mode.access, presence: mode.presence },
  };
}

function liveGrantsOf(raw: unknown): ComputerUseLiveGrant[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const grants: ComputerUseLiveGrant[] = [];
  for (const item of raw) {
    const grant = grantOf(item);
    if (!grant || !isRec(item) || !str(item.grantId) || item.grantId === "") continue;
    const { liveGrants: _grants, liveAgents: _agents, ...one } = grant;
    grants.push({ ...one, grantId: item.grantId });
  }
  return grants.length > 0 ? grants : undefined;
}

const unavailableOf = (v: unknown): ComputerUseUnavailable | undefined =>
  str(v) ? (UNAVAILABLE.has(v) ? (v as ComputerUseUnavailable) : "failed") : undefined;

function virtualScreenOf(raw: unknown): ComputerUseVirtualScreen | undefined {
  if (!isRec(raw) || typeof raw.optIn !== "boolean" || !str(raw.status) || !STATUSES.has(raw.status)) return undefined;
  const status = raw.status as ComputerUseStatus;
  const unavailable = unavailableOf(raw.unavailable) ?? (status === "unavailable" ? "failed" : undefined);
  const grant = grantOf(raw.activeGrant);
  const grants = liveGrantsOf(raw.grants);
  return {
    optIn: raw.optIn,
    status,
    stopped: raw.stopped === true,
    paused: raw.paused === true,
    ...(unavailable ? { unavailable } : {}),
    ...(str(raw.notConnected) && NOT_CONNECTED.has(raw.notConnected) ? { notConnected: raw.notConnected as ComputerUseNotConnected } : {}),
    ...(grant ? { activeGrant: grant } : {}),
    ...(grants ? { grants } : {}),
    ...(str(raw.grantFailed) && GRANT_FAILED.has(raw.grantFailed) ? { grantFailed: raw.grantFailed as ComputerUseGrantFailed } : {}),
    ...(str(raw.indicator) && INDICATOR.has(raw.indicator) ? { indicator: raw.indicator as ComputerUseIndicator } : {}),
  };
}

/** The host's view, checked: anything it does not know reads as off or is left out. */
export function parseComputerUseView(raw: unknown): ComputerUseView | null {
  if (!isRec(raw) || typeof raw.optIn !== "boolean" || !str(raw.status) || !STATUSES.has(raw.status)) return null;
  const view: ComputerUseView = {
    platform: str(raw.platform) && PLATFORMS.has(raw.platform) ? (raw.platform as ComputerUsePlatform) : "other",
    optIn: raw.optIn,
    serverSwitch:
      str(raw.serverSwitch) && SWITCHES.has(raw.serverSwitch) ? (raw.serverSwitch as ComputerUseView["serverSwitch"]) : "unknown",
    status: raw.status as ComputerUseStatus,
    stopped: raw.stopped === true,
    paused: raw.paused === true,
  };
  if (raw.pausedBy === "person" || raw.pausedBy === "takeover") view.pausedBy = raw.pausedBy;
  if (raw.certificateRefused === true) view.certificateRefused = true;
  const unavailable = unavailableOf(raw.unavailable);
  if (unavailable) view.unavailable = unavailable;
  if (view.status === "unavailable" && !view.unavailable) view.unavailable = "failed";
  if (str(raw.relay) && RELAYS.has(raw.relay)) view.relay = raw.relay as ComputerUseView["relay"];
  if (str(raw.notConnected) && NOT_CONNECTED.has(raw.notConnected)) view.notConnected = raw.notConnected as ComputerUseNotConnected;
  const grant = grantOf(raw.activeGrant);
  if (grant) view.activeGrant = grant;
  const grants = liveGrantsOf(raw.grants);
  if (grants) view.grants = grants;
  if (isRec(raw.lastActivity) && str(raw.lastActivity.action) && typeof raw.lastActivity.atMs === "number") {
    view.lastActivity = { action: raw.lastActivity.action, atMs: raw.lastActivity.atMs };
  }
  if (str(raw.grantFailed) && GRANT_FAILED.has(raw.grantFailed)) view.grantFailed = raw.grantFailed as ComputerUseGrantFailed;
  if (str(raw.indicator) && INDICATOR.has(raw.indicator)) view.indicator = raw.indicator as ComputerUseIndicator;
  if (isRec(raw.keepAwake) && typeof raw.keepAwake.untilMs === "number") {
    view.keepAwake = { untilMs: raw.keepAwake.untilMs, holding: raw.keepAwake.holding === true };
  }
  if (str(raw.keepAwakeEnded) && KEEP_AWAKE_ENDED.has(raw.keepAwakeEnded)) {
    view.keepAwakeEnded = raw.keepAwakeEnded as ComputerUseKeepAwakeEnded;
  }
  if (raw.removedHere === true) view.removedHere = true;
  const virtualScreen = virtualScreenOf(raw.virtualScreen);
  if (virtualScreen) view.virtualScreen = virtualScreen;
  return view;
}

/** Follows the host's view. */
export function useComputerUseView(host: ComputerUseHost): ComputerUseView {
  return useSyncExternalStore(
    (cb) => host.subscribe(cb),
    () => host.view(),
  );
}
