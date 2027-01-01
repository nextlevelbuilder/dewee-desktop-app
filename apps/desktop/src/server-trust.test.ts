import { describe, expect, it, vi } from "vitest";
import { createServerTrustHost } from "./server-trust";

describe("the desktop server certificate host", () => {
  it("sends only the origin and the language, and refuses an answer it does not know", async () => {
    const invoke = vi.fn().mockResolvedValueOnce("pinned").mockResolvedValueOnce("yes").mockResolvedValueOnce({ servers: 1 });
    const host = createServerTrustHost({ invoke }, () => "vi");
    await expect(host.review("https://chat.corp.example")).resolves.toBe("pinned");
    expect(invoke).toHaveBeenCalledWith("server_trust_review", { origin: "https://chat.corp.example", locale: "vi" });
    await expect(host.remove("https://chat.corp.example")).rejects.toThrow();
    await expect(host.list()).rejects.toThrow();
  });

  it("drops the certificate warning only when the person's pin was removed", async () => {
    const invoke = vi.fn().mockResolvedValueOnce("closed").mockResolvedValueOnce("removed");
    const refusal = { get: () => "https://chat.corp.example", subscribe: () => () => {}, forget: vi.fn() };
    const host = createServerTrustHost({ invoke }, () => "en", refusal);
    await host.remove("https://chat.corp.example");
    expect(refusal.forget).not.toHaveBeenCalled();
    await host.remove("https://chat.corp.example");
    expect(refusal.forget).toHaveBeenCalledWith("https://chat.corp.example");
  });
});
