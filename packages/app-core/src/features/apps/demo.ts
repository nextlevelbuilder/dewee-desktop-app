import { appAgentBrainUrl, appAgentWikiUrl } from "@dewee/ui";
import { conformance, connectors } from "./demo-connectors";
import { type AppProfile, type AppsData, type CatalogEntry, type InstallReview, localized } from "./types";

/**
 * DEMO ONLY. No Gateway method serves the mini-app catalog, MCP connector inventory or
 * package reviews yet, so this UI-only sample data has no transport handler. Screens load
 * this module lazily and only when the runtime is a demo runtime, always under a DEMO DATA
 * marker. Install counts, versions and publishers are illustrative. Import it only through
 * the build-time gate in use-apps-data.ts so stable bundles never contain it. Catalog ids
 * match the demo dock ids so dock matching needs only an id or an app link.
 */
const L = localized;

const catalog: CatalogEntry[] = [
  {
    id: "kho",
    name: "Kho hàng",
    mono: "KHO",
    color: "var(--accent-ink)",
    trust: "official",
    category: "warehouse",
    publisher: "Dewee",
    summary: L(
      "Stock by warehouse, low-stock alerts, transfer requests.",
      "Tồn kho theo từng kho, cảnh báo sắp hết hàng, yêu cầu chuyển kho.",
    ),
    version: "2.1.0",
    installed: true,
  },
  {
    id: "lich",
    name: "Lịch",
    mono: "LỊCH",
    color: "var(--accent)",
    trust: "official",
    category: "widgets",
    publisher: "Dewee",
    summary: L("Team calendar with agent scheduling and lunar dates.", "Lịch nhóm, agent xếp lịch, có ngày âm lịch."),
    version: "1.6.0",
    installed: true,
  },
  {
    id: "don-hang",
    name: "Đơn hàng",
    mono: "ĐƠN",
    color: "var(--success-ink)",
    trust: "official",
    category: "sales",
    publisher: "Dewee",
    summary: L(
      "Orders from Shopee, Tiki and your website in one panel. Agents draft replies; you approve refunds.",
      "Đơn từ Shopee, Tiki và website trong một bảng. Agent soạn trả lời; bạn duyệt hoàn tiền.",
    ),
    version: "3.0.1",
    installed: true,
  },
  {
    id: "ghi-chu",
    name: "Ghi chú",
    mono: "GHI",
    color: "var(--bronze-ink)",
    trust: "official",
    category: "widgets",
    publisher: "Dewee",
    summary: L("Shared notes for a room, linked to the messages they came from.", "Ghi chú chung cho phòng, gắn với tin nhắn gốc."),
    version: "1.2.0",
    installed: true,
  },
  {
    id: "bang-viec",
    name: "Bảng việc",
    mono: "BẢNG",
    color: "var(--bronze-ink)",
    trust: "official",
    category: "widgets",
    publisher: "Dewee",
    summary: L("Kanban for a room. Agent tasks appear as cards.", "Bảng Kanban cho phòng. Việc của agent hiện thành thẻ."),
    version: "1.0.4",
    installed: false,
    installs: 4100,
  },
  {
    id: "webchat",
    name: "Webchat",
    mono: "WEB",
    color: "var(--accent-ink)",
    trust: "official",
    category: "marketing",
    publisher: "Dewee",
    summary: L(
      "Put a Dewee agent on your website. Chats land in a Dewee room.",
      "Đặt agent Dewee trên website. Cuộc trò chuyện về một phòng Dewee.",
    ),
    version: "2.0.0",
    installed: false,
  },
  {
    id: "agentbrain",
    name: "AgentBrain",
    mono: "AB",
    iconUrl: appAgentBrainUrl,
    trust: "community",
    category: "dev-tools",
    publisher: "nextlevelbuilder",
    summary: L(
      "Enterprise AI hub, agent runtime and business wiki. Knowledge layer for Dewee.",
      "Trung tâm AI doanh nghiệp, runtime agent và wiki kinh doanh. Lớp tri thức cho Dewee.",
    ),
    version: "0.9.2",
    installed: true,
  },
  {
    id: "agentwiki",
    name: "AgentWiki",
    mono: "AW",
    iconUrl: appAgentWikiUrl,
    trust: "community",
    category: "dev-tools",
    publisher: "nextlevelbuilder",
    summary: L(
      "One knowledge base for humans and AI agents. Docs, search and graph over MCP.",
      "Một kho tri thức cho người và agent AI. Tài liệu, tìm kiếm và đồ thị qua MCP.",
    ),
    version: "1.4.0",
    installed: false,
  },
  {
    id: "agentkit",
    name: "AgentKit",
    mono: "AK",
    color: "var(--ink-2)",
    trust: "community",
    category: "dev-tools",
    publisher: "nextlevelbuilder",
    summary: L(
      "Skills and agents for coding teams. Pairs with the DevBox Workbench.",
      "Kỹ năng và agent cho đội lập trình. Đi cùng DevBox Workbench.",
    ),
    version: "0.6.0",
    installed: false,
  },
  {
    id: "tose",
    name: "TOSE.sh",
    mono: "TS",
    color: "var(--ink-2)",
    trust: "community",
    category: "dev-tools",
    publisher: "nextlevelbuilder",
    summary: L("Dedicated runtime for Dewee. Deploy status in chat.", "Runtime riêng cho Dewee. Trạng thái triển khai ngay trong chat."),
    version: "0.3.1",
    installed: false,
  },
  {
    id: "sheets-viewer",
    name: "Sheets viewer",
    mono: "SH",
    color: "var(--success-ink)",
    trust: "mcp",
    category: "widgets",
    publisher: "Google Sheets",
    summary: L("Interactive views from the Google Sheets MCP server.", "Giao diện tương tác từ máy chủ MCP Google Sheets."),
    version: "2.3.0",
    installed: true,
    mcpServer: { name: "Google Sheets", version: "2.3" },
  },
];

