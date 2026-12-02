// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AccountChangedBanner, describeAccountChange } from "./account-changed-notice";
import type { AccountChange } from "./bff-sign-in-adapter";

afterEach(cleanup);

const FROM: AccountChange["from"] = {
  id: "u_1",
  user: { id: "u_1", name: "An" },
  workspace: { id: "ws_1", name: "Acme" },
  server: "cloud",
  where: "issuer.example",
};

function source() {
  let change: AccountChange | null = null;
  const listeners = new Set<() => void>();
  return {
    accountChange: () => change,
    onAccountChange: (l: () => void) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    continueAsSignedInAccount: vi.fn(),
    raise(next: AccountChange) {
      change = next;
      for (const l of listeners) l();
    },
  };
}

describe("account changed in another tab", () => {
  it("names the account now signed in, in English and Vietnamese, with no raw codes", () => {
    const en = describeAccountChange({ from: FROM, to: "Bình" }, "en");
    expect(en.title).toBe("You're now signed in as Bình in another tab");
    expect(en.action).toBe("Continue as Bình");
    const vi = describeAccountChange({ from: FROM, to: "Bình" }, "vi");
    expect(vi.title).toBe("Bạn đang đăng nhập bằng Bình ở một thẻ khác");
    expect(vi.action).toBe("Tiếp tục với Bình");
    for (const locale of ["en", "vi"] as const) {
      const unnamed = describeAccountChange({ from: FROM, to: null }, locale);
      const text = `${unnamed.title} ${unnamed.body} ${unnamed.action}`;
      expect(text).not.toMatch(/\{|_|[A-Z]{4,}|u_1/);
      expect(unnamed.body.length).toBeGreaterThan(20);
    }
  });

  it("shows a calm notice with one action, continuing as the other account", () => {
    const s = source();
    render(<AccountChangedBanner adapter={s} locale="en" />);
    expect(screen.queryByRole("status")).toBeNull();
    act(() => s.raise({ from: FROM, to: "Bình" }));
    const notice = screen.getByRole("status");
    expect(notice.textContent).toContain("You're now signed in as Bình in another tab");
    const buttons = screen.getAllByRole("button");
    expect(buttons).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: "Continue as Bình" }));
    expect(s.continueAsSignedInAccount).toHaveBeenCalledOnce();
  });
});
