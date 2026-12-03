import { afterEach, describe, expect, it, vi } from "vitest";
import { announceSignOut } from "../../features/conversation/verified-key";
import type { SignInAdapter } from "../../features/start/sign-in-adapter";
import type { SignedInAccount } from "../../features/start/sign-in-flow";
import { createFakeAdapter, TEST_ACCOUNT } from "../../features/start/test-runtime.test-utils";
import { removeStoredAccount } from "./remove-excluded-account";

// The discard is what this test watches: it is spied on, never run.
vi.mock("../../features/conversation/verified-key", async (original) => ({
  ...(await original<typeof import("../../features/conversation/verified-key")>()),
  announceSignOut: vi.fn(async () => {}),
}));

const OTHER: SignedInAccount = {
  id: "acc-other",
  user: { id: "u-other", name: "Minh" },
  workspace: { id: "ws-other", name: "Other" },
  server: "self-hosted",
  where: "other.example",
};

function adapter(stored: SignedInAccount[], over: Partial<SignInAdapter> = {}) {
  return createFakeAdapter({ listAccounts: async () => stored, ...over }).adapter;
}

afterEach(() => {
  vi.mocked(announceSignOut).mockClear();
});

describe("removeStoredAccount", () => {
  it("discards what the device kept once the account is gone from the stored list", async () => {
    let stored = [TEST_ACCOUNT, OTHER];
    const signOut = vi.fn<SignInAdapter["signOut"]>(async (id) => {
      stored = stored.filter((a) => a.id !== id);
    });
    const host = createFakeAdapter({ listAccounts: async () => stored, signOut }).adapter;
    expect(await removeStoredAccount(host, OTHER)).toBe(true);
    expect(signOut.mock.calls[0]?.[0]).toBe(OTHER.id);
    expect(announceSignOut).toHaveBeenCalledExactlyOnceWith(OTHER);
  });

  it("keeps what the device kept while the account is still listed, even when sign-out resolved", async () => {
    // No session is active, so a sign-out that resolves proves nothing; only the list can.
    const host = adapter([OTHER], { signOut: vi.fn(async () => {}) });
    expect(await removeStoredAccount(host, OTHER)).toBe(false);
    expect(announceSignOut).not.toHaveBeenCalled();
  });

  it("keeps it when sign-out failed and the account is still listed", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const host = adapter([OTHER], {
        signOut: vi.fn(async () => {
          throw new Error("secure store refused");
        }),
      });
      expect(await removeStoredAccount(host, OTHER)).toBe(false);
      expect(announceSignOut).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  it("keeps it when the stored list cannot be read", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const host = adapter([], {
        listAccounts: async () => {
          throw new Error("store unavailable");
        },
      });
      expect(await removeStoredAccount(host, OTHER)).toBe(false);
      expect(announceSignOut).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });
});
