/**
 * DEMO DATA: inbox items that have no client RPC method yet (questions, results,
 * extension access requests, blocked connections, resolved history). Rendered
 * only when the runtime is a demo; live builds never show them.
 */
export const DEMO_QUESTION = {
  title: "Which warehouse ships the Tết combo?",
  meta: "Super Agent · # marketing-tết",
  answers: ["Kho HCM", "Kho Hà Nội"],
};

export const DEMO_RESULT = {
  title: "Weekly bestseller report is ready",
  meta: "Super Agent · T-140 · checked against the POS export",
};

export const DEMO_ACCESS_REQUEST = {
  title: "AgentWiki wants to save pages to the team wiki",
  meta: "Community mini-app · requested by a teammate",
};

export const DEMO_BLOCKED = {
  title: "Zalo OA token expired",
  meta: "2 tasks paused · only an owner can reconnect",
};

/** Items in "Needs me" that the person decides (the access request is an admin's call). */
export const DEMO_NEEDS_ME_EXTRA = 3;

/** Sample quiet hours; the server does not sync notification settings yet. */
export const DEMO_QUIET_HOURS = {
  en: "22:00–07:00. Security alerts and active device control still show.",
  vi: "22:00–07:00. Cảnh báo bảo mật và phiên điều khiển thiết bị vẫn hiển thị.",
};

export const DEMO_RESOLVED = {
  count: 6,
  accepted: { seal: "10", text: "T-139 Inventory count · accepted by Quản lý kho · 08:10" },
  denied: { text: "Agent asked to post on the Facebook Page · you · 07:52" },
};
