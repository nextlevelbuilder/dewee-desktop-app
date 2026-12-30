/**
 * Feature availability as negotiated with the connected server. Client visibility is
 * never server policy: the Gateway re-checks every request.
 *
 * - live:    the server advertises and serves the feature.
 * - gated:   the server does not (yet) offer it; the UI explains why and what unlocks it.
 * - dark:    privileged surface shipped behind a flag; no real execution from this client.
 * - demo:    rendered from clearly labelled fixtures (demo builds only, never production).
 */
export type Availability = "live" | "gated" | "dark" | "demo";

export type FeatureId =
  | "chat"
  | "agents"
  | "sessions"
  | "approvals"
  | "tasks"
  | "team-tasks"
  | "task-stop"
  | "inbox"
  | "rooms"
  | "room-settings"
  | "room-agents"
  | "direct-messages"
  | "knowledge"
  | "shared-rooms"
  | "members"
  | "partner-invite"
  | "apps"
  | "app-install"
  | "plugins"
  | "workbench"
  | "workbench-session"
  | "devices"
  | "computer-use"
  | "computer-policy"
  | "usage"
  | "audit"
  | "onboarding"
  | "search"
  | "attachments"
  | "agent-files"
  | "own-attachments"
  | "tls-server-trust"
  | "apps-isolated"
  | "apps-community"
  | "apps-business"
  | "widget-refund"
  | "room-pins"
  | "room-widgets"
  | "apps-host"
  | "agent-commands"
  | "extension-commands"
  | "channel-bridge"
  | "undo-send"
  | "undo-accept"
  | "approval-amend"
  | "task-pause"
  | "task-templates"
  | "work-metrics"
  | "knowledge-write"
  | "knowledge-drive"
  | "agent-admin"
  | "audit-export"
  | "approval-policy"
  | "crash-reports"
  | "member-roles"
  | "spend-caps"
  | "run-status"
  | "desktop-grants"
  | "device-grants"
  | "setup-actions"
  | "devbox-control";

/**
 * Kept design-feature ids. No client-side map turns them on: the demo map holds them
 * `dark` or `gated`, and production maps resolve them through `SERVER_ENTRIES`
 * (`server-capabilities.ts`), so each stays `gated` until the server's capability read
 * reports its own entry `on`.
 */
export const KEPT_FEATURE_IDS: readonly FeatureId[] = [
  "tls-server-trust",
  "apps-isolated",
  "apps-community",
  "apps-business",
  "widget-refund",
  "room-pins",
  "room-widgets",
  "apps-host",
  "agent-commands",
  "extension-commands",
  "channel-bridge",
  "undo-send",
  "undo-accept",
  "approval-amend",
  "task-pause",
  "task-templates",
  "work-metrics",
  "knowledge-write",
  "knowledge-drive",
  "agent-admin",
  "audit-export",
  "approval-policy",
  "search",
  "crash-reports",
  "member-roles",
  "spend-caps",
];

export type CapabilityMap = Partial<Record<FeatureId, Availability>>;

/**
 * Why a feature is not live, so its screen explains the state it is in:
 * - signed-out:     nobody is signed in.
 * - pending:        the server's capability read is in flight; show a skeleton, never an earlier map.
 * - unreachable:    the read failed; nothing is on until it is read again.
 * - no-workspace:   no workspace is open yet (one may still be setting up), so there is nothing to read.
 * - off:            switched off on the server (a flag, or the kill switch).
 * - forbidden:      this member's role does not allow it in this workspace.
 * - no-access:      the server no longer finds this member in the workspace.
 * - workspace-inactive: the workspace itself is not active on the server, whoever asks.
 * - scope-required: this sign-in does not cover it (or has ended); signing in again renews it.
 * - unsupported:    this server does not offer it.
 */
export type GateReason =
  | "signed-out"
  | "pending"
  | "unreachable"
  | "no-workspace"
  | "no-access"
  | "workspace-inactive"
  | "off"
  | "forbidden"
  | "scope-required"
  | "unsupported";