const officialProfile = (contributes: AppProfile["contributes"], versions: string[]): AppProfile => ({
  reviewed: true,
  hosts: L("Works with Dewee Desktop and Dewee Chat", "Dùng được trên Dewee Desktop và Dewee Chat"),
  contributes,
  dataAccess: [],
  rooms: [],
  versions,
});

const profiles: Record<string, AppProfile> = {
  "don-hang": {
    ...officialProfile(
      [
        { kind: "dock", detail: L("Orders panel", "Bảng đơn hàng") },
        { kind: "widget", detail: L("Order card, refund card", "Thẻ đơn hàng, thẻ hoàn tiền") },
        { kind: "pin", detail: L("Live order counter", "Bộ đếm đơn trực tiếp") },
        { kind: "inbox", detail: L("Refund approvals", "Duyệt hoàn tiền") },
        { kind: "agent-tool", detail: L("list_orders, draft_reply", "list_orders, draft_reply") },
      ],
      ["3.0.1", "2.9.4"],
    ),
    dataAccess: [
      { label: L("Shopee, Tiki", "Shopee, Tiki"), state: "connected" },
      { label: L("Refunds", "Hoàn tiền"), state: "always-ask" },
    ],
    rooms: ["ops-đơn-hàng"],
    preview: {
      orders: [
        { id: "#SP-8812", channel: "Shopee", items: 3, state: "needs-reply" },
        { id: "#TK-2031", channel: "Tiki", items: 1, state: "shipped" },
        { id: "#WEB-118", channel: "Web", items: 2, state: "refund-asked" },
      ],
      // The draft is the reply the agent would send the customer, so it stays in Vietnamese.
      refund: { order: "#WEB-118", items: 2, amountVnd: 486000, draft: "Shop đã nhận yêu cầu, hoàn tiền trong 3 ngày.", draftLang: "vi" },
    },
  },
  kho: officialProfile(
    [
      { kind: "dock", detail: L("Stock panel", "Bảng tồn kho") },
      { kind: "inbox", detail: L("Transfer requests", "Yêu cầu chuyển kho") },
    ],
    ["2.1.0", "2.0.3"],
  ),
  lich: officialProfile([{ kind: "widget", detail: L("Week calendar card", "Thẻ lịch tuần") }], ["1.6.0"]),
  "ghi-chu": officialProfile([{ kind: "pin", detail: L("Pinned note", "Ghi chú được ghim") }], ["1.2.0"]),
  "bang-viec": officialProfile([{ kind: "widget", detail: L("Board card", "Thẻ bảng việc") }], ["1.0.4"]),
  webchat: officialProfile([{ kind: "inbox", detail: L("Website conversations", "Cuộc trò chuyện từ website") }], ["2.0.0"]),
};

const ISOLATION = L(
  "Runs in an isolated frame. Cannot read the room, your sign-in or local files.",
  "Chạy trong khung cách ly. Không đọc được phòng, phiên đăng nhập hay tệp trên máy bạn.",
);

const communityReview = (over: Partial<InstallReview> & Pick<InstallReview, "contributes" | "permissions" | "network">): InstallReview => ({
  digestVerified: true,
  signedByPublisher: true,
  isolation: ISOLATION,
  rooms: ["ops-đơn-hàng"],
  retentionDays: 30,
  ...over,
});

const reviews: Record<string, InstallReview> = {
  agentwiki: communityReview({
    contributes: [
      { kind: "dock", detail: L("Icon in the right dock, panel 340 px", "Biểu tượng ở dock phải, bảng rộng 340 px") },
      { kind: "widget", detail: L("Page card in messages", "Thẻ trang trong tin nhắn") },
      { kind: "command", detail: L("/wiki to search or save a page", "/wiki để tìm hoặc lưu trang") },
      { kind: "agent-tool", detail: L("wiki_search, wiki_save · saving asks first", "wiki_search, wiki_save · lưu sẽ hỏi trước") },
    ],
    permissions: [
      { id: "messages.on-command", label: L("Read messages where /wiki is used", "Đọc tin nhắn nơi dùng /wiki"), optional: false },
      { id: "wiki.write", label: L("Write pages to the workspace wiki", "Ghi trang vào wiki của không gian làm việc"), optional: false },
      { id: "messages.room", label: L("Read all room messages", "Đọc mọi tin nhắn trong phòng"), optional: true },
    ],
    network: ["agentwiki.cc"],
  }),
  agentkit: communityReview({
    contributes: [{ kind: "agent-tool", detail: L("Coding skills for agents", "Kỹ năng lập trình cho agent") }],
    permissions: [{ id: "messages.on-command", label: L("Read messages where it is called", "Đọc tin nhắn nơi gọi app"), optional: false }],
    network: [],
  }),
  tose: communityReview({
    contributes: [{ kind: "widget", detail: L("Deploy status card", "Thẻ trạng thái triển khai") }],
    permissions: [{ id: "messages.on-command", label: L("Read messages where it is called", "Đọc tin nhắn nơi gọi app"), optional: false }],
    network: ["tose.sh"],
  }),
};

export const demoAppsData: AppsData = { catalog, featuredId: "don-hang", profiles, reviews, connectors, conformance };
