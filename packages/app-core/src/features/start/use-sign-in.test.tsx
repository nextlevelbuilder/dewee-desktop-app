// @vitest-environment jsdom
import { act, cleanup, fireEvent, screen } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import LoginScreen from "../../screens/login";
import { useSession } from "../../shell/session";
import type { ServerInfo } from "./sign-in-flow";
import { createTestRuntime, renderScreen, stubMatchMedia } from "./test-runtime";
import { type SignInAdapter, SignInAdapterProvider } from "./use-sign-in";

beforeAll(stubMatchMedia);
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  useSession.getState().setSession(null, null);
});

function fakeAdapter() {
  const signals: AbortSignal[] = [];
  const adapter: SignInAdapter = {
    discover: async (origin, kind): Promise<ServerInfo> => ({
      origin,
      host: new URL(origin).host,
      kind,
      version: "4.2",
      compatible: true,
      signInMethod: "Dewee account",
      privateCa: false,
    }),
    begin: (_server, { signal, onWaiting }) => {
      signals.push(signal);
      onWaiting(Date.now() + 2000);
      return new Promise((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true });
      });
    },
    reopen: vi.fn(),
    listAccounts: async () => [],
    switchTo: async () => {
      throw new Error("not used");
    },
  };
  return { adapter, signals };
}

describe("sign-in adapter seam", () => {
  it("uses a host-provided adapter outside the demo runtime, with reopen and expiry", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const { adapter, signals } = fakeAdapter();
    const { runtime } = createTestRuntime({ demo: false });
    renderScreen(
      runtime,
      <SignInAdapterProvider adapter={adapter}>
        <LoginScreen />
      </SignInAdapterProvider>,
      "/login",
    );
    expect(screen.queryByText("Sign-in for this app is not available on this server yet")).toBeNull();
    fireEvent.click(screen.getByText("Continue with Dewee"));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(50);
    });
    expect(screen.getByText("Waiting for browser")).toBeTruthy();
    const reopen = screen.getByText("Open browser again").closest("button") as HTMLButtonElement;
    expect(reopen.disabled).toBe(false);
    fireEvent.click(reopen);
    expect(adapter.reopen).toHaveBeenCalledTimes(1);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2500);
    });
    expect(screen.getByText("The sign-in link expired. Nothing was saved.")).toBeTruthy();
    expect(signals.at(-1)?.aborted).toBe(true);
    expect(useSession.getState().user).toBeNull();
  });
});
