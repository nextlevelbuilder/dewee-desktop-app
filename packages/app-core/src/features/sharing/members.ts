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

/** Local (demo) member list. Every action re-runs the same guards and is a no-op when refused. */
export function membersReducer(state: Member[], action: MembersAction): Member[] {
  switch (action.type) {
    case "set-role": {
      if (!checkMemberChange(state, action.actorRole, action.id, { kind: "role", role: action.role }).ok) return state;
      return state.map((m) => (m.id === action.id ? { ...m, role: action.role } : m));
    }
    case "remove": {
      if (!checkMemberChange(state, action.actorRole, action.id, { kind: "remove" }).ok) return state;
      return state.map((m) => (m.id === action.id ? { ...m, status: "removed", removedAt: action.at } : m));
    }
    case "invite": {
      if (!canManageMembers(action.actorRole)) return state;
      const check = checkInviteEmail(state, action.email);
      if (!check.ok) return state;
      const id = `invite-${check.email}`;
      return [...state.filter((m) => m.id !== id), { id, email: check.email, role: action.role, status: "pending", invitedAt: action.at }];
    }
    case "resend": {
      if (!canManageMembers(action.actorRole)) return state;
      return state.map((m) => (m.id === action.id && m.status === "pending" ? { ...m, invitedAt: action.at } : m));
    }
  }
}

export const memberLabel = (m: Member) => m.name ?? m.email;
