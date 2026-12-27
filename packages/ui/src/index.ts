import "./fonts/fonts.css";
import "./tokens.css";

export { default as appAgentBrainUrl } from "./assets/app-agentbrain.svg";
export { default as appAgentWikiUrl } from "./assets/app-agentwiki.png";
export { default as channelFacebookUrl } from "./assets/channel-facebook.svg";
export { default as channelZaloUrl } from "./assets/channel-zalo.svg";
/** Third-party mark: identifies the Google Sheets connector only; unmodified, no endorsement implied. */
export { default as connectorGoogleSheetsUrl } from "./assets/connector-google-sheets.svg";
export { default as connectorWebchatUrl } from "./assets/connector-webchat.svg";
export { default as logoUrl } from "./assets/logo.svg";
export { default as mascotUrl } from "./assets/mascot.svg";
export { default as mascotConciergeUrl } from "./assets/mascot-concierge.svg";
export { default as mascotFeaturedUrl } from "./assets/mascot-featured.svg";
export { default as mascotLostAccessUrl } from "./assets/mascot-lost-access.svg";
export { default as mascotQuietUrl } from "./assets/mascot-quiet.svg";
export { default as mascotWorkingUrl } from "./assets/mascot-working.svg";
export { isComposingKey } from "./composing-key";
export { Icon, type IconName } from "./icons";
export { avatarInitials } from "./initials";
export { Menu, MenuGroup, MenuItem, MenuNote, MenuSeparator } from "./menu";
export { OverflowText } from "./overflow-text";
export * from "./primitives";
export { Segmented, type SegmentedOption, type SegmentedProps } from "./segmented";
export {
  ariaKeyShortcut,
  detectShortcutPlatform,
  formatShortcut,
  matchesShortcut,
  parseShortcut,
  type ShortcutPlatform,
  shortcutsCollide,
  spokenShortcut,
} from "./shortcuts";
export { panelId, type TabItem, Tabs, tabId, tabPanelProps } from "./tabs";
