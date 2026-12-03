// @vitest-environment jsdom
import {
  type Availability,
  ClientError,
  type ClientMethod,
  type ConnectionState,
  createCapabilities,
  createFixtureTransport,
  createPreferences,
  Emitter,
  type FixtureHandler,
  MAX_MEDIA_BYTES,
  type MediaRef,
  memoryStorage,
  type RequestOptions,
  RpcError,
  type Transport,
} from "@dewee/core";
import { act, cleanup, fireEvent, renderHook, screen, waitFor, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { RuntimeProvider } from "../../runtime";
import { useSession } from "../../shell/session";
import { createTestRuntime, renderScreen, stubMatchMedia } from "../start/test-runtime.test-utils";
import { Composer } from "./composer";
import { discardUnsettled } from "./unsettled";
import { uploadProblem } from "./use-attachments";
import { useChatSession } from "./use-chat-session";

const REF: MediaRef = { path: "/uploads/u1/notes.txt", filename: "notes.txt", mimeType: "text/plain" };

interface Upload {
  file: File;
  fileName: string;
  options: RequestOptions;
  resolve(ref: MediaRef): void;
  reject(error: unknown): void;
}

/** A transport whose uploads the test answers one by one. */
function uploadTransport() {
  const uploads: Upload[] = [];
  const transport: Transport = {
    kind: "web",
    state: () => "connected",
    onState: () => () => {},
    subscribe: () => () => {},
    dispose() {},
    request<T>(method: ClientMethod, params?: unknown, options: RequestOptions = {}): Promise<T> {
      if (method !== "chat.media.upload") return Promise.reject(new RpcError({ code: "NOT_IMPLEMENTED", message: method }));
      const { file, fileName } = params as { file: File; fileName: string };
      return new Promise<T>((resolve, reject) => {
        uploads.push({ file, fileName, options, resolve: (ref) => resolve(ref as T), reject });
      });
    },
  };
  return { transport, uploads };
}

function setup(availability: Availability = "live", locale: "en" | "vi" = "en") {
  const { transport, uploads } = uploadTransport();
  const { runtime } = createTestRuntime({ demo: false, locale });
  runtime.transport = transport;
  runtime.capabilities = createCapabilities({ attachments: availability });
  const onSend = vi.fn<(text: string, media?: MediaRef[]) => void>();
  const view = renderScreen(runtime, <Composer draftKey="agent:a1" placeholder="Message" onSend={onSend} />, "/chat/a1");
  return { uploads, onSend, ...view };
}

const box = () => screen.getByRole("textbox", { name: "Message" });
const picker = () => document.querySelector<HTMLInputElement>('input[type="file"]');
const choose = (...files: File[]) => {
  const input = picker();
  if (!input) throw new Error("no file picker");
  fireEvent.change(input, { target: { files } });
};
const text = (name: string, body = "hello") => new File([body], name, { type: "text/plain" });
const sendButton = () => screen.getByRole("button", { name: "Send" });
const files = () => screen.getByRole("list", { name: "Attached files" });

beforeAll(stubMatchMedia);
afterEach(() => {
  cleanup();
  discardUnsettled();
  useSession.getState().setSession(null, null);
});

describe("composer attachments", () => {
  it("stay off, with the reason, until the server offers them", () => {
    setup("gated");
    expect(screen.getByRole("button", { name: /Attach · off in pilot/ }).getAttribute("aria-disabled")).toBe("true");
    expect(picker()).toBeNull();
  });

  it("upload as they are added, two at a time, showing progress", async () => {
    const { uploads } = setup();
    expect(screen.getByRole("button", { name: /Attach/ }).getAttribute("aria-disabled")).toBeNull();
    choose(text("a.txt"), text("b.txt"), text("c.txt"));
    await waitFor(() => expect(uploads).toHaveLength(2));
    expect(uploads.map((u) => u.fileName)).toEqual(["a.txt", "b.txt"]);
    expect(within(files()).getAllByText(/Waiting/)).toHaveLength(1);
    act(() => uploads[0]?.options.onProgress?.(2, 5));
    expect(within(files()).getByText(/Uploading 40%/)).toBeTruthy();
    expect(within(files()).getByRole("progressbar", { name: "a.txt" }).getAttribute("aria-valuenow")).toBe("40");
    act(() => uploads[0]?.options.onProgress?.(5, 5));
    expect(within(files()).getByText(/Finishing/)).toBeTruthy();
    await act(async () => uploads[0]?.resolve(REF));
    expect(within(files()).getByText(/Ready/)).toBeTruthy();
    await waitFor(() => expect(uploads).toHaveLength(3));
  });

  it("send only once every file is uploaded and the message has words, then clear", async () => {
    const { uploads, onSend } = setup();
    choose(text("notes.txt"));
    await waitFor(() => expect(uploads).toHaveLength(1));
    expect(screen.getByText("Add a message to send with your files.")).toBeTruthy();
    fireEvent.change(box(), { target: { value: "Read this" } });
    expect(sendButton()).toHaveProperty("disabled", true);
    expect(screen.getByText("Wait for your files to finish uploading.")).toBeTruthy();
    fireEvent.keyDown(box(), { key: "Enter" });
    expect(onSend).not.toHaveBeenCalled();
    await act(async () => uploads[0]?.resolve(REF));
    expect(sendButton()).toHaveProperty("disabled", false);
    fireEvent.click(sendButton());
    expect(onSend).toHaveBeenCalledWith("Read this", [REF]);
    expect(screen.queryByRole("list", { name: "Attached files" })).toBeNull();
  });

  it("send a message without files as before", () => {
    const { onSend } = setup();
    fireEvent.change(box(), { target: { value: "Hi" } });
    fireEvent.click(sendButton());
    expect(onSend).toHaveBeenCalledWith("Hi", undefined);
  });

  it("never send a file over 10 MB or an empty one, and hold the message until it is removed", async () => {
    const { uploads, onSend } = setup();
    choose(new File([new Uint8Array(MAX_MEDIA_BYTES + 1)], "big.bin"), new File([], "empty.txt"));
    expect(within(files()).getByText(/Larger than 10 MB/)).toBeTruthy();
    expect(within(files()).getByText(/This file is empty/)).toBeTruthy();
    expect(uploads).toHaveLength(0);
    expect(screen.queryByRole("button", { name: /Retry/ })).toBeNull();
    fireEvent.change(box(), { target: { value: "Hi" } });
    expect(sendButton()).toHaveProperty("disabled", true);
    expect(screen.getByText("Remove or retry the files that didn't upload.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Remove big.bin" }));
    fireEvent.click(screen.getByRole("button", { name: "Remove empty.txt" }));
    fireEvent.click(sendButton());
    expect(onSend).toHaveBeenCalledWith("Hi", undefined);
  });

  it("offer Retry after a failed upload, and send the file again", async () => {
    const { uploads } = setup();
    choose(text("a.txt"));
    await waitFor(() => expect(uploads).toHaveLength(1));
    await act(async () => uploads[0]?.reject(new RpcError({ code: "UNAVAILABLE", message: "" })));
    expect(within(files()).getByText(/Didn't upload/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Retry a.txt" }));
    await waitFor(() => expect(uploads).toHaveLength(2));
    expect(uploads[1]?.file.name).toBe("a.txt");
  });

  it("stop an upload when its file is removed", async () => {
    const { uploads } = setup();
    choose(text("a.txt"));
    await waitFor(() => expect(uploads).toHaveLength(1));
    fireEvent.click(screen.getByRole("button", { name: "Stop uploading a.txt" }));
    expect(uploads[0]?.options.signal?.aborted).toBe(true);
    expect(screen.queryByRole("list", { name: "Attached files" })).toBeNull();
  });

  it("add pasted files, and at most 10 to one message", async () => {
    const { uploads } = setup();
    const pasted = Array.from({ length: 11 }, (_, i) => text(`f${i}.txt`));
    fireEvent.paste(box(), { clipboardData: { files: pasted, types: ["Files"] } });
    expect(within(files()).getAllByRole("listitem")).toHaveLength(10);
    expect(screen.getByRole("alert").textContent).toContain("up to 10 files");
    await waitFor(() => expect(uploads).toHaveLength(2));
  });

  it("leave a paste of text with a picture of itself to the text", () => {
    const { uploads } = setup();
    fireEvent.paste(box(), {
      clipboardData: { files: [new File(["png"], "image.png", { type: "image/png" })], types: ["text/plain", "Files"] },
    });
    expect(screen.queryByRole("list", { name: "Attached files" })).toBeNull();
    expect(uploads).toHaveLength(0);
  });

  it("speak Vietnamese", async () => {
    const { uploads } = setup("live", "vi");
    expect(screen.getByRole("button", { name: /Đính kèm/ })).toBeTruthy();
    choose(text("báo-cáo.txt"));
    await waitFor(() => expect(uploads).toHaveLength(1));
    expect(within(screen.getByRole("list", { name: "Tệp đính kèm" })).getByText(/Đang tải lên 0%/)).toBeTruthy();
  });
});

describe("an upload's failure", () => {
  it("is explained by what the person can do about it", () => {
    expect(uploadProblem(new RpcError({ code: "RATE_LIMITED", message: "", retryAfterMs: 5000 }))).toMatchObject({
      problem: "rate-limited",
    });
    expect(uploadProblem(new RpcError({ code: "REQUEST_TOO_LARGE", message: "" }))).toEqual({ problem: "too-large" });
    expect(uploadProblem(new RpcError({ code: "INVALID_REQUEST", message: "", details: { status: 413 } }))).toEqual({
      problem: "too-large",
    });
    expect(uploadProblem(new RpcError({ code: "NOT_FOUND", message: "" }))).toEqual({ problem: "off" });
    expect(uploadProblem(new RpcError({ code: "UNAVAILABLE", message: "", details: { relayCode: "client_unavailable" } }))).toEqual({
      problem: "off",
    });
    expect(uploadProblem(new RpcError({ code: "INVALID_REQUEST", message: "" }))).toEqual({ problem: "refused" });
    expect(uploadProblem(new ClientError("unexpected-answer", { code: "UNAVAILABLE", message: "" }))).toEqual({ problem: "failed" });
  });
});

describe("a message's files", () => {
  function harness(handlers: Record<string, FixtureHandler>, initial: ConnectionState = "connected") {
    const base = createFixtureTransport(handlers);
    const states = new Emitter<ConnectionState>();
    let state = initial;
    const transport: Transport = { ...base, state: () => state, onState: (l) => states.on(l) };
    useSession.getState().setSession({ id: "me", name: "Duy" }, null);
    const wrapper = ({ children }: { children: ReactNode }) => (
      <RuntimeProvider
        runtime={{
          platform: "web",
          demo: false,
          transport,
          capabilities: createCapabilities({ chat: "live" }),
          preferences: createPreferences(memoryStorage(), "en"),
          openExternal: () => {},
        }}
      >
        {children}
      </RuntimeProvider>
    );
    const rendered = renderHook(() => useChatSession({ agentId: "a1", sessionKey: "s1", agentName: "Agent" }), { wrapper });
    return {
      ...rendered,
      setState(s: ConnectionState) {
        state = s;
        states.emit(s);
      },
    };
  }

  it("go with the turn, are shown on the message, and a plain turn names none", async () => {
    const send = vi.fn((_params: unknown) => ({ runId: "r1" }));
    const { result } = harness({ "chat.history": () => ({ messages: [] }), "chat.send": send });
    await waitFor(() => expect(result.current.historyStatus).toBe("success"));
    act(() => result.current.send("Read this", undefined, [REF]));
    act(() => result.current.send("Thanks", undefined, []));
    await waitFor(() => expect(send).toHaveBeenCalledTimes(2));
    expect(send.mock.calls[0]?.[0]).toEqual({ agentId: "a1", sessionKey: "s1", message: "Read this", stream: true, media: [REF] });
    expect(send.mock.calls[1]?.[0]).toEqual({ agentId: "a1", sessionKey: "s1", message: "Thanks", stream: true });
    expect(result.current.messages.find((m) => m.text === "Read this")?.media).toEqual([REF]);
  });

  it("go with a message that waited for a connection, and with a Check and retry", async () => {
    let lost = true;
    const send = vi.fn((_params: unknown) => {
      if (lost) throw new Error("socket closed");
      return { runId: "r1" };
    });
    const { result, setState } = harness({ "chat.history": () => ({ messages: [] }), "chat.send": send }, "offline");
    await waitFor(() => expect(result.current.historyStatus).toBe("success"));
    act(() => result.current.send("Read this", undefined, [REF]));
    act(() => setState("connected"));
    await waitFor(() => expect(result.current.messages.at(-1)?.delivery).toBe("unknown"));
    lost = false;
    const id = result.current.messages.at(-1)?.id ?? "";
    await act(() => result.current.retry(id));
    expect(send).toHaveBeenCalledTimes(2);
    for (const call of send.mock.calls) expect(call[0]).toMatchObject({ media: [REF] });
  });
});
