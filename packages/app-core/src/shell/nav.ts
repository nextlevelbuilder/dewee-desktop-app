import type { Availability, FeatureId } from "@dewee/core";
import type { IconName } from "@dewee/ui";
import { RAIL, ROUTES, type ScreenRoute } from "../routes";

export type NavLabel = (typeof RAIL)[number]["label"] | "miniApps" | "searchNav";

export interface NavItem {
  to: string;
  icon: IconName;
  label: NavLabel;
  feature?: FeatureId;
}

export interface NavEntry extends NavItem {
  /** Visible but switched off in this build (privileged, ships dark). */
  off: boolean;
}

/** The feature behind a navigation target, taken from the route table so both never drift. */
export function featureFor(to: string, routes: readonly Pick<ScreenRoute, "path" | "feature">[] = ROUTES): FeatureId | undefined {
  const route = routes.find((r) => r.path === to || r.path.replace(/\/:[^/]+\??$/, "") === to);
  return route?.feature;
}

const withFeature = (item: Omit<NavItem, "feature">): NavItem => ({ ...item, feature: featureFor(item.to) });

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
 */
export function navEntries(items: readonly NavItem[], availability: (feature: FeatureId) => Availability): NavEntry[] {
  const out: NavEntry[] = [];
  for (const item of items) {
    const state = item.feature ? availability(item.feature) : "live";
    if (state === "gated") continue;
    out.push({ ...item, off: state === "dark" });
  }
  return out;
}
