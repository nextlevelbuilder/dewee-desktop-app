import { describe, expect, it } from "vitest";
import { deviceGrantRevokeOf, deviceRevokeOf } from "./client-relay";

const ID = "0b6f3c1e-8d2a-4c55-9b1e-2f4a6c8d0e12";
const KEY = "7c9e6679-7425-40de-944b-e07fc1f90ae7";

describe("device revoke params", () => {
  it("keeps only the id and the key", () => {
    expect(deviceRevokeOf({ deviceId: ID, idempotencyKey: KEY, extra: 1 })).toEqual({ deviceId: ID, idempotencyKey: KEY });
    expect(deviceGrantRevokeOf({ grantId: ID, idempotencyKey: KEY })).toEqual({ grantId: ID, idempotencyKey: KEY });
  });

  it.each([undefined, null, {}, [ID], { id: ID }])("refuses %j", (raw) => {
    expect(() => deviceRevokeOf(raw)).toThrow(expect.objectContaining({ code: "INVALID_REQUEST" }));
    expect(() => deviceGrantRevokeOf(raw)).toThrow(expect.objectContaining({ code: "INVALID_REQUEST" }));
  });

  it.each([
    ["grants", KEY],
    [` ${ID}`, KEY],
    [`${ID}/../x`, KEY],
    [ID, undefined],
    [ID, "revoke-1"],
    [ID, `${KEY}\n`],
  ])("refuses the id %j with the key %j", (id, idempotencyKey) => {
    expect(() => deviceRevokeOf({ deviceId: id, idempotencyKey })).toThrow(expect.objectContaining({ code: "INVALID_REQUEST" }));
    expect(() => deviceGrantRevokeOf({ grantId: id, idempotencyKey })).toThrow(expect.objectContaining({ code: "INVALID_REQUEST" }));
  });
});
