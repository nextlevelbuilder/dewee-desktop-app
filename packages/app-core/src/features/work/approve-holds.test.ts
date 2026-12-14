import { describe, expect, it } from "vitest";
import { approveHoldKey, HOLD_TTL_MS, type HoldStorage, holdApprove, isApproveHeld } from "./approve-holds";

const memoryStorage = (): HoldStorage & { getItem(key: string): string | null } => {
  const m = new Map<string, string>();
  return { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => void m.set(k, v) };
};

const scope = { server: null, user: { id: "u-1", name: "Lan" }, workspace: { id: "ws-1", name: "Acme" } };

describe("approve holds", () => {
  it("scopes holds by server, principal and workspace, and none without an identity", () => {
    const key = approveHoldKey(scope);
    expect(key).not.toBeNull();
    expect(approveHoldKey({ ...scope, server: "https://a.example" })).not.toBe(key);
    expect(approveHoldKey({ ...scope, user: { id: "u-2", name: "Minh" } })).not.toBe(key);
    expect(approveHoldKey({ ...scope, workspace: { id: "ws-2", name: "Other" } })).not.toBe(key);
    expect(approveHoldKey({ ...scope, user: null })).toBeNull();
    expect(approveHoldKey({ ...scope, workspace: null })).toBeNull();
  });

  it("keeps a hold for its scope until it runs out", () => {
    const storage = memoryStorage();
    const key = approveHoldKey(scope);
    const other = approveHoldKey({ ...scope, workspace: { id: "ws-2", name: "Other" } });
    holdApprove(key, "exec-1", storage, 1_000);
    expect(isApproveHeld(key, "exec-1", storage, 2_000)).toBe(true);
    expect(isApproveHeld(key, "exec-2", storage, 2_000)).toBe(false);
    expect(isApproveHeld(other, "exec-1", storage, 2_000)).toBe(false);
    expect(isApproveHeld(null, "exec-1", storage, 2_000)).toBe(false);
    expect(isApproveHeld(key, "exec-1", storage, 1_000 + HOLD_TTL_MS + 1)).toBe(false);
  });

  it("stores only approval ids and times, keeps the newest, and reads damaged storage as none", () => {
    const storage = memoryStorage();
    const key = approveHoldKey(scope) as string;
    for (let i = 0; i < 205; i++) holdApprove(key, `exec-${i}`, storage, 10_000 + i);
    const saved = JSON.parse(storage.getItem(key) as string) as Record<string, number>;
    expect(Object.keys(saved)).toHaveLength(200);
    expect(saved["exec-204"]).toBe(10_204);
    expect(saved["exec-0"]).toBeUndefined();
    storage.setItem(key, "{not json");
    expect(isApproveHeld(key, "exec-204", storage, 20_000)).toBe(false);
    storage.setItem(key, JSON.stringify({ "exec-1": "soon", ["x".repeat(101)]: 1 }));
    expect(isApproveHeld(key, "exec-1", storage, 20_000)).toBe(false);
    const before = storage.getItem(key);
    holdApprove(key, "", storage, 20_000);
    holdApprove(key, "x".repeat(101), storage, 20_000);
    expect(storage.getItem(key)).toBe(before);
  });
});
