// @vitest-environment jsdom
import { cleanup, fireEvent, screen } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { parseTrustList, type ServerTrustHost, type TrustList } from "../../features/start/server-trust";
import { createTestRuntime, renderScreen, stubMatchMedia } from "../../features/start/test-runtime.test-utils";
import SettingsScreen from "./index";

beforeAll(stubMatchMedia);
afterEach(cleanup);

const PINNED = {
  origin: "https://chat.corp.example",
  host: "chat.corp.example",
  source: "person" as const,
  applied: true,
  subject: "CN=Corp CA",
  pinnedAt: 1,
};

function renderWith(list: () => Promise<TrustList>, locale: "en" | "vi" = "en") {
  const host: ServerTrustHost = { list, review: vi.fn(async () => "closed" as const), remove: vi.fn(async () => "removed" as const) };
  const { runtime } = createTestRuntime({ demo: false, locale });
  runtime.serverTrust = host;
  renderScreen(runtime, <SettingsScreen version="1.2.3" />, "/settings");
  return host;
}

describe("server certificates in Settings", () => {
  it("lists a pinned server and asks the host to remove it", async () => {
    const host = renderWith(async () => ({ available: true, servers: [PINNED] }));
    expect(await screen.findByText("Requires CN=Corp CA")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Remove the certificate requirement for chat.corp.example" }));
    expect(host.remove).toHaveBeenCalledWith(PINNED.origin);
  });

  it("offers no removal for the organization's pin, and says when it is not applied", async () => {
    renderWith(async () => ({ available: false, servers: [{ ...PINNED, source: "organization", applied: false, subject: null }] }), "vi");
    expect(await screen.findByText("Do tổ chức của bạn đặt")).toBeTruthy();
    expect(screen.getByText("Hiện chưa được áp dụng")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Gỡ yêu cầu/ })).toBeNull();
  });

  it("says a list it could not read failed, and never that nothing is pinned", async () => {
    renderWith(async () => Promise.reject(new Error("no")));
    expect(await screen.findByText("Couldn't read the pinned servers on this computer.")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
  });

  it("has an empty state where pinning is allowed", async () => {
    renderWith(async () => ({ available: true, servers: [] }));
    expect(await screen.findByText(/No server is limited/)).toBeTruthy();
  });

  it("reads no host answer that is not a list as a list", () => {
    expect(parseTrustList({ available: true, servers: [PINNED] })?.servers).toHaveLength(1);
    for (const bad of [null, {}, { available: true }, { available: true, servers: [{ ...PINNED, source: "server" }] }]) {
      expect(parseTrustList(bad)).toBeNull();
    }
  });
});
