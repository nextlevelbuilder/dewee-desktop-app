import { withoutFileTokens } from "@dewee/core";

/** The one card contract this app reads (`dewee.ui-action.v1` on the Gateway). */
const SCHEMA = "dewee.ui-action.v1";

const KINDS = [
  "choice_request",
  "secret_request",
  "oauth_request",
  "permission_request",
  "install_request",
  "upload_request",
  "plan_review",
  "connection_test",
  "command_preview",
  "setup_progress",
  "handoff",
  "support_ticket_review",
  "pairing_request",
  "channel_claim",
] as const;
const STATUSES = ["pending", "resolved", "cancelled", "expired", "failed"] as const;

export type SetupCardKind = (typeof KINDS)[number];
export type SetupCardStatus = (typeof STATUSES)[number];

/**
 * A setup card as this app shows it: what it is about, never how to answer it. The card's payload
 * (targets, commands, pairing codes, claim links) is not kept. `supported: false` stands for a card
 * of another version or shape, and holds nothing the card said.
 */
export type SetupCard = {
  id: string;
  /** The conversation it was shown in, as this app knows it: never read from the card. */
  sessionKey: string;
} & (
  | { supported: false }
  | { supported: true; kind: SetupCardKind; status: SetupCardStatus; title: string; body: string; expiresAt: number }
);

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const oneOf = <T extends string>(values: readonly T[], v: unknown): T | undefined => values.find((x) => x === v);
/** Plain text of at most `max` characters, as the contract bounds it; undefined for anything else. */
const text = (v: unknown, max: number) => (typeof v === "string" && Array.from(v).length <= max ? withoutFileTokens(v).trim() : undefined);

/** The setup card a tool result's payload carries beside the tool's name; null when it carries none. */
export function parseSetupCard(payload: Record<string, unknown> | undefined, sessionKey: string): SetupCard | null {
  const raw = payload?.ui_action;
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const v = raw as Record<string, unknown>;
  const id = typeof v.id === "string" && UUID.test(v.id) ? v.id.toLowerCase() : undefined;
  const kind = oneOf(KINDS, v.kind);
  const status = oneOf(STATUSES, v.status);
  const title = text(v.title, 120);
  const body = v.body === undefined ? "" : text(v.body, 1000);
  const expiresAt = typeof v.expires_at === "string" ? Date.parse(v.expires_at) : Number.NaN;
  if (v.schema !== SCHEMA || !id || !kind || !status || !title || body === undefined || Number.isNaN(expiresAt)) {
    // Told apart by the tool call it came with, so two such cards are both shown.
    return { id: id ?? `call-${String(payload?.id ?? "")}`, sessionKey, supported: false };
  }
  return { id, sessionKey, supported: true, kind, status, title, body, expiresAt };
}

/** Kinds that only show progress or a next step: while open, nothing in them waits for the person. */
export const INFO_KINDS: ReadonlySet<SetupCardKind> = new Set<SetupCardKind>(["setup_progress", "handoff"]);

/**
 * The console page of this conversation at the address the person signed in to: Dewee Cloud's, or a
 * self-hosted server's own. Built only from the signed-in session (`server`, `workspaceId`) and the
 * open conversation. Null while either is missing, as in a demo.
 *
 * A server may publish another address for its console (`console_origin` in its server check,
 * `consoleOriginOf`): one signed in to through an alias host, or with its console on a host of its
 * own. Both hosts read that check only for a connector reconnect and pass none of it on to the
 * screens, so it is not known here, and this link stays on the sign-in address.
 */
export function consoleChatUrl(server: string | null, workspaceId: string | undefined, sessionKey: string): string | null {
  if (!server || !workspaceId) return null;
  return `${server}/workspaces/${encodeURIComponent(workspaceId)}/chat?${new URLSearchParams({ session: sessionKey })}`;
}
