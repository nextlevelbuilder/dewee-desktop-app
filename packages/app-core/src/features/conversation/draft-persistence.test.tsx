// @vitest-environment jsdom
import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { useSession } from "../../shell/session";
import { SessionScoped } from "../start/session-observer";
import type { SignedInAccount } from "../start/sign-in-flow";
import { createFakeAdapter, createTestRuntime, renderScreen, stubMatchMedia, TEST_ACCOUNT } from "../start/test-runtime.test-utils";
import { Composer } from "./composer";
import {
  configureDraftStore,
  DRAFT_MAX_AGE_MS,
  type DraftAccount,
  type DraftStore,
  flushDrafts,
  restoreDrafts,
  type StoredDraft,
} from "./draft-persistence";
import { draftCount, holdDraft, peekDraft, writeDraft } from "./drafts";
import { DraftsRestored } from "./drafts-restored";
import { draftHoldsSecret } from "./secret-text";
import { announceSignOut, verifiedKey } from "./verified-key";

/** A device's disk: it outlives the app, as a restart is a new store over it. */
function device() {
  const disk = new Map<string, Map<string, string>>();
  const of = (a: DraftAccount) => {
    const tag = JSON.stringify([a.server, a.where, a.id]);
    const rows = disk.get(tag) ?? new Map<string, string>();
    disk.set(tag, rows);
    return rows;
  };
  const store = (): DraftStore => ({
    load: async (a) => [...of(a)].map(([key, value]) => ({ key, value })),
    apply: async (a, put: StoredDraft[], remove) => {
      for (const d of put) of(a).set(d.key, d.value);
      for (const key of remove) of(a).delete(key);
    },
    purge: async (a) => void of(a).clear(),
  });
  const saved = (a: DraftAccount = TEST_ACCOUNT) => [...of(a).values()].map((v) => (JSON.parse(v) as { text: string }).text);
  return { store, saved, rows: of };
}

const key = (part = "room:s-1", account: SignedInAccount = TEST_ACCOUNT) => verifiedKey(account, part);
const type = (value: string) => fireEvent.change(screen.getByRole("textbox", { name: "Message" }), { target: { value } });

/** A composer as a route renders it: behind the wait for the device's saved drafts. */
function setup() {
  const fake = createFakeAdapter({}, { status: "signed-in", account: TEST_ACCOUNT });
  useSession.getState().setSession(TEST_ACCOUNT.user, TEST_ACCOUNT.workspace);
  const { runtime } = createTestRuntime({ demo: false });
  renderScreen(
    runtime,
    <SessionScoped>
      <DraftsRestored fallback={<p>loading</p>}>
        <Composer draftKey="room:s-1" placeholder="Message" onSend={() => {}} />
      </DraftsRestored>
    </SessionScoped>,
    "/chat/s-1",
    { adapter: fake.adapter },
  );
}

/** Quits and opens the app again: memory goes, the device stays. */
async function restart(disk: ReturnType<typeof device>) {
  cleanup();
  await flushDrafts();
  const kept = [...disk.rows(TEST_ACCOUNT)];
  // Signing out drops what is in memory; the disk is put back as it was.
  await announceSignOut(TEST_ACCOUNT);
  for (const [k, v] of kept) disk.rows(TEST_ACCOUNT).set(k, v);
  configureDraftStore(disk.store());
}

let disk = device();
beforeAll(stubMatchMedia);
beforeEach(() => {
  disk = device();
  configureDraftStore(disk.store());
});
afterEach(async () => {
  cleanup();
  await announceSignOut(TEST_ACCOUNT);
  configureDraftStore(null);
  useSession.getState().setSession(null, null);
  vi.useRealTimers();
});

