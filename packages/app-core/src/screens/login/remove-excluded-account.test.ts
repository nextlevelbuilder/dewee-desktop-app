import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { keepUntilSignOut, SIGN_OUT_CHECK_MS, signOutsSettled, verifiedKey } from "../../features/conversation/verified-key";
import type { SignInAdapter } from "../../features/start/sign-in-adapter";
import { type SignedInAccount, SignInFailure } from "../../features/start/sign-in-flow";
import { createFakeAdapter, TEST_ACCOUNT } from "../../features/start/test-runtime.test-utils";
import { removeStoredAccount } from "./remove-excluded-account";

const OTHER: SignedInAccount = {
  id: "acc-other",
  user: { id: "u-other", name: "Minh" },
  workspace: { id: "ws-other", name: "Other" },
  server: "self-hosted",
  where: "other.example",
};

// What this device keeps for each account, watched through the real discard path.
const kept = [verifiedKey(OTHER, "conv-1"), verifiedKey(TEST_ACCOUNT, "conv-2")];
const discard = vi.fn<(keys: string[]) => void>();
let unregister: () => void;
beforeEach(() => {
  unregister = keepUntilSignOut({ keys: () => kept, discard });
});
afterEach(() => {
  unregister();
  discard.mockReset();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

/** A host whose stored list is `stored()`; sign-out runs `signOut`. */
function host(stored: () => SignedInAccount[], signOut: SignInAdapter["signOut"], over: Partial<SignInAdapter> = {}) {
  return createFakeAdapter({ listAccounts: async () => stored(), signOut: vi.fn(signOut), ...over }).adapter;
}

describe("removeStoredAccount", () => {
  it("discards only that account's data once it is gone from the stored list", async () => {
    let stored = [TEST_ACCOUNT, OTHER];
    const adapter = host(
      () => stored,
      async (id) => {
        stored = stored.filter((a) => a.id !== id);
      },
    );
    expect(await removeStoredAccount(adapter, OTHER)).toBe("removed");
    expect(adapter.signOut).toHaveBeenCalledTimes(1);
    expect(vi.mocked(adapter.signOut).mock.calls[0]?.[0]).toBe(OTHER.id);
    expect(discard).toHaveBeenCalledExactlyOnceWith([verifiedKey(OTHER, "conv-1")]);
  });

  it("discards nothing while the account is still listed, even when sign-out resolved", async () => {
    // No session is active, so a sign-out that resolves proves nothing; only the list can.
    const adapter = host(
      () => [OTHER],
      async () => {},
    );
    expect(await removeStoredAccount(adapter, OTHER)).toBe("still-stored");
    expect(discard).not.toHaveBeenCalled();
  });

  it("discards nothing when the host could not read the account's sign-in to sign it out", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    // The host refuses before it marks anything, so the account stays listed.
    const adapter = host(
      () => [OTHER],
      async () => {
        throw new SignInFailure("secure-store");
      },
    );
    expect(await removeStoredAccount(adapter, OTHER)).toBe("still-stored");
    expect(discard).not.toHaveBeenCalled();
  });

  it.each(["local-copy-pending", "local-copy-kept"] as const)("reports a refused deletion as signed out with %s", async (notice) => {
    // As the host does: the store refuses the deletion, so it withholds the account from the
    // list and resolves with what is left on the device.
    let stored = [OTHER];
    const adapter = host(
      () => stored,
      async (id) => {
        stored = stored.filter((a) => a.id !== id);
        return notice;
      },
    );
    expect(await removeStoredAccount(adapter, OTHER)).toBe(notice);
    expect(discard).toHaveBeenCalledExactlyOnceWith([verifiedKey(OTHER, "conv-1")]);
  });

  it("discards nothing when the host reports a notice but still lists the account", async () => {
    const adapter = host(
      () => [OTHER],
      async () => "local-copy-pending",
    );
    expect(await removeStoredAccount(adapter, OTHER)).toBe("still-stored");
    expect(discard).not.toHaveBeenCalled();
  });

  it("reports any other failure that left the account unlisted as removed", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    // The device's copy is gone; only the server could not be told.
    let stored = [OTHER];
    const adapter = host(
      () => stored,
      async (id) => {
        stored = stored.filter((a) => a.id !== id);
        throw new SignInFailure("unreachable");
      },
    );
    expect(await removeStoredAccount(adapter, OTHER)).toBe("removed");
    expect(discard).toHaveBeenCalledTimes(1);
  });

  it("discards nothing when the stored list cannot be read", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const adapter = host(
      () => {
        throw new Error("store unavailable");
      },
      async () => {},
    );
    expect(await removeStoredAccount(adapter, OTHER)).toBe("still-stored");
    expect(discard).not.toHaveBeenCalled();
  });

  it("discards nothing when the stored list does not load in time, and a waiting send waits for it", async () => {
    vi.useFakeTimers();
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const adapter = host(
      () => [],
      async () => {},
      { listAccounts: () => new Promise<SignedInAccount[]>(() => {}) },
    );
    const outcome = removeStoredAccount(adapter, OTHER);
    await vi.advanceTimersByTimeAsync(0);
    let settled = false;
    void signOutsSettled().then(() => {
      settled = true;
    });
    await vi.advanceTimersByTimeAsync(SIGN_OUT_CHECK_MS - 1);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(await outcome).toBe("still-stored");
    expect(settled).toBe(true);
    expect(discard).not.toHaveBeenCalled();
  });

  it("discards nothing while the account is the active one", async () => {
    // Listing alone would say it is gone; the active session says it is not.
    const fake = createFakeAdapter(
      { listAccounts: async () => [], signOut: vi.fn(async () => {}) },
      { status: "signed-in", account: OTHER },
    );
    expect(await removeStoredAccount(fake.adapter, OTHER)).toBe("still-stored");
    expect(discard).not.toHaveBeenCalled();
  });
});
