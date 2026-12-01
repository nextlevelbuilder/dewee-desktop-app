import { channelZaloUrl } from "@dewee/ui";
import { type ConformanceRow, type Connector, localized as L } from "./types";

/** DEMO ONLY. Sample MCP servers and channels; see demo.ts for how sample data is loaded. */
export const connectors: Connector[] = [
  {
    id: "google-sheets",
    name: "Google Sheets",
    kind: "mcp",
    mono: "GS",
    color: "var(--success-ink)",
    version: "2.3",
    status: "on",
    summary: L("6 tools · forms · app · tasks", "6 công cụ · biểu mẫu · app · tác vụ"),
  },
  {
    id: "zalo-oa",
    name: "Zalo OA",
    kind: "channel",
    mono: "ZA",
    iconUrl: channelZaloUrl,
    status: "reconnect",
    summary: L("Connection expired 2 h ago · 2 tasks paused", "Kết nối hết hạn 2 giờ trước · 2 tác vụ tạm dừng"),
  },
  {
    id: "legacy-erp",
    name: "Legacy ERP",
    kind: "mcp-legacy",
    mono: "ERP",
    color: "var(--bronze-ink)",
    status: "on",
    summary: L("Tools only · no forms or apps", "Chỉ có công cụ · không có biểu mẫu hay app"),
  },
];

export const conformance: ConformanceRow[] = [
  { connectorId: "google-sheets", protocol: "modern", tools: "verified", forms: "verified", apps: "verified", tasks: "verified" },
  { connectorId: "legacy-erp", protocol: "legacy", tools: "verified", forms: "not-offered", apps: "not-offered", tasks: "not-offered" },
];
