import { describe, expect, it } from "vitest";
import { DEMO_PARTNERS } from "./demo-samples";
import { formatDayMonth, formatRelative } from "./format";
import { checkPartnerHandle, confirmsName, findPartner, shareStatusView } from "./partners";

describe("partner handle", () => {
  it("normalises handles and verified domains", () => {
    expect(checkPartnerHandle("  GiaoNhanMau ")).toEqual({ ok: true, handle: "giaonhanmau" });
    expect(checkPartnerHandle("giaonhanmau.example")).toEqual({ ok: true, handle: "giaonhanmau.example" });
  });

  it("rejects empty and malformed input", () => {
    expect(checkPartnerHandle("   ")).toEqual({ ok: false, reason: "empty" });
    expect(checkPartnerHandle("bad handle")).toEqual({ ok: false, reason: "invalid" });
    expect(checkPartnerHandle("-dash.example")).toEqual({ ok: false, reason: "invalid" });
    expect(checkPartnerHandle("a..b")).toEqual({ ok: false, reason: "invalid" });
  });

  it("finds a partner by handle or verified domain only", () => {
    expect(findPartner(DEMO_PARTNERS, "giaonhanmau")?.name).toBe("Giao Nhận Mẫu");
    expect(findPartner(DEMO_PARTNERS, "giaonhanmau.example")?.handle).toBe("giaonhanmau");
    expect(findPartner(DEMO_PARTNERS, "giao")).toBeUndefined();
  });
});

describe("share status", () => {
  it("pairs every status with a label key and a tone", () => {
    expect(shareStatusView("active")).toEqual({ tone: "ok", key: "share_active" });
    expect(shareStatusView("pending")).toEqual({ tone: "warn", key: "share_pending" });
    expect(shareStatusView("declined")).toEqual({ tone: "neutral", key: "share_declined" });
    expect(shareStatusView("policy-denied")).toEqual({ tone: "bad", key: "share_policy-denied" });
    expect(shareStatusView("ended")).toEqual({ tone: "neutral", key: "share_ended" });
  });
});

describe("precise name confirmation", () => {
  it("needs the exact name; outer and repeated spaces are ignored", () => {
    expect(confirmsName(" giao-nhận-chung ", "giao-nhận-chung")).toBe(true);
    expect(confirmsName("Nguyễn  Văn An", "Nguyễn Văn An")).toBe(true);
    expect(confirmsName("giao", "giao-nhận-chung")).toBe(false);
    expect(confirmsName("", "")).toBe(false);
    expect(confirmsName("   ", "   ")).toBe(false);
  });

  it("is case-sensitive", () => {
    expect(confirmsName("Giao-Nhận-Chung", "giao-nhận-chung")).toBe(false);
    expect(confirmsName("nguyễn văn an", "Nguyễn Văn An")).toBe(false);
  });

  it("matches decomposed Vietnamese input against the precomposed name (NFC)", () => {
    const decomposed = "Nguyễn Văn An".normalize("NFD");
    expect(decomposed).not.toBe("Nguyễn Văn An");
    expect(confirmsName(decomposed, "Nguyễn Văn An")).toBe(true);
    expect(confirmsName("giao-nhận-chung".normalize("NFD"), "giao-nhận-chung")).toBe(true);
    expect(confirmsName("Nguyễn Văn An", "Nguyễn Văn An".normalize("NFD"))).toBe(true);
  });
});

describe("formatters", () => {
  const now = new Date("2026-12-02T10:00:00Z");

  it("formats relative times in both languages", () => {
    expect(formatRelative(new Date("2026-12-02T08:00:00Z"), now, "en")).toBe("2 hours ago");
    expect(formatRelative(new Date("2026-11-30T10:00:00Z"), now, "en")).toBe("2 days ago");
    expect(formatRelative(new Date("2026-12-02T08:00:00Z"), now, "vi")).toBe("2 giờ trước");
    expect(formatRelative(new Date("2026-11-30T10:00:00Z"), now, "vi")).toBe("2 ngày trước");
    expect(formatRelative(new Date("2026-12-02T10:05:00Z"), now, "en")).toBe("now");
  });

  it("formats a short day and month", () => {
    expect(formatDayMonth(new Date(2026, 10, 25))).toBe("25/11");
    expect(formatDayMonth(new Date(2026, 0, 5))).toBe("05/01");
  });
});
