import type { Availability, FeatureId, GateReason } from "@dewee/core";
import type { IconName } from "@dewee/ui";
import { RAIL, ROUTES, type ScreenId, type ScreenRoute } from "../routes";

export type NavLabel = (typeof RAIL)[number]["label"] | "miniApps" | "searchNav";

export interface NavItem {
  to: string;
  icon: IconName;
  label: NavLabel;
  feature?: FeatureId;
  orFeature?: FeatureId;
}

export interface NavEntry extends NavItem {
  /** Visible but switched off in this build (privileged, ships dark). */
  off: boolean;
  /** Visible, but this sign-in does not cover it; its page explains and offers to sign in again. */
  signInAgain: boolean;
}

/** The feature behind a navigation target, taken from the route table so both never drift. */
export function featureFor(to: string, routes: readonly Pick<ScreenRoute, "path" | "feature">[] = ROUTES): FeatureId | undefined {
  const route = routes.find((r) => r.path === to || r.path.replace(/\/:[^/]+\??$/, "") === to);
  return route?.feature;
}

const withFeature = (item: Omit<NavItem, "feature">): NavItem => {
  const feature = featureFor(item.to);
  const orFeature = ROUTES.find((r) => r.feature === feature && r.orFeature)?.orFeature;
  return { ...item, feature, ...(orFeature ? { orFeature } : {}) };
};

/** Rail, in design order. Settings sits apart at the bottom and is always available. */
export const RAIL_ITEMS: NavItem[] = RAIL.map(withFeature);
export const SETTINGS_ITEM: NavItem = { to: "/settings", icon: "settings", label: "settings" };

/** Compact bottom bar for narrow windows, as designed: Home, Chat, Inbox, Mini-apps, Search. */
const COMPACT: Omit<NavItem, "feature">[] = [
  { to: "/", icon: "home", label: "home" },
  { to: "/chat", icon: "chat", label: "chat" },
  { to: "/inbox", icon: "inbox", label: "inbox" },
  { to: "/apps", icon: "apps", label: "miniApps" },
  { to: "/search", icon: "search", label: "searchNav" },
];
export const COMPACT_ITEMS: NavItem[] = COMPACT.map(withFeature);

/**
 * Apply capability negotiation to navigation. A feature the server does not offer
 * (`gated`) leaves the navigation; its page stays reachable and explains why. A
 * privileged surface shipped dark stays visible with an "off in this build" marker.
 * A feature this sign-in does not cover (`scope-required`) stays visible with a
 * "sign in again" marker, so it never vanishes without a word: its page explains
 * the missing access and offers to sign in again.
 */
export function navEntries(
  items: readonly NavItem[],
  availability: (feature: FeatureId) => Availability,
  reason: (feature: FeatureId) => GateReason | undefined = () => undefined,
): NavEntry[] {
  const out: NavEntry[] = [];
  for (const item of items) {
    let state = item.feature ? availability(item.feature) : "live";
    if (state === "gated" && item.orFeature && availability(item.orFeature) === "live") state = "live";
    const signInAgain = state === "gated" && item.feature !== undefined && reason(item.feature) === "scope-required";
    if (state === "gated" && !signInAgain) continue;
    out.push({ ...item, off: state === "dark", signInAgain });
  }
  return out;
}

const owns = (to: string, pathname: string) => (to === "/" ? pathname === "/" : pathname === to || pathname.startsWith(`${to}/`));

/**
 * Pages that belong to a navigation section without their own item, as drawn on the
 * boards: DMs, new room, search and shared rooms under Chat; review under Tasks;
 * connectors under Apps; members, partners, usage and audit under Settings.
 */
const SECTIONS: Record<string, string[]> = {
  "/chat": ["/dm", "/rooms", "/search", "/shared"],
  "/tasks": ["/review"],
  "/apps": ["/plugins"],
  "/settings": ["/members", "/partners", "/usage", "/audit"],
};

/** The navigation target to mark current for a path: a direct match first, then its section. */
export function activeNavTarget(items: readonly Pick<NavItem, "to">[], pathname: string): string | undefined {
  const direct = items.filter((i) => owns(i.to, pathname)).sort((a, b) => b.to.length - a.to.length)[0];
  if (direct) return direct.to;
  return items.find((i) => (SECTIONS[i.to] ?? []).some((prefix) => owns(prefix, pathname)))?.to;
}

/** Screens drawn with the mini-app dock; every other screen renders without it. */
const DOCK_SCREENS = new Set<ScreenId>([
  "home",
  "chat",
  "thread",
  "search",
  "new-room",
  "room",
  "new-conversation",
  "inbox",
  "tasks",
  "mcp-task",
  "agents",
  "knowledge",
  "app-store",
  "app-detail",
  "app-install",
  "widgets",
  "app-sdk",
  "plugins",
  "shared",
]);

/** Unknown pages (not found) keep the dock so the shell does not jump. */
export function showsDock(screen: ScreenId | undefined): boolean {
  return screen === undefined || DOCK_SCREENS.has(screen);
}

/**
 * Theme the shell must use on a screen, or undefined to follow the user's preference. The
 * Workbench boards draw the whole shell dark; the Workbench page does so only while it shows its
 * board (`workbench` dark or demo), not when it lists real DevBoxes or says they are unavailable.
 */
export function shellThemeFor(screen: ScreenId | undefined, workbench: Availability): "dark" | undefined {
  if (screen === "workbench") return workbench === "dark" || workbench === "demo" ? "dark" : undefined;
  return screen === "workbench-chat" ? "dark" : undefined;
}

export const SETTINGS_SECTIONS = [
  { to: "/settings", label: "navAccount" },
  { to: "/members", label: "navMembers" },
  { to: "/shared", label: "navApprovals" },
  { to: "/usage", label: "navUsage" },
  { to: "/audit", label: "navAudit" },
  { to: "/partners/invite", label: "navPartners" },
  { to: "/plugins", label: "navConnectors" },
] as const;
