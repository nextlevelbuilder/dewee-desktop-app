import { type DemoPeer, type DemoPin, type DemoRoom, useDemoPins, useDemoRooms } from "./demo-store";

/**
 * Sample data for the fictional bookstore workspace in demo builds. Generic Vietnamese
 * business content only. Screens never import this module directly: they load it with
 * `useConversationSamples()`, whose dynamic import is dropped from stable bundles. The
 * demo transport handlers (`demo.ts`) import it too; they are demo-build only as well.
 * Rooms, DMs, threads, pins and presence have no client RPC method yet, so they are
 * UI-only samples here; agent conversations go through the demo transport handlers.
 */

export { DEMO_ME, DEMO_THREADS, humanDmSeed, seedHistories, todayAt } from "./demo-histories";

/** Agent author names used by the sample conversations; the agent directory itself is `agents.list`. */
export const DEMO_AGENTS = [
  { id: "super", name: "Super Agent" },
  { id: "quote", name: "Quote Agent" },
];

const SEED_ROOMS: DemoRoom[] = [
  {
    id: "ops-don-hang",
    name: "ops-đơn-hàng",
    sessionKey: "room:ops-don-hang",
    agentId: "quote",
    agentName: "Quote Agent",
    people: 4,
    agents: 2,
    visibility: "private",
    hasTask: true,
  },
  {
    id: "marketing-tet",
    name: "marketing-tết",
    sessionKey: "room:marketing-tet",
    agentId: "super",
    agentName: "Super Agent",
    people: 6,
    agents: 1,
    visibility: "workspace",
    unread: 3,
  },
  {
    id: "kho-hcm",
    name: "kho-hcm",
    sessionKey: "room:kho-hcm",
    agentId: "super",
    agentName: "Super Agent",
    people: 3,
    agents: 1,
    visibility: "private",
  },
  {
    id: "web-nhasach",
    name: "web-nhasach",
    sessionKey: "room:web-nhasach",
    agentId: "super",
    agentName: "Super Agent",
    people: 2,
    agents: 1,
    visibility: "private",
    href: "/workbench",
  },
  {
    id: "giao-van",
    name: "giao-vận-shared",
    sessionKey: "room:giao-van",
    agentId: "super",
    agentName: "Super Agent",
    people: 5,
    agents: 2,
    visibility: "private",
    shared: true,
    href: "/shared/giao-van",
  },
];

/** Room the narrow-window board opens. */
export const COMPACT_ROOM_ID = "ops-don-hang";

export const DEMO_PEERS: DemoPeer[] = [
  { id: "mai", name: "Mai", kind: "person", online: true, typing: true },
  { id: "bao", name: "Bảo", kind: "person" },
  { id: "super", name: "Super Agent", kind: "agent", sessionKey: "dm:super", agentId: "super" },
  { id: "nhom", name: "Mai, Bảo", kind: "group" },
];

export const DEMO_PEOPLE = ["Mai", "Bảo", "Hà", "Tuấn", "Ngọc"];

/** Members of the sample group DM. */
export const DEMO_GROUP_SIZE = 3;

/** Setup Concierge progress shown on the sample sidebar card. */
export const DEMO_SETUP = { done: 4, total: 5 };

/** Dock id of the official stock mini-app that renders sample content in the panel. */
export const STOCK_APP_ID = "kho";

/** Pin added when the stock view is pinned to the room. */
export const STOCK_PIN: DemoPin = { id: "p-stock", label: "Tồn kho HCM · Kho hàng", appId: STOCK_APP_ID, live: true };

const SEED_PINS: DemoPin[] = [
  STOCK_PIN,
  { id: "p-plan", label: "Kế hoạch nhập Q4 · Ghi chú", href: "/apps/ghi-chu" },
  { id: "p-wiki", label: "Quy trình nhập hàng · AgentWiki", href: "/apps/agentwiki/install" },
];

/** Stock rows for the official Kho hàng demo mini-app panel. */
export const DEMO_STOCK = [
  { title: "Đắc Nhân Tâm", sku: "DNT-01", hcm: 120, hn: 640 },
  { title: "Nhà Giả Kim", sku: "NGK-02", hcm: 412, hn: 388 },
  { title: "Tuổi Trẻ Đáng Giá Bao Nhiêu", sku: "TTD-03", hcm: 95, hn: 210 },
];
export const DEMO_REORDER_POINT = 150;

/** Sample warehouse labels for the `hcm` and `hn` stock columns. */
export const DEMO_WAREHOUSES = { hcm: "HCM", hn: "HN" } as const;

/** Sample version labels for official mini-apps. */
export const DEMO_VERSIONS: Record<string, string> = { [STOCK_APP_ID]: "v2.1" };

/** Sample tasks and mini-app pages for search (no search RPC method yet). */
export const DEMO_TASKS = [
  { id: "T-142", title: "Báo giá nhập thêm · 500 cuốn", status: "running" as const },
  { id: "T-128", title: "Báo giá combo Tết cho đại lý", status: "accepted" as const },
];
export const DEMO_PAGES = [{ appId: "agentwiki", page: "Mẫu báo giá NXB" }];

// Loading this module is what fills the on-device demo stores; seeding is idempotent.
useDemoRooms.getState().seed(SEED_ROOMS);
useDemoPins.getState().seed(SEED_PINS);