export interface Capabilities {
  get(id: FeatureId): Availability;
  /** Why `id` is not live, where the map knows; undefined while it is live or for a fixed map. */
  reason?(id: FeatureId): GateReason | undefined;
  /** Follows changes to the map (sign-in, workspace switch, a new read); fixed maps omit it. */
  subscribe?(listener: () => void): () => void;
  /** A number that changes whenever any answer of `get` or `reason` may have changed. */
  revision?(): number;
  /** Reads the server's capabilities again (and the open workspace, past any cache), for a Retry press. */
  refresh?(): void;
}

export function createCapabilities(map: CapabilityMap, fallback: Availability = "gated"): Capabilities {
  return { get: (id) => map[id] ?? fallback };
}

/**
 * Every feature on in demo mode, but privileged ones stay dark. Kept features without a
 * server route are never on: privileged ones (trust, install and extension execution,
 * connectors, federation, money movement, admin and policy writes, audit export) are
 * `dark`; the rest are `gated`. Write controls inside a page that is itself on in demo
 * builds (changing a member's role, editing spend caps) have their own ids, `gated`, so the
 * features that own those controls can hide them while the Members and Usage pages still
 * render. Nothing reads these ids yet. `run-status` follows the demo fixture's runs, so a
 * reopened demo conversation picks its answer up again.
 */
export const DEMO_CAPABILITIES: CapabilityMap = {
  chat: "demo",
  agents: "demo",
  sessions: "demo",
  approvals: "demo",
  tasks: "demo",
  "team-tasks": "demo",
  "task-stop": "demo",
  inbox: "demo",
  rooms: "demo",
  // Renaming a room: live only where the server's contract has it, never from a demo map.
  "room-settings": "gated",
  "room-agents": "demo",
  "direct-messages": "demo",
  knowledge: "demo",
  "shared-rooms": "demo",
  members: "demo",
  "partner-invite": "demo",
  apps: "demo",
  "app-install": "demo",
  plugins: "demo",
  workbench: "dark",
  // The coding session and change review boards: no server entry reports them, so they stay dark
  // here and gated in production while the Workbench lists real DevBoxes.
  "workbench-session": "dark",
  devices: "dark",
  "computer-use": "dark",
  // Changing the workspace policy is an admin write: never offered by a demo map.
  "computer-policy": "gated",
  usage: "demo",
  audit: "demo",
  onboarding: "demo",
  attachments: "gated",
  // Opening an agent's file links from chat: a proposed server route, so never shown in a demo.
  "agent-files": "gated",
  "own-attachments": "gated",
  "tls-server-trust": "dark",
  "apps-isolated": "dark",
  "apps-community": "dark",
  "apps-business": "dark",
  "widget-refund": "dark",
  "room-pins": "gated",
  "room-widgets": "gated",
  "apps-host": "dark",
  "agent-commands": "gated",
  "extension-commands": "dark",
  "channel-bridge": "dark",
  "undo-send": "gated",
  "undo-accept": "gated",
  "approval-amend": "gated",
  "task-pause": "gated",
  "task-templates": "gated",
  "work-metrics": "gated",
  "knowledge-write": "gated",
  "knowledge-drive": "dark",
  "agent-admin": "dark",
  "audit-export": "dark",
  "approval-policy": "dark",
  search: "gated",
  "crash-reports": "gated",
  "member-roles": "gated",
  "spend-caps": "gated",
  "run-status": "demo",
  // Desktop (Computer Use) grants on the Devices screen: shown only when the server's
  // top-level `computer_use` switch reads `on`, never from a demo or fixed map.
  "desktop-grants": "dark",
  // Device grants read and revoke: live only where the server reports its `devices` route
  // group on, never from a demo or fixed map.
  "device-grants": "dark",
  // Answering setup cards: live only where the server reports its `actions` route group on.
  "setup-actions": "dark",
  // Waking, sleeping and stopping a DevBox: live only where the server reports its own entry on.
  "devbox-control": "dark",
};
