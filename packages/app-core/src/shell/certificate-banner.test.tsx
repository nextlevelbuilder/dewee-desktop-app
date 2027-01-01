// @vitest-environment jsdom
import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { CertificateWarning, ServerTrustHost } from "../features/start/server-trust";
import { createTestRuntime, renderScreen, stubMatchMedia } from "../features/start/test-runtime.test-utils";
import { useCertificateCopy } from "../features/start/use-certificate-warning";
import { useConnectionStatus } from "./connection-status";
import { SystemBanners } from "./system-states";

beforeAll(stubMatchMedia);
afterEach(cleanup);

const ORIGIN = "https://chat.corp.example";

const CHANGED: CertificateWarning = { origin: ORIGIN, problem: "changed" };

function trustHost(initial: CertificateWarning | null) {
  let warning = initial;
  const listeners = new Set<() => void>();
  const host: ServerTrustHost = {
    list: async () => ({ available: true, off: [], servers: [] }),
    review: vi.fn(async () => "closed" as const),
    remove: vi.fn(async () => "removed" as const),
    refusal: {
      get: () => warning,
      subscribe: (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      forget: () => {},
      recheck: () => {},
    },
  };
  const set = (next: CertificateWarning | null) =>
    act(() => {
      warning = next;
      for (const listener of listeners) listener();
    });
  return { host, set };
}

function show(locale: "en" | "vi", initial: CertificateWarning | null, element = <SystemBanners />) {
  const trust = trustHost(initial);
  const { runtime } = createTestRuntime({ demo: false, locale });
  runtime.serverTrust = trust.host;
  renderScreen(runtime, element);
  return trust;
}

function Status() {
  const { label, tone } = useConnectionStatus();
  return <output>{`${label} ${tone}`}</output>;
}

function Notice() {
  return <output>{useCertificateCopy().body("Check your connection.")}</output>;
}

describe("the certificate warning", () => {
  it.each([
    ["en", "Certificate doesn't match", "Review certificate"],
    ["vi", "Chứng chỉ không khớp", "Xem chứng chỉ"],
  ] as const)("says which server was refused and asks the host for its window (%s)", async (locale, title, review) => {
    const { host, set } = show(locale, null);
    expect(screen.queryByText(title)).toBeNull();
    set(CHANGED);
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

  it("keeps the Review button focusable while the window is open, and says when trust is the problem", async () => {
    const { host } = show("en", { origin: ORIGIN, problem: "untrusted" });
    vi.mocked(host.review).mockReturnValue(new Promise(() => {}));
    expect(screen.getByText("Certificate not trusted")).toBeTruthy();
    const button = screen.getByRole("button", { name: "Review certificate" });
    button.focus();
    await act(async () => {
      fireEvent.click(button);
    });
    await act(async () => {
      fireEvent.click(button);
    });
    expect(button.getAttribute("aria-disabled")).toBe("true");
    expect(document.activeElement).toBe(button);
    expect(host.review).toHaveBeenCalledTimes(1);
  });

  it("moves focus to the page heading when it goes away with the focus inside", async () => {
    const { set } = show(
      "en",
      CHANGED,
      <>
        <SystemBanners />
        <div className="shell-route">
          <h1>Home</h1>
        </div>
      </>,
    );
    screen.getByRole("button", { name: "Review certificate" }).focus();
    set(null);
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("heading", { name: "Home" })));
  });

  it("replaces a notice's own words only while it stands", () => {
    const { set } = show("en", CHANGED, <Notice />);
    expect(screen.getByText(/stays off while the server's certificate is refused/)).toBeTruthy();
    expect(screen.queryByText("Check your connection.")).toBeNull();
    set(null);
    expect(screen.getByText("Check your connection.")).toBeTruthy();
  });

  it("does not hide that the device is offline", () => {
    const trust = trustHost(CHANGED);
    const { runtime } = createTestRuntime({ demo: false, locale: "en" });
    runtime.transport = { ...runtime.transport, kind: "desktop", state: () => "offline", onState: () => () => {} };
    runtime.serverTrust = trust.host;
    renderScreen(runtime, <Status />);
    expect(screen.getByText("Offline bad")).toBeTruthy();
  });

  it("is what the connection status says too, never Connected", () => {
    const trust = trustHost(CHANGED);
    const { runtime } = createTestRuntime({ demo: false, locale: "en" });
    runtime.transport = { ...runtime.transport, kind: "desktop", state: () => "connected", onState: () => () => {} };
    runtime.serverTrust = trust.host;
    renderScreen(runtime, <Status />);
    expect(screen.getByText("Certificate problem bad")).toBeTruthy();
    trust.set(null);
    expect(screen.getByText("Connected ok")).toBeTruthy();
  });
});
