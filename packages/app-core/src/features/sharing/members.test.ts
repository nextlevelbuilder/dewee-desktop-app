import { describe, expect, it } from "vitest";
import { activeOwnerCount, checkInviteEmail, checkMemberChange, type Member, membersReducer } from "./members";

const owner = (id: string, status: Member["status"] = "active"): Member => ({
  id,
  name: id,
  email: `${id}@x.example`,
  role: "owner",
  status,
});
const admin: Member = { id: "admin", name: "Admin", email: "admin@x.example", role: "admin", status: "active" };
const member: Member = { id: "member", name: "Member", email: "member@x.example", role: "member", status: "active" };
const pending: Member = { id: "pending", email: "p@x.example", role: "member", status: "pending" };
const AT = new Date("2026-12-02T03:00:00Z");

describe("last-owner guard", () => {
  it("blocks demoting the sole owner", () => {
    expect(checkMemberChange([owner("o1"), admin], "owner", "o1", { kind: "role", role: "admin" })).toEqual({
      ok: false,
      reason: "last-owner",
    });
  });

  it("blocks removing the sole owner", () => {
    expect(checkMemberChange([owner("o1"), admin], "owner", "o1", { kind: "remove" })).toEqual({ ok: false, reason: "last-owner" });
  });

  it("allows the first of two owners to leave, then blocks the second", () => {
    const start = [owner("o1"), owner("o2"), member];
    expect(checkMemberChange(start, "owner", "o1", { kind: "remove" })).toEqual({ ok: true });
    const after = membersReducer(start, { type: "remove", actorRole: "owner", id: "o1", at: AT });
    expect(activeOwnerCount(after)).toBe(1);
    expect(checkMemberChange(after, "owner", "o2", { kind: "role", role: "member" })).toEqual({ ok: false, reason: "last-owner" });
    expect(membersReducer(after, { type: "remove", actorRole: "owner", id: "o2", at: AT })).toBe(after);
  });

  it("does not count a pending owner invite", () => {
    const list = [owner("o1"), owner("o2", "pending")];
    expect(activeOwnerCount(list)).toBe(1);
    expect(checkMemberChange(list, "owner", "o1", { kind: "remove" })).toEqual({ ok: false, reason: "last-owner" });
  });

  it("rejects an unknown member id", () => {
    expect(checkMemberChange([owner("o1")], "owner", "nobody", { kind: "remove" })).toEqual({ ok: false, reason: "unknown" });
  });
});

describe("member change rules", () => {
  const list = [owner("o1"), admin, member, pending];

  it("lets an owner change a member role", () => {
    expect(checkMemberChange(list, "owner", "member", { kind: "role", role: "admin" })).toEqual({ ok: true });
    const next = membersReducer(list, { type: "set-role", actorRole: "owner", id: "member", role: "admin" });
    expect(next.find((m) => m.id === "member")?.role).toBe("admin");
  });

  it("refuses same-role changes as a no-op", () => {
    expect(checkMemberChange(list, "owner", "admin", { kind: "role", role: "admin" })).toEqual({ ok: false, reason: "no-op" });
  });

  it("keeps members read-only and admins away from owners", () => {
    expect(checkMemberChange(list, "member", "admin", { kind: "remove" })).toEqual({ ok: false, reason: "insufficient-role" });
    expect(checkMemberChange(list, undefined, "member", { kind: "remove" })).toEqual({ ok: false, reason: "insufficient-role" });
    expect(checkMemberChange([owner("o1"), owner("o2"), admin], "admin", "o1", { kind: "remove" })).toEqual({
      ok: false,
      reason: "insufficient-role",
    });
    expect(checkMemberChange(list, "admin", "member", { kind: "remove" })).toEqual({ ok: true });
  });

  it("refuses role changes and removal for pending or removed people", () => {
    expect(checkMemberChange(list, "owner", "pending", { kind: "role", role: "admin" })).toEqual({ ok: false, reason: "not-active" });
  });

  it("marks a removed member with the removal time", () => {
    const next = membersReducer(list, { type: "remove", actorRole: "owner", id: "member", at: AT });
    expect(next.find((m) => m.id === "member")).toMatchObject({ status: "removed", removedAt: AT });
  });
});

describe("invites", () => {
  const list = [owner("o1"), member];

  it("normalises and validates e-mail addresses", () => {
    expect(checkInviteEmail(list, "  New@Shop.Example ")).toEqual({ ok: true, email: "new@shop.example" });
    expect(checkInviteEmail(list, "not-an-email")).toEqual({ ok: false, reason: "invalid" });
    expect(checkInviteEmail(list, "MEMBER@x.example")).toEqual({ ok: false, reason: "duplicate" });
  });

  it("adds a pending invite only for managers", () => {
    const added = membersReducer(list, { type: "invite", actorRole: "owner", email: "new@shop.example", role: "member", at: AT });
    expect(added.at(-1)).toMatchObject({ email: "new@shop.example", status: "pending", invitedAt: AT });
    expect(membersReducer(list, { type: "invite", actorRole: "member", email: "new@shop.example", role: "member", at: AT })).toBe(list);
  });

  it("resends only pending invites", () => {
    const later = new Date(AT.getTime() + 1000);
    const next = membersReducer([pending, member], { type: "resend", actorRole: "admin", id: "pending", at: later });
    expect(next[0]?.invitedAt).toEqual(later);
  });
});
