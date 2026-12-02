import { KEPT_FEATURE_IDS } from "@dewee/core";
import { describe, expect, it } from "vitest";
import { createSignedOutParts } from "./signed-out";

describe("signed-out parts", () => {
  it.each(["web", "desktop"] as const)("keep every kept design feature gated on %s", (kind) => {
    const { capabilities } = createSignedOutParts(kind);
    for (const id of KEPT_FEATURE_IDS) expect(capabilities.get(id), id).toBe("gated");
    for (const id of ["member-roles", "spend-caps"] as const) expect(capabilities.get(id), id).toBe("gated");
  });
});
