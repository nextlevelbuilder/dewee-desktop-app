/**
 * Cross-workspace sharing as presented by the client. A share exists only after both
 * owners approve; effective permissions are the intersection of both workspaces'
 * policies and are enforced by the owning Gateway, never by this UI.
 */
export type ShareStatus = "pending" | "active" | "declined" | "policy-denied" | "ended";
export type ShareScope = "room" | "direct";

export interface PartnerWorkspace {
  handle: string;
  name: string;
  /** Where the partner workspace is hosted, e.g. "Dewee Cloud" or "self-hosted". */
  hosting: string;
  /** Domain the partner proved it controls; absent means unverified. */
  verifiedDomain?: string;
}

export type HandleCheck = { ok: true; handle: string } | { ok: false; reason: "empty" | "invalid" };

const LABEL = "[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?";
const HANDLE = new RegExp(`^${LABEL}(?:\\.${LABEL})*$`);

/** Partner workspace handle or verified domain, normalised before any lookup. */
export function checkPartnerHandle(input: string): HandleCheck {
  const handle = input.trim().toLowerCase();
  if (handle === "") return { ok: false, reason: "empty" };
  if (handle.length > 253 || !HANDLE.test(handle)) return { ok: false, reason: "invalid" };
  return { ok: true, handle };
}

/** Matches a handle against known partners by workspace handle or verified domain. */
export function findPartner(partners: readonly PartnerWorkspace[], handle: string): PartnerWorkspace | undefined {
  return partners.find((p) => p.handle === handle || p.verifiedDomain === handle);
}

export type Tone = "accent" | "ok" | "warn" | "bad" | "neutral";

/** Status label key plus tone, so status is never colour alone. */
export function shareStatusView(status: ShareStatus): { tone: Tone; key: `share_${ShareStatus}` } {
  switch (status) {
    case "active":
      return { tone: "ok", key: "share_active" };
    case "pending":
      return { tone: "warn", key: "share_pending" };
    case "declined":
      return { tone: "neutral", key: "share_declined" };
    case "policy-denied":
      return { tone: "bad", key: "share_policy-denied" };
    case "ended":
      return { tone: "neutral", key: "share_ended" };
  }
}

/** Precise-name confirmation: exact match after trimming, case-insensitive. */
export function confirmsName(typed: string, expected: string): boolean {
  const t = typed.trim().toLocaleLowerCase();
  return t !== "" && t === expected.trim().toLocaleLowerCase();
}
