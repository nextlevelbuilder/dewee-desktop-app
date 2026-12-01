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

/** Canonical form for typed confirmations: NFC, trimmed, inner whitespace collapsed. */
export function normalizeTyped(value: string): string {
  return value.normalize("NFC").trim().replace(/\s+/g, " ");
}

/**
 * Precise-name confirmation: exact match after NFC normalisation and whitespace
 * trimming. Case matters, so the typed text must be the name as shown. NFC makes
 * decomposed Vietnamese input (combining marks) match the precomposed name.
 */
export function confirmsName(typed: string, expected: string): boolean {
  const t = normalizeTyped(typed);
  return t !== "" && t === normalizeTyped(expected);
}

/** Shared room as rendered by the client (sample-backed until a federation method exists). */
export interface SharedMessage {
  id: string;
  author: string;
  org: string;
  partner: boolean;
  agent: boolean;
  at: Date;
  text?: string;
  /** Mention inside `text` to highlight. */
  mention?: string;
  status?: { title: string; body: string };
}

export interface SharedRoomSample {
  id: string;
  name: string;
  ownerOrg: string;
  partner: PartnerWorkspace;
  status: ShareStatus;
  retentionYears: number;
  filesToPartner: "blocked" | "allowed";
  partnerMiniApps: string[];
  approvalPolicy: "every" | "task" | "risk";
  messages: SharedMessage[];
}
