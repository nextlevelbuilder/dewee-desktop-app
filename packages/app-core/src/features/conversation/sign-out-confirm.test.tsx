// @vitest-environment jsdom
import { createCapabilities, createFixtureTransport, createPreferences, type Locale, memoryStorage } from "@dewee/core";
import { act, cleanup, fireEvent, render, renderHook, screen, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RuntimeProvider } from "../../runtime";
import type { SignedInAccount } from "../start/sign-in-flow";
import { createFakeAdapter, TEST_ACCOUNT } from "../start/test-runtime.test-utils";
import { writeDraft } from "./drafts";
import { SignOutConfirm, useSignOutConfirm } from "./sign-out-confirm";
import { discardUnsettled, recordUnsettled } from "./unsettled";
import { announceSignOut, verifiedKey } from "./verified-key";

const OTHER_ACCOUNT: SignedInAccount = { ...TEST_ACCOUNT, id: "acc-other", user: { id: "u-other", name: "Minh" } };

function Providers({ locale = "en", children }: { locale?: Locale; children: ReactNode }) {
  return (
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

const draft = (account: SignedInAccount) => writeDraft(verifiedKey(account, "room:s-1"), "|room:s-1", "nháp");
const message = (account: SignedInAccount) =>
  recordUnsettled(
    verifiedKey(account, "c"),
    [{ id: `m-${account.id}`, author: { kind: "me", name: "Lan" }, text: "x", delivery: "unknown" }],
    true,
  );

afterEach(async () => {
  cleanup();
  discardUnsettled();
  await announceSignOut(TEST_ACCOUNT);
  await announceSignOut(OTHER_ACCOUNT);
});

describe("the shared sign-out confirmation", () => {
  it("names the account and counts only what signing it out discards, with words that agree", () => {
    draft(TEST_ACCOUNT);
    message(OTHER_ACCOUNT);
    render(
      <Providers>
        <SignOutConfirm account={TEST_ACCOUNT} open onCancel={() => {}} onConfirm={() => {}} />
      </Providers>,
    );
    const dialog = screen.getByRole("dialog");
    expect(within(dialog).getByRole("heading", { name: "Sign out of Lan · Test Workspace?" })).toBeTruthy();
    expect(within(dialog).getByText("This device has 1 draft. Signing out discards it, and it can't be recovered.")).toBeTruthy();
  });

  it("says nothing about unsent text when there is none, and speaks Vietnamese", () => {
    render(
      <Providers locale="vi">
        <SignOutConfirm account={TEST_ACCOUNT} open onCancel={() => {}} onConfirm={() => {}}>
          Chi tiết
        </SignOutConfirm>
      </Providers>,
    );
    const dialog = screen.getByRole("dialog");
    expect(within(dialog).getByRole("heading", { name: "Đăng xuất khỏi Lan · Test Workspace?" })).toBeTruthy();
    expect(dialog.textContent).not.toContain("Thiết bị này còn");
    act(() => message(TEST_ACCOUNT));
    expect(within(screen.getByRole("dialog")).getByText(/Thiết bị này còn 1 tin nhắn chưa gửi xong\./)).toBeTruthy();
  });
});

describe("one-click sign-out paths", () => {
  function setup(skip = false) {
    const fake = createFakeAdapter({}, { status: "signed-in", account: TEST_ACCOUNT });
    const signOutNow = vi.fn();
    const hook = renderHook(() => useSignOutConfirm(fake.adapter, signOutNow, () => skip), {
      wrapper: ({ children }) => <Providers>{children}</Providers>,
    });
    const show = () => render(<Providers>{hook.result.current.dialog}</Providers>);
    return { fake, signOutNow, hook, show };
  }

  it("sign out at once when nothing unsent would be lost", () => {
    message(OTHER_ACCOUNT);
    const { signOutNow, hook } = setup();
    act(() => hook.result.current.request());
    expect(signOutNow).toHaveBeenCalledTimes(1);
    expect(hook.result.current.dialog).toBeNull();
  });

  it("ask first when something would be lost, and sign out only on confirm", () => {
    draft(TEST_ACCOUNT);
    const { signOutNow, hook, show } = setup();
    act(() => hook.result.current.request());
    expect(signOutNow).not.toHaveBeenCalled();
    show();
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Sign out" }));
    expect(signOutNow).toHaveBeenCalledTimes(1);
  });

  it("never sign out another account that became active while asking", () => {
    draft(TEST_ACCOUNT);
    const { fake, signOutNow, hook, show } = setup();
    act(() => hook.result.current.request());
    show();
    act(() => fake.setSession({ status: "signed-in", account: OTHER_ACCOUNT }));
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Sign out" }));
    expect(signOutNow).not.toHaveBeenCalled();
  });

  it("do nothing while a sign-out already runs", () => {
    draft(TEST_ACCOUNT);
    const { signOutNow, hook } = setup(true);
    act(() => hook.result.current.request());
    expect(signOutNow).not.toHaveBeenCalled();
    expect(hook.result.current.dialog).toBeNull();
  });
});
