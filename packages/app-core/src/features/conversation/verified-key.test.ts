// @vitest-environment jsdom
import { waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SignedInAccount } from "../start/sign-in-flow";
import { createFakeAdapter, TEST_ACCOUNT } from "../start/test-runtime.test-utils";
import {
  announceSignOut,
  discardIfSignedOut,
  HEARD_SIGN_OUT_MS,
  keepUntilSignOut,
  SIGN_OUT_CHECK_MS,
  setSignOutAdapter,
  signOutAccount,
  signOutsSettled,
  verifiedKey,
} from "./verified-key";

const OTHER_ACCOUNT: SignedInAccount = { ...TEST_ACCOUNT, id: "acc-other", user: { id: "u-other", name: "Minh" } };
const CHANNEL = "dewee:sign-out";
const mine = verifiedKey(TEST_ACCOUNT, "room:s-1");
const minesElsewhere = verifiedKey({ ...TEST_ACCOUNT, workspace: { id: "ws-2", name: "Two" } }, "dm:u-9");
const theirs = verifiedKey(OTHER_ACCOUNT, "room:s-1");

/** A store holding `keys`, registered for sign-out like the drafts and unsent messages are. */
function store(register: typeof keepUntilSignOut = keepUntilSignOut) {
  const held = new Set([mine, minesElsewhere, theirs]);
  const stop = register({
    keys: () => held.keys(),
    discard: (keys) => {
      for (const key of keys) held.delete(key);
    },
  });
  cleanups.push(stop);
  return held;
}

/** Another window of the app, on the same channel. */
function otherWindow() {
  const heard: unknown[] = [];
  const peer = new BroadcastChannel(CHANNEL);
  peer.onmessage = (e) => heard.push(e.data);
  cleanups.push(() => peer.close());
  return { peer, heard };
}

