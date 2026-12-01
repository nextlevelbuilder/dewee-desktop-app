/**
 * Workspace member rules applied in the UI before any write is offered. The Gateway
 * re-checks every change; these guards only keep the UI from proposing a change the
 * server must refuse (for example leaving a workspace without an owner).
 */
export type Role = "owner" | "admin" | "member";
/** Roles this screen can assign. Promotion to owner is not part of the design. */
export type AssignableRole = Exclude<Role, "owner">;
export type MemberStatus = "active" | "pending" | "removed";

export interface Member {
  id: string;
  /** Display name; pending invites may only have an e-mail address. */
  name?: string;
  email: string;
  role: Role;
  status: MemberStatus;
  invitedAt?: Date;
  removedAt?: Date;
}

export type MemberChange = { kind: "role"; role: AssignableRole } | { kind: "remove" };

export type GuardResult = { ok: true } | { ok: false; reason: "unknown" | "not-active" | "insufficient-role" | "last-owner" | "no-op" };

export const activeOwnerCount = (members: readonly Member[]) => members.filter((m) => m.role === "owner" && m.status === "active").length;

export function canManageMembers(actorRole: Role | undefined): boolean {
  return actorRole === "owner" || actorRole === "admin";
}

/**
 * Single source for both disabling a control and re-checking at confirm time.
 * Only active owners count toward the last-owner rule; a pending owner invite cannot
 * keep the workspace administrable.
 */
export function checkMemberChange(members: readonly Member[], actorRole: Role | undefined, id: string, change: MemberChange): GuardResult {
  const target = members.find((m) => m.id === id);
  if (!target) return { ok: false, reason: "unknown" };
  if (!canManageMembers(actorRole)) return { ok: false, reason: "insufficient-role" };
  if (target.status !== "active") return { ok: false, reason: "not-active" };
  if (target.role === "owner" && actorRole !== "owner") return { ok: false, reason: "insufficient-role" };
  if (change.kind === "role" && change.role === target.role) return { ok: false, reason: "no-op" };
  if (target.role === "owner" && activeOwnerCount(members) <= 1) return { ok: false, reason: "last-owner" };
  return { ok: true };
}

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export type InviteCheck = { ok: true; email: string } | { ok: false; reason: "invalid" | "duplicate" };

export function checkInviteEmail(members: readonly Member[], input: string): InviteCheck {
  const email = input.trim().toLowerCase();
  if (email.length > 254 || !EMAIL.test(email)) return { ok: false, reason: "invalid" };
  if (members.some((m) => m.status !== "removed" && m.email.toLowerCase() === email)) return { ok: false, reason: "duplicate" };
  return { ok: true, email };
}

export type MembersAction =
  | { type: "set-role"; actorRole: Role | undefined; id: string; role: AssignableRole }
  | { type: "remove"; actorRole: Role | undefined; id: string; at: Date }
  | { type: "invite"; actorRole: Role | undefined; email: string; role: AssignableRole; at: Date }
  | { type: "resend"; actorRole: Role | undefined; id: string; at: Date };

export type Refusal = Exclude<GuardResult, { ok: true }>["reason"] | "invalid" | "duplicate";

/** Why an action would be refused (null when it applies). The reducer and the announcements share it. */
export function refusalOf(members: readonly Member[], action: MembersAction): Refusal | null {
  switch (action.type) {
    case "set-role": {
      const check = checkMemberChange(members, action.actorRole, action.id, { kind: "role", role: action.role });
      return check.ok ? null : check.reason;
    }
    case "remove": {
      const check = checkMemberChange(members, action.actorRole, action.id, { kind: "remove" });
      return check.ok ? null : check.reason;
    }
    case "invite": {
      if (!canManageMembers(action.actorRole)) return "insufficient-role";
      const check = checkInviteEmail(members, action.email);
      return check.ok ? null : check.reason;
    }
    case "resend": {
      if (!canManageMembers(action.actorRole)) return "insufficient-role";
      return members.some((m) => m.id === action.id && m.status === "pending") ? null : "unknown";
    }
  }
}

/** Local (demo) member list. Every action re-runs the same guards and returns the same state when refused. */
export function membersReducer(state: Member[], action: MembersAction): Member[] {
  if (refusalOf(state, action) !== null) return state;
  switch (action.type) {
    case "set-role":
      return state.map((m) => (m.id === action.id ? { ...m, role: action.role } : m));
    case "remove":
      return state.map((m) => (m.id === action.id ? { ...m, status: "removed", removedAt: action.at } : m));
    case "invite": {
      const email = action.email.trim().toLowerCase();
      const id = `invite-${email}`;
      return [...state.filter((m) => m.id !== id), { id, email, role: action.role, status: "pending", invitedAt: action.at }];
    }
    case "resend":
      return state.map((m) => (m.id === action.id ? { ...m, invitedAt: action.at } : m));
  }
}

export const memberLabel = (m: Member) => m.name ?? m.email;

const sameName = (a: string, b: string) => a.normalize("NFC").trim().toLocaleLowerCase() === b.normalize("NFC").trim().toLocaleLowerCase();

/**
 * Label that tells people apart: the display name, plus the e-mail when another listed
 * person (any status) has the same name after normalisation. Used for accessible names,
 * dialog titles and announcements so a destructive action never names an ambiguous person.
 */
export function distinctLabel(m: Member, members: readonly Member[]): string {
  const name = m.name;
  if (name === undefined) return m.email;
  const clash = members.some((o) => o.id !== m.id && o.name !== undefined && sameName(o.name, name));
  return clash ? `${name} (${m.email})` : name;
}
