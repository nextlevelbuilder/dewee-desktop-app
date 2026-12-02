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
  | "inbox"
  | "rooms"
  | "direct-messages"
  | "knowledge"
  | "shared-rooms"
  | "members"
  | "partner-invite"
  | "apps"
  | "app-install"
  | "plugins"
  | "workbench"
  | "devices"
  | "computer-use"
  | "usage"
  | "audit"
  | "onboarding"
  | "search"
  | "attachments"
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
  | "crash-reports";

/**
 * Designed features the owner kept that have no server route yet. Each one renders its
 * gated or dark state until the server advertises it; none is ever `live` or `demo` by
 * default. `search` was already an id and joins this set.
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
];

export type CapabilityMap = Partial<Record<FeatureId, Availability>>;

export interface Capabilities {
  get(id: FeatureId): Availability;
}

export function createCapabilities(map: CapabilityMap, fallback: Availability = "gated"): Capabilities {
  return { get: (id) => map[id] ?? fallback };
}

/**
 * Every feature on in demo mode, but privileged ones stay dark. Kept features without a
 * server route are never on: privileged ones (trust, install and extension execution,
 * connectors, federation, money movement, admin and policy writes, audit export) are
 * `dark`; the rest are `gated`.
 */
export const DEMO_CAPABILITIES: CapabilityMap = {
  chat: "demo",
  agents: "demo",
  sessions: "demo",
  approvals: "demo",
  tasks: "demo",
  inbox: "demo",
  rooms: "demo",
  "direct-messages": "demo",
  knowledge: "demo",
  "shared-rooms": "demo",
  members: "demo",
  "partner-invite": "demo",
  apps: "demo",
  "app-install": "demo",
  plugins: "demo",
  workbench: "dark",
  devices: "dark",
  "computer-use": "dark",
  usage: "demo",
  audit: "demo",
  onboarding: "demo",
  attachments: "gated",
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
};
