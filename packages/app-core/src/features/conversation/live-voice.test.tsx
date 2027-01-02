// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { RuntimeProvider } from "../../runtime";
import type { CertificateRefusal, ServerTrustHost } from "../start/server-trust";
import { createTestRuntime } from "../start/test-runtime.test-utils";
import { LiveVoice } from "./live-voice";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
const target = { agentId: "green", sessionKey: "chat" };
let agent = { kind: "agent", trackPublications: new Map() };
let identity = "user-test";
const events = new Map<string, (...params: unknown[]) => void>();
const publish = vi.fn();
const disconnect = vi.fn(async () => {});
vi.mock("./verified-key", () => ({ useVerifiedKey: () => "verified", onSignOut: () => () => {} }));
vi.mock("livekit-client", () => ({
  setLogLevel: vi.fn(),
  LogLevel: { silent: 5 },
  Track: { Kind: { Audio: "audio" }, Source: { Microphone: "mic" } },
  ParticipantKind: { AGENT: "agent" },
  RoomEvent: new Proxy({}, { get: (_, k) => k }),
  Room: class {
    on(event: string, fn: (...params: unknown[]) => void) {
      events.set(event, fn);
      return this;
    }
    connect = vi.fn();
    disconnect = disconnect;
    remoteParticipants = new Map([["agent", agent]]);
    localParticipant = { identity, publishTrack: publish };
  },
}));
const track = { enabled: true, readyState: "live", stop: vi.fn(), addEventListener: vi.fn() };
const stream = { getTracks: () => [track], getAudioTracks: () => [track] };
const capture = vi.fn();
function grant() {
  const now = Math.floor(Date.now() / 1000);
  return { session_id: "test", expires_at: now + 300, join_expires_at: now + 60 };
}
const start = vi.fn();
const click = (name: string) => fireEvent.click(screen.getByRole("button", { name }));
async function show(enabled = true, refusal?: CertificateRefusal) {
  const { runtime } = createTestRuntime({ demo: false });
  if (refusal) runtime.serverTrust = { refusal } as ServerTrustHost;
  Object.defineProperty(runtime.transport, "kind", { value: "web" });
  const request = vi.fn(async (method: string) =>
    method === "live.status" ? { enabled } : method === "live.start" ? start() : { stopped: true },
  );
  Object.assign(runtime.transport, { request });
  const view = render(
    <RuntimeProvider runtime={runtime}>
      <LiveVoice target={target} />
    </RuntimeProvider>,
  );
  await act(async () => {
    click("Live voice");
  });
  return { ...view, request };
}
const consent = "Share microphone and start";
beforeEach(() => {
  vi.clearAllMocks();
  events.clear();
  agent = { kind: "agent", trackPublications: new Map() };
  identity = "user-test";
  track.enabled = true;
  capture.mockResolvedValue(stream);
  start.mockImplementation(grant);
  vi.stubGlobal("isSecureContext", true);
  vi.stubGlobal("RTCPeerConnection", class {});
  Object.defineProperty(navigator, "mediaDevices", { configurable: true, value: { getUserMedia: capture } });
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
});
afterEach(() => {
  cleanup();
  Reflect.deleteProperty(navigator, "mediaDevices");
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});
it("never asks for a live grant or mic when the host reports no support", async () => {
  const { request } = await show(false);
  expect(request).toHaveBeenCalledExactlyOnceWith("live.status", {});
  expect(screen.queryByText(consent)).toBeNull();
  expect(capture).not.toHaveBeenCalled();
});
it("gates capture on consent, mutes at source, scopes captions and stops on disconnect", async () => {
  const { request } = await show();
  expect(request).toHaveBeenCalledExactlyOnceWith("live.status", {});
  expect(capture).not.toHaveBeenCalled();
  click(consent);
  await screen.findByText("Microphone on");
  expect(request).toHaveBeenCalledWith("live.start", { agent_id: "green", session_key: "chat", processor: "gemini-live", consent: true });
  expect(publish).toHaveBeenCalledExactlyOnceWith(track, { source: "mic" });
  click("Mute");
  expect(track.enabled).toBe(false);
  click("Unmute");
  expect(track.enabled).toBe(true);
  act(() => events.get("TranscriptionReceived")?.([{ text: "secret" }], {}));
  expect(screen.queryByText("secret")).toBeNull();
  act(() => events.get("TranscriptionReceived")?.([{ text: "hello" }], agent));
  expect(screen.getByText(/hello/)).toBeTruthy();
  act(() => events.get("Reconnecting")?.());
  expect(track.stop).toHaveBeenCalledOnce();
  expect(disconnect).toHaveBeenCalledOnce();
  expect(request).toHaveBeenCalledWith("live.stop", { session_id: "test" });
  expect(screen.queryByText(/hello/)).toBeNull();
  expect(start).toHaveBeenCalledOnce();
});
it.each(["unknown guest", "wrong local identity"])("refuses %s before microphone access", async (reason) => {
  if (reason === "unknown guest") agent.kind = "human";
  else identity = "different";
  await show();
  click(consent);
  await screen.findByText(/Call interrupted/);
  expect(capture).not.toHaveBeenCalled();
  expect(disconnect).toHaveBeenCalledOnce();
});
it("still says the microphone is off, without blaming the connection, while a certificate is refused", async () => {
  agent.kind = "human";
  const warning = { origin: "https://chat.corp.example", problem: "changed" } as const;
  await show(true, { get: () => warning, subscribe: () => () => {}, forget: () => {}, recheck: () => {} });
  click(consent);
  await screen.findByText(/Call interrupted\. Your microphone is off\. This stays off while the server's certificate is refused/);
  expect(screen.queryByText(/Check your connection/)).toBeNull();
});
it("releases a late microphone after leaving the chat", async () => {
  const pending = deferred<typeof stream>();
  capture.mockReturnValue(pending.promise);
  const { unmount } = await show();
  click(consent);
  await waitFor(() => expect(capture).toHaveBeenCalledOnce());
  unmount();
  pending.resolve(stream);
  await waitFor(() => expect(track.stop).toHaveBeenCalledOnce());
  expect(publish).not.toHaveBeenCalled();
});
it("releases a grant received after leaving the page without joining", async () => {
  const pending = deferred<ReturnType<typeof grant>>();
  start.mockReturnValue(pending.promise);
  const { request } = await show();
  click(consent);
  await waitFor(() => expect(start).toHaveBeenCalledOnce());
  fireEvent(window, new Event("pagehide"));
  pending.resolve(grant());
  await waitFor(() => expect(request).toHaveBeenCalledWith("live.stop", { session_id: "test" }));
  expect(capture).not.toHaveBeenCalled();
});
it("handles denied permission and stops the grant", async () => {
  capture.mockRejectedValue(new Error("denied"));
  const { request } = await show();
  click(consent);
  await screen.findByText(/Check device permissions/);
  expect(request).toHaveBeenCalledWith("live.stop", { session_id: "test" });
  expect(publish).not.toHaveBeenCalled();
});
it("ends capture at expiry", async () => {
  await show();
  vi.useFakeTimers();
  await act(async () => {
    click(consent);
    await vi.dynamicImportSettled();
  });
  expect(track.stop).not.toHaveBeenCalled();
  act(() => vi.advanceTimersByTime(300000));
  expect(track.stop).toHaveBeenCalledOnce();
  expect(screen.getByText(/Time’s up/)).toBeTruthy();
});
it("ends capture immediately and reports an unconfirmed server stop", async () => {
  const { request } = await show();
  click(consent);
  await waitFor(() => expect(publish).toHaveBeenCalledOnce());
  request.mockRejectedValueOnce(new Error("offline"));
  click("End call");
  expect(track.stop).toHaveBeenCalledOnce();
  await screen.findByText(/couldn’t confirm/);
  expect(disconnect).toHaveBeenCalledOnce();
});
it("stops microphone capture on loss of the remote audio", async () => {
  await show();
  click(consent);
  await waitFor(() => expect(publish).toHaveBeenCalledOnce());
  act(() => events.get("TrackUnsubscribed")?.({ detach: vi.fn() }));
  expect(track.stop).toHaveBeenCalledOnce();
  expect(screen.getByText(/Call interrupted/)).toBeTruthy();
});
