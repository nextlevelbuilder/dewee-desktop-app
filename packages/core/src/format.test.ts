import { describe, expect, it } from "vitest";
import { formatDayMonth, formatDayMonthYear, formatRelativeTime, formatVnd } from "./i18n";

const now = new Date(2026, 11, 2, 10, 0, 0);
const ago = (ms: number) => new Date(now.getTime() - ms);
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

describe("formatRelativeTime", () => {
  it("reads recent, future and invalid times as now", () => {
    expect(formatRelativeTime(ago(10_000), now, "en")).toBe("now");
    expect(formatRelativeTime(new Date(now.getTime() + HOUR), now, "en")).toBe("now");
    expect(formatRelativeTime(new Date(Number.NaN), now, "en")).toBe("now");
    expect(formatRelativeTime(ago(10_000), now, "vi")).toBe("bây giờ");
  });

  it("uses minutes, hours, days, months and years", () => {
    expect(formatRelativeTime(ago(5 * MIN), now, "en")).toBe("5 minutes ago");
    expect(formatRelativeTime(ago(3 * HOUR), now, "en")).toBe("3 hours ago");
    expect(formatRelativeTime(ago(2 * DAY), now, "en")).toBe("2 days ago");
    expect(formatRelativeTime(ago(65 * DAY), now, "en")).toBe("2 months ago");
    expect(formatRelativeTime(ago(800 * DAY), now, "en")).toBe("2 years ago");
  });

  it("keeps Vietnamese numeric so it reads mid-sentence", () => {
    expect(formatRelativeTime(ago(2 * DAY), now, "vi")).toBe("2 ngày trước");
    expect(formatRelativeTime(ago(5 * MIN), now, "vi")).toBe("5 phút trước");
  });
});

describe("calendar and money formatters", () => {
  it("formats dd/mm and dd/mm/yyyy the same in both languages", () => {
    expect(formatDayMonth(new Date(2026, 10, 5))).toBe("05/11");
    expect(formatDayMonthYear(new Date(2026, 10, 25))).toBe("25/11/2026");
  });
  it("formats VND with Vietnamese grouping", () => {
    expect(formatVnd(142500000)).toBe("142.500.000 ₫");
  });
});
