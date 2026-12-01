import { formatDate, type Locale } from "@dewee/core";

export const AUDIT_RESULTS = ["allowed", "blocked", "cancelled", "unknown"] as const;
export type AuditResult = (typeof AUDIT_RESULTS)[number];
export type ResultFilter = "all" | AuditResult;

export type AuditDetail = "approvedByYou" | "deniedByYou" | "outsideGrant" | "rechecked" | "stoppedByYou";

export interface AuditRow {
  id: string;
  at: Date;
  actor: string;
  /** Whose authority the actor used; "you" is the signed-in person. */
  onBehalfOf?: "you" | string;
  action: string;
  target: string;
  result: AuditResult;
  detail?: AuditDetail;
  trace: string;
}

export function parseResultFilter(v: string | null): ResultFilter {
  return v && (AUDIT_RESULTS as readonly string[]).includes(v) ? (v as AuditResult) : "all";
}

/** Case- and diacritic-insensitive, so "kho hcm" finds "Kho HCM" and "nha sach" finds "Nhà Sách". */
export function fold(s: string): string {
  return s
    .normalize("NFD")
    .replace(/\p{Mn}/gu, "")
    .replace(/đ/g, "d")
    .replace(/Đ/g, "D")
    .toLowerCase();
}

export function filterAudit(rows: AuditRow[], result: ResultFilter, query: string): AuditRow[] {
  const q = fold(query.trim());
  return rows.filter(
    (r) =>
      (result === "all" || r.result === result) &&
      (q === "" || [r.actor, r.onBehalfOf ?? "", r.action, r.target, r.trace].some((f) => fold(f).includes(q))),
  );
}

export function countByResult(rows: AuditRow[]): Record<ResultFilter, number> {
  const counts: Record<ResultFilter, number> = { all: rows.length, allowed: 0, blocked: 0, cancelled: 0, unknown: 0 };
  for (const r of rows) counts[r.result] += 1;
  return counts;
}

const timeFmt = new Map<Locale, Intl.DateTimeFormat>();

/** Audit times need seconds: today shows hh:mm:ss, older entries show the date. */
export function formatAuditTime(at: Date, locale: Locale, now: Date = new Date()): string {
  if (at.toDateString() !== now.toDateString()) return formatDate(at, locale);
  let f = timeFmt.get(locale);
  if (!f) {
    f = new Intl.DateTimeFormat(locale === "vi" ? "vi-VN" : "en-GB", { hour: "2-digit", minute: "2-digit", second: "2-digit" });
    timeFmt.set(locale, f);
  }
  return f.format(at);
}