let cleanups: (() => void)[] = [];
beforeEach(() => {
  vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => {
  for (const c of cleanups) c();
  cleanups = [];
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("signOutAccount", () => {
  const signedIn = { status: "signed-in", account: TEST_ACCOUNT } as const;

  it("signs the account out, then discards only that account's keys, in all of its workspaces", async () => {
    const held = store();
    const fake = createFakeAdapter({}, signedIn);
    expect(await signOutAccount(fake.adapter, TEST_ACCOUNT)).toBe(true);
    expect(fake.adapter.signOut).toHaveBeenCalledWith(TEST_ACCOUNT.id, expect.any(AbortSignal));
    expect([...held]).toEqual([theirs]);
  });

  it("drops nothing when the sign-out fails and the account is still signed in", async () => {
    const held = store();
    let keysWhenSignOutRan: string[] = [];
    const fake = createFakeAdapter(
      {
        signOut: vi.fn(async () => {
          keysWhenSignOutRan = [...held];
          throw new Error("server unreachable");
        }),
      },
      signedIn,
    );
    expect(await signOutAccount(fake.adapter, TEST_ACCOUNT)).toBe(false);
    // Nothing went before the sign-out ran, and nothing after it failed.
    expect(keysWhenSignOutRan).toEqual([mine, minesElsewhere, theirs]);
    expect([...held]).toEqual([mine, minesElsewhere, theirs]);
  });

  it("discards when the session ended even though the sign-out then rejected", async () => {
    const held = store();
    const fake = createFakeAdapter({}, signedIn);
    fake.adapter.signOut = vi.fn(async () => {
      // Credentials gone on this device, then the server revoke failed.
      fake.setSession({ status: "signed-out" });
      throw new Error("revoke failed");
    });
    expect(await signOutAccount(fake.adapter, TEST_ACCOUNT)).toBe(true);
    expect([...held]).toEqual([theirs]);
  });

  it("counts a sign-out that left another account active as done once this one is no longer stored", async () => {
    const held = store();
    const fake = createFakeAdapter({ listAccounts: async () => [OTHER_ACCOUNT] }, signedIn);
    fake.adapter.signOut = vi.fn(async () => fake.setSession({ status: "signed-in", account: OTHER_ACCOUNT }));
    expect(await signOutAccount(fake.adapter, TEST_ACCOUNT)).toBe(true);
    expect([...held]).toEqual([theirs]);
  });

  it("never counts another active account as signed out while this one is still stored", async () => {
    const held = store();
    const fake = createFakeAdapter({ listAccounts: async () => [TEST_ACCOUNT, OTHER_ACCOUNT] }, signedIn);
    fake.adapter.signOut = vi.fn(async () => {
      fake.setSession({ status: "signed-in", account: OTHER_ACCOUNT });
      throw new Error("revoke failed");
    });
    expect(await signOutAccount(fake.adapter, TEST_ACCOUNT)).toBe(false);
    expect([...held]).toEqual([mine, minesElsewhere, theirs]);
  });

  it("drops nothing for a stored account that is not active when its sign-out fails", async () => {
    const held = store();
    const signOut = vi.fn(async () => {
      throw new Error("server unreachable");
    });
    const fake = createFakeAdapter(
      { signOut, listAccounts: async () => [TEST_ACCOUNT, OTHER_ACCOUNT] },
      { status: "signed-in", account: OTHER_ACCOUNT },
    );
    expect(await signOutAccount(fake.adapter, TEST_ACCOUNT)).toBe(false);
    expect([...held]).toEqual([mine, minesElsewhere, theirs]);
  });

  it("confirms nothing when the stored accounts cannot be read", async () => {
    const held = store();
    const listAccounts = vi.fn(async (): Promise<SignedInAccount[]> => {
      throw new Error("keychain locked");
    });
    const fake = createFakeAdapter({ listAccounts }, signedIn);
    fake.adapter.signOut = vi.fn(async () => fake.setSession({ status: "signed-in", account: OTHER_ACCOUNT }));
    expect(await signOutAccount(fake.adapter, TEST_ACCOUNT)).toBe(false);
    expect([...held]).toEqual([mine, minesElsewhere, theirs]);
  });
});

describe("a stored-account list that never answers", () => {
  it("confirms nothing once the check's time is up, and never holds up a waiting send", async () => {
    const held = store();
    // The sign-out left another account active, so only the stored accounts could confirm it.
    const fake = createFakeAdapter(
      { listAccounts: () => new Promise<SignedInAccount[]>(() => {}) },
      { status: "signed-in", account: OTHER_ACCOUNT },
    );
    vi.useFakeTimers();
    try {
      const outcome = discardIfSignedOut(fake.adapter, TEST_ACCOUNT);
      let settled = false;
      const waiting = signOutsSettled().then(() => {
        settled = true;
      });
      await vi.advanceTimersByTimeAsync(SIGN_OUT_CHECK_MS - 1);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(await outcome).toBe(false);
      await waiting;
      expect([...held]).toEqual([mine, minesElsewhere, theirs]);
    } finally {
      // Let the check's own time limit end so no unfinished check outlives this test.
      await vi.runOnlyPendingTimersAsync();
      vi.useRealTimers();
    }
  });
});

describe("a sign-out in another window", () => {
  // This window's adapter confirms the sign-out: nobody is signed in here.
  beforeEach(() => setSignOutAdapter(createFakeAdapter({}, { status: "signed-out" }).adapter));
  afterEach(() => setSignOutAdapter(null));

  it("is announced with an opaque digest only, and discards that account's keys where it is heard", async () => {
    const { peer, heard } = otherWindow();
    const held = store();
    await announceSignOut(TEST_ACCOUNT);
    await waitFor(() => expect(heard).toHaveLength(1));
    const message = heard[0];
    expect(message).toEqual({ v: 1, account: expect.stringMatching(/^[0-9a-f]{64}$/) });
    const wire = JSON.stringify(message);
    for (const part of [TEST_ACCOUNT.id, TEST_ACCOUNT.user.id, TEST_ACCOUNT.where, TEST_ACCOUNT.user.name])
      expect(wire).not.toContain(part);

    // This window, holding the account's keys again, hears the same message from the other window.
    held.add(mine).add(minesElsewhere);
    peer.postMessage(message);
    await waitFor(() => expect([...held]).toEqual([theirs]));
  });

  it("ignores messages that are not a sign-out", async () => {
    const { peer, heard } = otherWindow();
    const held = store();
    await announceSignOut(OTHER_ACCOUNT);
    await waitFor(() => expect(heard).toHaveLength(1));
    held.add(theirs);
    for (const junk of [
      "sign-out",
      null,
      { v: 2, account: "0".repeat(64) },
      { v: 1, account: "acc-1" },
      { v: 1, account: TEST_ACCOUNT.id },
    ]) {
      peer.postMessage(junk);
    }
    // Messages arrive in order: once the real one is applied, the junk before it was not.
    peer.postMessage(heard[0]);
    await waitFor(() => expect(held.has(theirs)).toBe(false));
    expect(held.has(mine) && held.has(minesElsewhere)).toBe(true);
  });

  it("uses the storage event where BroadcastChannel is missing, and leaves nothing stored", async () => {
    vi.stubGlobal("BroadcastChannel", undefined);
    vi.resetModules();
    const fresh = await import("./verified-key");
    fresh.setSignOutAdapter(createFakeAdapter({}, { status: "signed-out" }).adapter);
    const held = store(fresh.keepUntilSignOut);
    const setItem = vi.spyOn(Storage.prototype, "setItem");

    await fresh.announceSignOut(TEST_ACCOUNT);
    expect(setItem).toHaveBeenCalledTimes(1);
    const [key, value] = setItem.mock.calls[0] ?? [];
    expect(key).toBe(CHANNEL);
    const written: unknown = JSON.parse(value ?? "");
    expect(written).toEqual({ v: 1, account: expect.stringMatching(/^[0-9a-f]{64}$/), nonce: expect.any(String) });
    expect(localStorage.getItem(CHANNEL)).toBeNull();
    expect([...held]).toEqual([theirs]);

    // Another window writes the same entry: the storage event carries it here.
    held.add(mine);
    window.dispatchEvent(new StorageEvent("storage", { key: CHANNEL, newValue: "not json" }));
    window.dispatchEvent(new StorageEvent("storage", { key: CHANNEL, newValue: value }));
    await waitFor(() => expect([...held]).toEqual([theirs]));
  });

  it("discards only what this window's adapter confirms is signed out, so a message alone discards nothing", async () => {
    const { peer, heard } = otherWindow();
    await announceSignOut(TEST_ACCOUNT);
    await announceSignOut(OTHER_ACCOUNT);
    await waitFor(() => expect(heard).toHaveLength(2));
    const [forTest, forOther] = heard;
    // Here the test account is still active and stored; the other account is gone.
    let stored: SignedInAccount[] = [TEST_ACCOUNT];
    const fake = createFakeAdapter({ listAccounts: async () => stored }, { status: "signed-in", account: TEST_ACCOUNT });
    setSignOutAdapter(fake.adapter);
    const held = store();
    peer.postMessage(forTest);
    peer.postMessage(forOther);
    await waitFor(() => expect(held.has(theirs)).toBe(false));
    await signOutsSettled();
    expect(held.has(mine) && held.has(minesElsewhere)).toBe(true);

    // The sign-out reaches this window's adapter later, its account no longer stored: it goes then.
    stored = [];
    fake.setSession({ status: "signed-out" });
    await waitFor(() => expect([...held]).toEqual([]));
  });

  it("remembers a claim for the account signed in here even when nothing of it is kept yet", async () => {
    const { peer, heard } = otherWindow();
    await announceSignOut(TEST_ACCOUNT);
    await waitFor(() => expect(heard).toHaveLength(1));
    let stored: SignedInAccount[] = [TEST_ACCOUNT];
    const fake = createFakeAdapter({ listAccounts: async () => stored }, { status: "signed-in", account: TEST_ACCOUNT });
    setSignOutAdapter(fake.adapter);
    const held = store();
    held.clear();
    peer.postMessage(heard[0]);
    await new Promise((resolve) => setTimeout(resolve, 50));
    await signOutsSettled();

    // Written after the claim and before this window sees the session end.
    held.add(mine);
    held.add(theirs);
    stored = [];
    fake.setSession({ status: "signed-out" });
    await waitFor(() => expect([...held]).toEqual([theirs]));
  });

  it("never lets a claim turn an expiry here into a discard while the account is still stored", async () => {
    const { peer, heard } = otherWindow();
    await announceSignOut(TEST_ACCOUNT);
    await waitFor(() => expect(heard).toHaveLength(1));
    const fake = createFakeAdapter({ listAccounts: async () => [TEST_ACCOUNT] }, { status: "signed-in", account: TEST_ACCOUNT });
    setSignOutAdapter(fake.adapter);
    const held = store();
    const getSession = vi.spyOn(fake.adapter, "getSession");
    // A forged claim while the account is active here, then a real expiry within the minute.
    peer.postMessage(heard[0]);
    await waitFor(() => expect(getSession).toHaveBeenCalled());
    await signOutsSettled();
    fake.setSession({ status: "signed-out" });
    await signOutsSettled();
    expect([...held]).toEqual([mine, minesElsewhere, theirs]);
  });

  it("confirms nothing for a claim while the stored accounts cannot be read, even with no session here", async () => {
    const { peer, heard } = otherWindow();
    await announceSignOut(TEST_ACCOUNT);
    await waitFor(() => expect(heard).toHaveLength(1));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const fake = createFakeAdapter(
      {
        listAccounts: async () => {
          throw new Error("storage locked");
        },
      },
      { status: "signed-out" },
    );
    setSignOutAdapter(fake.adapter);
    const held = store();
    const getSession = vi.spyOn(fake.adapter, "getSession");
    peer.postMessage(heard[0]);
    await waitFor(() => expect(getSession).toHaveBeenCalled());
    await signOutsSettled();
    expect([...held]).toEqual([mine, minesElsewhere, theirs]);
    expect(warn).toHaveBeenCalled();
  });

  it("discards nothing on its own: a claim this window never confirmed lapses before a later expiry here", async () => {
    const { peer, heard } = otherWindow();
    await announceSignOut(TEST_ACCOUNT);
    await waitFor(() => expect(heard).toHaveLength(1));
    const fake = createFakeAdapter({ listAccounts: async () => [TEST_ACCOUNT] }, { status: "signed-in", account: TEST_ACCOUNT });
    setSignOutAdapter(fake.adapter);
    const held = store();
    const listAccounts = vi.spyOn(fake.adapter, "listAccounts");
    const getSession = vi.spyOn(fake.adapter, "getSession");
    peer.postMessage(heard[0]);
    // The claim is checked once it arrives; the account is still active here, so it stays a claim.
    await waitFor(() => expect(getSession).toHaveBeenCalled());
    await signOutsSettled();
    // Later, the session here expires: the unconfirmed claim has lapsed, so nothing goes.
    const later = Date.now() + HEARD_SIGN_OUT_MS + 1;
    vi.spyOn(Date, "now").mockReturnValue(later);
    fake.setSession({ status: "signed-out" });
    await signOutsSettled();
    expect([...held]).toEqual([mine, minesElsewhere, theirs]);
    expect(listAccounts).not.toHaveBeenCalled();
  });
});
