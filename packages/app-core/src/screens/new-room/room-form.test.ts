import { describe, expect, it } from "vitest";
import { defaultAgent, normalizeRoomName, setAgentMode, validateRoomName } from "./room-form";

describe("room name", () => {
  it("normalises Vietnamese names", () => {
    expect(normalizeRoomName("  # Tết   2027 ")).toBe("tết-2027");
    expect(normalizeRoomName("Kho  HCM -- mới")).toBe("kho-hcm-mới");
  });

  it("validates presence, length, characters and duplicates", () => {
    expect(validateRoomName("", [])).toBe("nameRequired");
    expect(validateRoomName("a".repeat(49), [])).toBe("nameTooLong");
    expect(validateRoomName("giá/khuyến-mãi", [])).toBe("nameInvalid");
    expect(validateRoomName("kho-hcm", ["Kho-HCM"])).toBe("nameTaken");
    expect(validateRoomName("tết-2027", ["kho-hcm"])).toBeNull();
  });
});

describe("agent modes", () => {
  it("keeps a single coordinator", () => {
    const a = setAgentMode({ s: "coordinator", q: "mention" }, "q", "coordinator");
    expect(a).toEqual({ s: "mention", q: "coordinator" });
  });

  it("picks the coordinator, else the first active agent", () => {
    expect(defaultAgent(["s", "q"], { s: "mention", q: "coordinator" })).toBe("q");
    expect(defaultAgent(["s", "q"], { s: "off" })).toBe("q");
    expect(defaultAgent(["s"], { s: "off" })).toBeUndefined();
  });
});
