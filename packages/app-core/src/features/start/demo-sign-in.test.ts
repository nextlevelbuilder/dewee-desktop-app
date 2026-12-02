import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEMO_ACCOUNT_IDS } from "./demo";
import { startDemo } from "./demo-registry";
import type { SignInAdapter } from "./sign-in-adapter";

const signal = () => new AbortController().signal;
const ids = async (adapter: SignInAdapter) => (await adapter.listAccounts()).map((a) => a.id);

/** Runs a simulated step to completion; the demo adapter waits on timers. */
async function settle<T>(step: Promise<T>): Promise<T> {
  await vi.runAllTimersAsync();
  return step;
}

describe("the demo sign-in adapter keeps the stored-accounts contract", () => {
  let adapter: SignInAdapter;
  beforeEach(async () => {
    vi.useFakeTimers();
    adapter = (await startDemo()).signIn;
  });
  afterEach(async () => {
    // Back on the sample account, as other tests expect.
    await settle(adapter.switchTo(DEMO_ACCOUNT_IDS.cloud, signal()));
    vi.useRealTimers();
  });

  it("lists an account signed in on another server, and keeps it listed after switching away", async () => {
    const server = await settle(adapter.discover("https://dewee.acme.example", "self-hosted", signal()));
    const account = await settle(adapter.begin(server, { signal: signal(), onWaiting: () => {} }));
    expect(account.id).toBe("acc-dewee.acme.example");
    expect(await ids(adapter)).toContain(account.id);

    // Switching is not signing out: a sign-out heard from another tab must not be confirmed by it.
    await settle(adapter.switchTo(DEMO_ACCOUNT_IDS.selfHosted, signal()));
    expect(await ids(adapter)).toContain(account.id);
    await settle(adapter.switchTo(account.id, signal()));
    expect(adapter.getSession()).toEqual({ status: "signed-in", account });
  });

  it("no longer lists an account once it signs out, and lists a sample account again when it comes back", async () => {
    await settle(adapter.signOut(DEMO_ACCOUNT_IDS.cloud, signal()));
    expect(adapter.getSession()).toEqual({ status: "signed-out" });
    expect(await ids(adapter)).not.toContain(DEMO_ACCOUNT_IDS.cloud);
    expect(await ids(adapter)).toContain(DEMO_ACCOUNT_IDS.selfHosted);

    await settle(adapter.switchTo(DEMO_ACCOUNT_IDS.cloud, signal()));
    expect(await ids(adapter)).toContain(DEMO_ACCOUNT_IDS.cloud);
  });

  it("signing out an account that is not active removes only that account and keeps the session", async () => {
    await settle(adapter.signOut(DEMO_ACCOUNT_IDS.selfHosted, signal()));
    expect(await ids(adapter)).not.toContain(DEMO_ACCOUNT_IDS.selfHosted);
    expect(await ids(adapter)).toContain(DEMO_ACCOUNT_IDS.cloud);
    const session = adapter.getSession();
    expect(session.status === "signed-in" && session.account.id).toBe(DEMO_ACCOUNT_IDS.cloud);
    await settle(adapter.switchTo(DEMO_ACCOUNT_IDS.selfHosted, signal()));
  });
});
