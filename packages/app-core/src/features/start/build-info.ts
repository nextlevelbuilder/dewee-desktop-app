const rawVersion: unknown = import.meta.env.VITE_APP_VERSION;

/** Version injected at build time (VITE_APP_VERSION), or null when the build does not set one. */
export const BUILD_VERSION: string | null = typeof rawVersion === "string" && rawVersion.trim() !== "" ? rawVersion.trim() : null;

/** Public release notes for this open-source client. */
export const RELEASE_NOTES_URL = "https://github.com/nextlevelbuilder/dewee-desktop-app/releases";

/** Public download page for desktop builds. */
export const DESKTOP_RELEASES_URL = "https://github.com/nextlevelbuilder/dewee-desktop-app/releases";

/** Bytes as a short human size (KB below 1 MB, MB with one decimal otherwise). */
export function formatBytes(bytes: number, locale: "en" | "vi"): string {
  const nf = (n: number, digits: number) =>
    new Intl.NumberFormat(locale === "vi" ? "vi-VN" : "en-US", { maximumFractionDigits: digits }).format(n);
  if (!Number.isFinite(bytes) || bytes < 0) return "—";
  if (bytes < 1024 * 1024) return `${nf(bytes === 0 ? 0 : Math.max(1, Math.round(bytes / 1024)), 0)} KB`;
  if (bytes < 1024 ** 3) return `${nf(bytes / 1024 ** 2, 1)} MB`;
  return `${nf(bytes / 1024 ** 3, 1)} GB`;
}

/** Localized relative days: "3 days ago", "yesterday", "3 ngày trước". */
export function formatDaysAgo(days: number, locale: "en" | "vi"): string {
  return new Intl.RelativeTimeFormat(locale, { numeric: "auto" }).format(-days, "day");
}