describe("drafts kept on the device", () => {
  it("come back after a restart and no longer count as work a reload would lose", async () => {
    setup();
    type(await screen.findByRole("textbox").then(() => "kế hoạch tuần sau"));
    expect(draftCount()).toBe(1);
    await waitFor(() => expect(disk.saved()).toEqual(["kế hoạch tuần sau"]));
    await waitFor(() => expect(draftCount()).toBe(0));
    expect(draftCount(TEST_ACCOUNT)).toBe(1);

    await restart(disk);
    expect(peekDraft(key(), "none")).toBe("");
    setup();
    await waitFor(() => expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toBe("kế hoạch tuần sau"));
  });

  it("leave the device when sent, cleared, or their account signs out", async () => {
    await restoreDrafts(TEST_ACCOUNT);
    writeDraft(key(), "s", "one");
    writeDraft(key("room:s-2"), "s2", "two");
    await flushDrafts();
    writeDraft(key(), "s", "");
    await flushDrafts();
    expect(disk.saved()).toEqual(["two"]);
    await act(() => announceSignOut(TEST_ACCOUNT));
    expect(disk.saved()).toEqual([]);
  });

  it("are purged at sign-out even when this run never loaded them", async () => {
    disk.rows(TEST_ACCOUNT).set(key(), JSON.stringify({ text: "old", note: "", at: Date.now() }));
    await announceSignOut(TEST_ACCOUNT);
    expect(disk.saved()).toEqual([]);
  });

  it("never hold a secret, and drop an earlier save once one is typed", async () => {
    await restoreDrafts(TEST_ACCOUNT);
    writeDraft(key(), "s", "the key is ");
    await flushDrafts();
    writeDraft(key(), "s", "the key is ghp_abcdefghijklmnop1234");
    await flushDrafts();
    expect(disk.saved()).toEqual([]);
    // Still in memory, and still counted as work a reload would lose.
    expect(peekDraft(key(), "s")).toContain("ghp_");
    expect(draftCount()).toBe(1);
  });

  it("read a room's words out of its envelope", async () => {
    await restoreDrafts(TEST_ACCOUNT);
    const room = (text: string) => JSON.stringify({ text, restricted: true, recipients: ["9f1c2b7a-1d2e-4f3a-8b9c-0d1e2f3a4b5c"] });
    writeDraft(key("native/r1/"), "a", room("see you at three"));
    writeDraft(key("native/r2/"), "b", room("mật khẩu: hunter2hunter2"));
    await flushDrafts();
    expect(disk.saved()).toEqual([room("see you at three")]);
  });

  it("are not saved while held, as a first message that may have been sent is", async () => {
    await restoreDrafts(TEST_ACCOUNT);
    writeDraft(key("new"), "n", "hello");
    await flushDrafts();
    holdDraft(key("new"), true);
    await flushDrafts();
    expect(disk.saved()).toEqual([]);
    holdDraft(key("new"), false);
  });

  it("expire, and never overwrite what was typed while they loaded", async () => {
    const old = JSON.stringify({ text: "stale", note: "", at: Date.now() - DRAFT_MAX_AGE_MS - 1 });
    disk.rows(TEST_ACCOUNT).set(key("room:old"), old);
    disk.rows(TEST_ACCOUNT).set(key(), JSON.stringify({ text: "saved", note: "", at: Date.now() }));
    const loading = restoreDrafts(TEST_ACCOUNT);
    writeDraft(key(), "s", "newer");
    await loading;
    await flushDrafts();
    expect(peekDraft(key(), "s")).toBe("newer");
    expect(peekDraft(key("room:old"), "o")).toBe("");
    expect(disk.saved()).toEqual(["newer"]);
  });

  it("come back after a slow read, though an empty composer opened meanwhile", async () => {
    disk.rows(TEST_ACCOUNT).set(key(), JSON.stringify({ text: "saved", note: "", at: Date.now() }));
    const loading = restoreDrafts(TEST_ACCOUNT);
    writeDraft(key(), "s", "");
    await loading;
    expect(peekDraft(key(), "s")).toBe("saved");
  });

  it("do not come back once replaced and cleared while they loaded", async () => {
    disk.rows(TEST_ACCOUNT).set(key(), JSON.stringify({ text: "saved", note: "", at: Date.now() }));
    const loading = restoreDrafts(TEST_ACCOUNT);
    writeDraft(key(), "s", "newer");
    writeDraft(key(), "s", "");
    await loading;
    await flushDrafts();
    expect(disk.saved()).toEqual([]);
  });

  it("do not keep the app closed when the store fails", async () => {
    configureDraftStore({ ...disk.store(), load: () => Promise.reject(new Error("locked")) });
    vi.spyOn(console, "warn").mockImplementation(() => {});
    setup();
    await screen.findByRole("textbox");
    type("still writable");
    await flushDrafts();
    expect(disk.saved()).toEqual([]);
    expect(draftCount()).toBe(1);
  });
});

describe("what never goes to disk", () => {
  it.each([
    "sk-proj-abcdefghijklmnop1234",
    "dfa_Q1w2E3r4T5y6",
    "-----BEGIN OPENSSH PRIVATE KEY-----",
    "Authorization: Bearer abc.def.ghi.jkl.mno",
    "password: correct-horse",
    "Mật khẩu là Abc12345",
    "postgres://app:s3cretpass@db.internal/prod",
    "https://example.com/cb?access_token=abc123",
    "AKIAIOSFODNN7EXAMPLE",
  ])("%s", (text) => expect(draftHoldsSecret(text)).toBe(true));

  it.each(["Let's meet at 3pm about the roadmap", "đổi mật khẩu giúp mình nhé", "https://example.com/docs?page=2", "skincare"])(
    "but %s does",
    (text) => expect(draftHoldsSecret(text)).toBe(false),
  );
});
