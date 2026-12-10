// @vitest-environment jsdom
import { createCapabilities, createFixtureTransport, createPreferences, type Locale, memoryStorage } from "@dewee/core";
import { act, renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RuntimeProvider } from "../../runtime";
import type { SignedInAccount } from "../start/sign-in-flow";
import { TEST_ACCOUNT } from "../start/test-runtime.test-utils";
import { reportAttached } from "./attached-files";
import { writeDraft } from "./drafts";
import { unsentCounts, useDescribeUnsent, useUnsentCounts } from "./unsent";
import { discardUnsettled, recordUnsettled } from "./unsettled";
import { announceSignOut, verifiedKey } from "./verified-key";

const OTHER_ACCOUNT: SignedInAccount = { ...TEST_ACCOUNT, id: "acc-other", user: { id: "u-other", name: "Minh" } };
const message = (id: string) => ({ id, author: { kind: "me" as const, name: "Lan" }, text: "chưa gửi", delivery: "unknown" as const });

const messageFor = (account: SignedInAccount, id: string) => recordUnsettled(verifiedKey(account, `c-${id}`), [message(id)], true);
const draftFor = (account: SignedInAccount, room: string) => writeDraft(verifiedKey(account, room), `|${room}`, "nháp");

/** True when the page would ask before it unloads. */
function unloadAsks(): boolean {
  const e = new Event("beforeunload", { cancelable: true });
  window.dispatchEvent(e);
  return e.defaultPrevented;
}

function wrapper(locale: Locale) {
  return ({ children }: { children: ReactNode }) => (
    <RuntimeProvider
      runtime={{
        platform: "web",
        demo: false,
        transport: createFixtureTransport({}),
        capabilities: createCapabilities({}),
        preferences: createPreferences(memoryStorage(), locale),
        openExternal: () => {},
      }}
    >
      {children}
    </RuntimeProvider>
  );
}

afterEach(async () => {
  discardUnsettled();
  await announceSignOut(TEST_ACCOUNT);
  await announceSignOut(OTHER_ACCOUNT);
  vi.restoreAllMocks();
});

describe("the shared unsent count", () => {
  it("counts everything a reload or a closed window loses, and only an account's own for its sign-out", () => {
    messageFor(TEST_ACCOUNT, "m1");
    messageFor(OTHER_ACCOUNT, "m2");
    draftFor(TEST_ACCOUNT, "room:s-1");
    draftFor(TEST_ACCOUNT, "dm:u-9");
    draftFor(OTHER_ACCOUNT, "room:s-1");
    // Drafts live in memory only, so every one of them is lost on reload and counts.
    expect(unsentCounts()).toEqual({ messages: 2, drafts: 3, files: 0 });
    expect(unsentCounts(TEST_ACCOUNT)).toEqual({ messages: 1, drafts: 2, files: 0 });
    expect(unsentCounts(OTHER_ACCOUNT)).toEqual({ messages: 1, drafts: 1, files: 0 });
  });

  it("never persists a draft, so no draft is left out as surviving a reload", () => {
    const setItem = vi.spyOn(Storage.prototype, "setItem");
    draftFor(TEST_ACCOUNT, "room:s-1");
    writeDraft(null, "scope|room:s-2", "chưa xác minh");
    expect(setItem).not.toHaveBeenCalled();
    expect(unsentCounts().drafts).toBe(2);
    writeDraft(null, "scope|room:s-2", "");
  });

  it("is live for the warnings that show it", () => {
    const { result } = renderHook(() => useUnsentCounts(TEST_ACCOUNT), { wrapper: wrapper("en") });
    expect(result.current).toEqual({ messages: 0, drafts: 0, files: 0 });
    act(() => draftFor(TEST_ACCOUNT, "room:s-1"));
    act(() => messageFor(TEST_ACCOUNT, "m1"));
    expect(result.current).toEqual({ messages: 1, drafts: 1, files: 0 });
  });
});

describe("the reload and page-close warning", () => {
  it("asks while a draft alone would be lost, and stops once it is gone", () => {
    expect(unloadAsks()).toBe(false);
    draftFor(TEST_ACCOUNT, "room:s-1");
    expect(unloadAsks()).toBe(true);
    writeDraft(verifiedKey(TEST_ACCOUNT, "room:s-1"), "|room:s-1", "");
    expect(unloadAsks()).toBe(false);
  });

  it("asks while an unsent message alone would be lost", () => {
    messageFor(TEST_ACCOUNT, "m1");
    expect(unloadAsks()).toBe(true);
    discardUnsettled();
    expect(unloadAsks()).toBe(false);
  });
});

describe("the words every warning uses", () => {
  it("names unsent messages and drafts with their counts, in English", () => {
    const { result } = renderHook(() => useDescribeUnsent(), { wrapper: wrapper("en") });
    expect(result.current({ messages: 1, drafts: 0, files: 0 })).toEqual({ what: "1 unsent message", one: true });
    expect(result.current({ messages: 0, drafts: 1, files: 0 })).toEqual({ what: "1 draft", one: true });
    expect(result.current({ messages: 0, drafts: 3, files: 0 })).toEqual({ what: "3 drafts", one: false });
    expect(result.current({ messages: 2, drafts: 1, files: 0 })).toEqual({ what: "2 unsent messages and 1 draft", one: false });
    expect(result.current({ messages: 1, drafts: 1, files: 0 })).toEqual({ what: "1 unsent message and 1 draft", one: false });
    expect(result.current({ messages: 0, drafts: 0, files: 1 })).toEqual({ what: "1 attached file", one: true });
    expect(result.current({ messages: 2, drafts: 1, files: 3 }).what).toBe("2 unsent messages, 1 draft, and 3 attached files");
  });

  it("counts files attached in a composer, by account", () => {
    reportAttached("slot-a", null, 2);
    expect(unsentCounts().files).toBe(2);
    expect(unsentCounts(TEST_ACCOUNT).files).toBe(2);
    reportAttached("slot-a", null, 0);
    expect(unsentCounts().files).toBe(0);
  });

  it("and in Vietnamese", () => {
    const { result } = renderHook(() => useDescribeUnsent(), { wrapper: wrapper("vi") });
    expect(result.current({ messages: 2, drafts: 1, files: 0 }).what).toBe("2 tin nhắn chưa gửi xong và 1 bản nháp");
    expect(result.current({ messages: 1, drafts: 0, files: 0 }).what).toBe("1 tin nhắn chưa gửi xong");
    expect(result.current({ messages: 0, drafts: 1, files: 0 }).what).toBe("1 bản nháp");
    expect(result.current({ messages: 1, drafts: 0, files: 2 }).what).toBe("1 tin nhắn chưa gửi xong và 2 tệp đính kèm");
  });
});
