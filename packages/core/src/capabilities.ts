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
  | "attachments";

export type CapabilityMap = Partial<Record<FeatureId, Availability>>;

export interface Capabilities {
  get(id: FeatureId): Availability;
}

export function createCapabilities(map: CapabilityMap, fallback: Availability = "gated"): Capabilities {
  return { get: (id) => map[id] ?? fallback };
}

/** Every feature on in demo mode, but privileged ones stay dark. */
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
  search: "demo",
  attachments: "gated",
};
