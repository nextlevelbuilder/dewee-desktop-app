// @vitest-environment jsdom
import { act, cleanup, fireEvent, screen } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { ServerTrustHost } from "../features/start/server-trust";
import { createTestRuntime, renderScreen, stubMatchMedia } from "../features/start/test-runtime.test-utils";
import { SystemBanners } from "./system-states";

beforeAll(stubMatchMedia);
afterEach(cleanup);

const ORIGIN = "https://chat.corp.example";

function trustHost(initial: string | null) {
  let origin = initial;
  const listeners = new Set<() => void>();
  const host: ServerTrustHost = {
    list: async () => ({ available: true, off: [], servers: [] }),
    review: vi.fn(async () => "closed" as const),
    remove: vi.fn(async () => "removed" as const),
    refusal: {
      get: () => origin,
      subscribe: (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      forget: () => {},
    },
  };
  const set = (next: string | null) =>
    act(() => {
      origin = next;
      for (const listener of listeners) listener();
    });
  return { host, set };
}

function show(locale: "en" | "vi", initial: string | null) {
  const trust = trustHost(initial);
  const { runtime } = createTestRuntime({ demo: false, locale });
  runtime.serverTrust = trust.host;
  renderScreen(runtime, <SystemBanners />);
  return trust;
}

describe("the certificate warning", () => {
  it.each([
    ["en", "Certificate doesn't match", "Review certificate"],
    ["vi", "Chứng chỉ không khớp", "Xem chứng chỉ"],
  ] as const)("says which server was refused and asks the host for its window (%s)", async (locale, title, review) => {
    const { host, set } = show(locale, null);
    expect(screen.queryByText(title)).toBeNull();
    set(ORIGIN);
    expect(screen.getByText(title)).toBeTruthy();
    expect(screen.getAllByText(/chat\.corp\.example/).length).toBeGreaterThan(0);
    // Nothing is reviewed until the person asks.
    expect(host.review).not.toHaveBeenCalled();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: review }));
    });
    expect(host.review).toHaveBeenCalledWith(ORIGIN);
    // Closing the window trusts nothing, so the warning stays.
    expect(screen.getByText(title)).toBeTruthy();
    set(null);
    expect(screen.queryByText(title)).toBeNull();
  });
});
