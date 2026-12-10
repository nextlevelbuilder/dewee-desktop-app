import { describe, expect, it } from "vitest";
import { createSignedOutTransport } from "./signed-out-transport";
import { RpcError } from "./transport";

describe("signed-out transport", () => {
  it("reports signed-out and rejects every request without a network call", async () => {
    const t = createSignedOutTransport("web");
    expect(t.state()).toBe("signed-out");
    await expect(t.request("agents.list")).rejects.toBeInstanceOf(RpcError);
    await expect(t.request("chat.send")).rejects.toMatchObject({ code: "UNAUTHENTICATED" });
  });
});
