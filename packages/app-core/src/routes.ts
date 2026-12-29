import type { FeatureId } from "@dewee/core";
import type { IconName } from "@dewee/ui";
import { type ComponentType, type LazyExoticComponent, lazy } from "react";

export type ScreenId =
  | "home"
  | "chat"
  | "thread"
  | "inbox"
  | "search"
  | "new-room"
  | "room"
  | "new-conversation"
  | "agents"
  | "tasks"
  | "mcp-task"
  | "knowledge"
  | "shared"
  | "members"
  | "partner-invite"
  | "plugins"
  | "app-store"
  | "app-detail"
  | "app-install"
  | "app-sdk"
  | "business-app"
  | "audit"
  | "compact"
  | "control-modes"
  | "devices"
  | "diff-review"
  | "settings"
  | "states"
  | "tokens"
  | "usage"
  | "widgets"
  | "workbench"
  | "workbench-chat"
  | "login"
  | "onboarding";

export interface ScreenRoute {
  id: ScreenId;
  path: string;
  feature?: FeatureId;
  /** A second feature that also opens the screen, which then says what the first one withholds. */
  orFeature?: FeatureId;
  /** Full-bleed screens render without the app shell. */
  bare?: boolean;
  component: LazyExoticComponent<ComponentType>;
}

const s = (id: ScreenId, path: string, load: () => Promise<{ default: ComponentType }>, extra: Partial<ScreenRoute> = {}): ScreenRoute => ({
  id,
  path,
  component: lazy(load),
  ...extra,
});

/** One route per design screen. Each screen owns its folder under ./screens. */
export const ROUTES: ScreenRoute[] = [
  s("home", "/", () => import("./screens/home")),
  s("new-conversation", "/chat/new", () => import("./screens/new-conversation"), { feature: "chat" }),
  s("chat", "/chat/:roomId?", () => import("./screens/chat"), { feature: "chat" }),
  s("thread", "/dm/:peerId?", () => import("./screens/thread"), { feature: "direct-messages" }),
  s("inbox", "/inbox", () => import("./screens/inbox"), { feature: "inbox" }),
  s("search", "/search", () => import("./screens/search"), { feature: "search" }),
  s("new-room", "/rooms/new", () => import("./screens/new-room"), { feature: "rooms" }),
  s("room", "/rooms/:roomId", () => import("./screens/room"), { feature: "rooms" }),
  s("agents", "/agents/:agentId?", () => import("./screens/agents"), { feature: "agents" }),
  s("tasks", "/tasks", () => import("./screens/tasks"), { feature: "tasks" }),
  s("mcp-task", "/tasks/:taskId", () => import("./screens/mcp-task"), { feature: "tasks" }),
  s("knowledge", "/knowledge/:documentId?", () => import("./screens/knowledge"), { feature: "knowledge", orFeature: "knowledge-write" }),
  s("shared", "/shared/:roomId?", () => import("./screens/shared"), { feature: "shared-rooms" }),
  s("members", "/members", () => import("./screens/members"), { feature: "members" }),
  s("partner-invite", "/partners/invite", () => import("./screens/partner-invite"), { feature: "partner-invite" }),
  s("plugins", "/plugins", () => import("./screens/plugins"), { feature: "plugins" }),
  s("app-store", "/apps", () => import("./screens/app-store"), { feature: "apps" }),
  s("app-sdk", "/apps/sdk", () => import("./screens/app-sdk"), { feature: "apps" }),
  s("business-app", "/apps/business/:appId", () => import("./screens/business-app"), { feature: "apps-business" }),
  s("app-detail", "/apps/:appId", () => import("./screens/app-detail"), { feature: "apps" }),
  s("app-install", "/apps/:appId/install", () => import("./screens/app-install"), { feature: "app-install" }),
  s("audit", "/audit/:traceId?", () => import("./screens/audit"), { feature: "audit" }),
  s("compact", "/compact", () => import("./screens/compact"), { feature: "chat" }),
  s("control-modes", "/devices/modes", () => import("./screens/control-modes"), { feature: "computer-use" }),
  s("devices", "/devices", () => import("./screens/devices"), { feature: "devices" }),
  s("diff-review", "/review/:runId?", () => import("./screens/diff-review"), { feature: "workbench-session" }),
  s("settings", "/settings", () => import("./screens/settings")),
  // Design reference pages exist only in development and beta builds. The condition is
  // inline so stable builds drop these imports: no chunk is emitted or precached.
  ...(import.meta.env.DEV || import.meta.env.VITE_DEWEE_DEMO === "1"
    ? [
        s("states", "/design/states", () => import("./screens/states")),
        s("tokens", "/design/tokens", () => import("./screens/tokens")),
        s("widgets", "/design/widgets", () => import("./screens/widgets")),
      ]
    : []),
  s("usage", "/usage", () => import("./screens/usage"), { feature: "usage" }),
  s("workbench", "/workbench", () => import("./screens/workbench"), { feature: "workbench" }),
  s("workbench-chat", "/workbench/chat", () => import("./screens/workbench-chat"), { feature: "workbench-session" }),
  s("login", "/login", () => import("./screens/login"), { bare: true }),
  s("onboarding", "/onboarding", () => import("./screens/onboarding"), { bare: true, feature: "onboarding" }),
];

export interface RailItem {
  to: string;
  icon: IconName;
  label: "home" | "chat" | "inbox" | "tasks" | "agents" | "knowledge" | "workbench" | "apps" | "devices" | "settings";
}

export const RAIL: RailItem[] = [
  { to: "/", icon: "home", label: "home" },
  { to: "/chat", icon: "chat", label: "chat" },
  { to: "/inbox", icon: "inbox", label: "inbox" },
  { to: "/tasks", icon: "tasks", label: "tasks" },
  { to: "/agents", icon: "agents", label: "agents" },
  { to: "/knowledge", icon: "knowledge", label: "knowledge" },
  { to: "/workbench", icon: "workbench", label: "workbench" },
  { to: "/apps", icon: "apps", label: "apps" },
  { to: "/devices", icon: "devices", label: "devices" },
];
