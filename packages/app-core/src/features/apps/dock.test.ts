import { describe, expect, it } from "vitest";
import type { DockApp } from "../../shell/mini-app-dock";
import { canPin, findDockApp, pinApp, unpinApp } from "./dock";
import type { CatalogEntry } from "./types";

const entry = (over: Partial<CatalogEntry> & Pick<CatalogEntry, "id" | "name">): CatalogEntry => ({
  mono: "X",
  trust: "official",
  category: "sales",
  publisher: "Dewee",
  summary: { en: "", vi: "" },
  version: "1.0.0",
  installed: true,
  ...over,
});

const DOCK: DockApp[] = [
  { id: "kho", name: "Kho hàng", mono: "KHO", trust: "official", href: "/chat" },
  { id: "don", name: "Đơn hàng", mono: "ĐƠN", trust: "official", href: "/apps/don-hang" },
  { id: "agentwiki", name: "AgentWiki", mono: "AW", trust: "community", href: "/apps/agentwiki/install" },
];

describe("findDockApp", () => {
  it("matches by id, then by a link to the app's pages", () => {
    expect(findDockApp(DOCK, entry({ id: "agentwiki", name: "Other" }))?.id).toBe("agentwiki");
    expect(findDockApp(DOCK, entry({ id: "don-hang", name: "Orders" }))?.id).toBe("don");
    expect(findDockApp(DOCK, entry({ id: "lich", name: "Lịch" }))).toBeUndefined();
  });

  it("never matches by display name, so a same-named app from another publisher is left alone", () => {
    expect(findDockApp(DOCK, entry({ id: "other-kho", name: "Kho hàng" }))).toBeUndefined();
    expect(unpinApp(DOCK, entry({ id: "other-kho", name: "Kho hàng" }))).toEqual(DOCK);
  });

  it("does not treat a longer id with the same prefix as a match", () => {
    expect(findDockApp(DOCK, entry({ id: "don", name: "x" }))?.id).toBe("don");
    expect(findDockApp([DOCK[1]!], entry({ id: "don-h", name: "x" }))).toBeUndefined();
  });
});

describe("pinApp / unpinApp", () => {
  it("adds an installed app once, linking to its page", () => {
    const next = pinApp(DOCK, entry({ id: "lich", name: "Lịch" }));
    expect(next).toHaveLength(4);
    expect(next[3]).toMatchObject({ id: "lich", href: "/apps/lich", trust: "official" });
    expect(pinApp(next, entry({ id: "lich", name: "Lịch" }))).toHaveLength(4);
  });

  it("never pins apps that are not installed or come from an MCP server", () => {
    expect(canPin(entry({ id: "a", name: "A", installed: false }))).toBe(false);
    expect(canPin(entry({ id: "b", name: "B", trust: "mcp" }))).toBe(false);
    expect(pinApp(DOCK, entry({ id: "b", name: "B", trust: "mcp" }))).toHaveLength(3);
  });

  it("removes the matching dock entry and leaves others", () => {
    const next = unpinApp(DOCK, entry({ id: "don-hang", name: "Đơn hàng" }));
    expect(next.map((a) => a.id)).toEqual(["kho", "agentwiki"]);
    expect(unpinApp(DOCK, entry({ id: "none", name: "None" }))).toEqual(DOCK);
  });
});
