// @vitest-environment jsdom
import { createCapabilities, createFixtureTransport, MAX_MEDIA_BYTES } from "@dewee/core";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { RuntimeProvider } from "../../runtime";
import { useSession } from "../../shell/session";
import { SessionScoped } from "../start/session-observer";
import { createFakeAdapter, createTestRuntime, renderScreen, stubMatchMedia, TEST_ACCOUNT } from "../start/test-runtime.test-utils";
import { Composer } from "./composer";
import { VoiceNote } from "./voice-note";

const mic = vi.fn();
let track: EventTarget & { stop: ReturnType<typeof vi.fn> };
let recording: FakeRecorder;
class FakeRecorder {
  static isTypeSupported(mime: string) {
    return mime.startsWith("audio/webm");
  }
  state = "inactive";
  ondataavailable?: (event: { data: Blob }) => void;
  onstop?: () => void;
  start() {
    recording = this;
    this.state = "recording";
  }
  stop() {
    this.state = "inactive";
    queueMicrotask(() => {
      this.ondataavailable?.({ data: new Blob(["sample"]) });
      this.onstop?.();
    });
  }
}

const click = (name: string) => fireEvent.click(screen.getByRole("button", { name }));
function show() {
  const attach = vi.fn();
  const { runtime } = createTestRuntime({ demo: false });
  const view = render(
    <RuntimeProvider runtime={runtime}>
      <VoiceNote attach={attach} />
    </RuntimeProvider>,
  );
  click("Voice note");
  return { attach, ...view };
}

beforeEach(() => {
  track = Object.assign(new EventTarget(), { stop: vi.fn() });
  mic.mockReset().mockResolvedValue({ getTracks: () => [track] });
  vi.stubGlobal("MediaRecorder", FakeRecorder);
  Object.defineProperty(navigator, "mediaDevices", { value: { getUserMedia: mic }, configurable: true });
  vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(() => {});
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
  vi.stubGlobal(
    "URL",
    class extends URL {
      static override createObjectURL() {
        return "blob:note";
      }
      static override revokeObjectURL() {}
    },
  );
});
afterEach(() => {
  cleanup();
  Reflect.deleteProperty(navigator, "mediaDevices");
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it("asks on start, releases before review and uploads only on explicit confirmation", async () => {
  const { attach } = show();
  expect(mic).not.toHaveBeenCalled();
  await act(async () => {
    click("Start recording");
  });
  expect(mic).toHaveBeenCalledWith({ audio: true, video: false });
  await act(async () => {
    click("Stop recording");
  });
  expect(track.stop).toHaveBeenCalled();
  expect(document.querySelector("audio")?.src).toBe("blob:note");
  expect(attach).not.toHaveBeenCalled();
  click("Upload and attach");
  expect(attach).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ type: "audio/webm", size: 6 }));
  expect(screen.queryByRole("dialog")).toBeNull();
});
it("releases a permission grant that arrives after cancel", async () => {
  let grant: (stream: unknown) => void = () => {};
  mic.mockReturnValue(
    new Promise((resolve) => {
      grant = resolve;
    }),
  );
  const { attach } = show();
  click("Start recording");
  click("Cancel");
  await act(async () => grant({ getTracks: () => [track] }));
  expect(track.stop).toHaveBeenCalledOnce();
  expect(attach).not.toHaveBeenCalled();
});
it.each(["cancel", "pagehide", "offline", "unmount", "ended", "limit"])("discards on %s", async (reason) => {
  const { attach, unmount } = show();
  await act(async () => {
    click("Start recording");
  });
  await act(async () => {
    if (reason === "cancel") click("Cancel");
    else if (reason === "unmount") unmount();
    else if (reason === "ended") track.dispatchEvent(new Event("ended"));
    else if (reason === "limit") recording.ondataavailable?.({ data: { size: MAX_MEDIA_BYTES + 1 } as Blob });
    else window.dispatchEvent(new Event(reason));
  });
  expect(track.stop).toHaveBeenCalled();
  expect(screen.queryByText("Upload and attach")).toBeNull();
  expect(attach).not.toHaveBeenCalled();
});
it("recovers after denial and stops after two minutes", async () => {
  vi.useFakeTimers();
  mic.mockRejectedValueOnce(new Error("denied"));
  const { attach } = show();
  await act(async () => {
    click("Start recording");
  });
  expect(screen.getByRole("status").textContent).toContain("permissions");
  await act(async () => {
    click("Start recording");
  });
  await act(async () => {
    await vi.advanceTimersByTimeAsync(120000);
  });
  expect(track.stop).toHaveBeenCalled();
  click("Discard");
  expect(attach).not.toHaveBeenCalled();
});
it("explains an unavailable recorder without opening the microphone", () => {
  vi.stubGlobal("MediaRecorder", undefined);
  show();
  expect(screen.getByText(/Attach an audio file/)).toBeTruthy();
  expect(mic).not.toHaveBeenCalled();
});

it("routes a confirmed note through the verified composer and discards capture on sign-out", async () => {
  stubMatchMedia();
  const fake = createFakeAdapter({}, { status: "signed-in", account: TEST_ACCOUNT });
  useSession.getState().setSession(TEST_ACCOUNT.user, TEST_ACCOUNT.workspace);
  const { runtime } = createTestRuntime({ demo: false });
  runtime.capabilities = createCapabilities({ attachments: "live" });
  const upload = vi.fn(() => ({ path: "/uploads/voice.webm", filename: "voice.webm", mimeType: "audio/webm" }));
  runtime.transport = createFixtureTransport({ "chat.media.upload": upload });
  const send = vi.fn();
  renderScreen(
    runtime,
    <SessionScoped>
      <Composer draftKey="s:voice" placeholder="Message" onSend={send} />
    </SessionScoped>,
    "/chat/voice",
    { adapter: fake.adapter },
  );
  click("Voice note");
  await act(async () => {
    click("Start recording");
  });
  await act(async () => {
    click("Stop recording");
  });
  expect(upload).not.toHaveBeenCalled();
  await act(async () => {
    click("Upload and attach");
  });
  expect(upload).toHaveBeenCalledOnce();
  expect(send).not.toHaveBeenCalled();
  fireEvent.change(screen.getByRole("textbox"), { target: { value: "Listen" } });
  await act(async () => {
    click("Send");
  });
  expect(send).toHaveBeenCalledWith("Listen", [expect.objectContaining({ path: "/uploads/voice.webm" })]);
  track.stop.mockClear();
  click("Voice note");
  await act(async () => {
    click("Start recording");
  });
  await act(async () => fake.setSession({ status: "signed-out" }));
  expect(track.stop).toHaveBeenCalled();
  expect(upload).toHaveBeenCalledOnce();
  useSession.getState().setSession(null, null);
});
