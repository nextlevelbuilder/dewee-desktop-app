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
import { guardFileDrops } from "../../shell/file-drop-guard";
import { useSession } from "../../shell/session";
import { createTestRuntime, renderScreen, stubMatchMedia } from "../start/test-runtime.test-utils";
import { attachedCount } from "./attached-files";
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
  // A map the server can change while the composer is open.
  let attachments = availability;
  const changed = new Emitter<void>();
  runtime.capabilities = {
    get: (id) => (id === "attachments" ? attachments : createCapabilities({}).get(id)),
    subscribe: (l) => changed.on(l),
  };
  const onSend = vi.fn<(text: string, media?: MediaRef[]) => void>();
  const view = renderScreen(runtime, <Composer draftKey="agent:a1" placeholder="Message" onSend={onSend} />, "/chat/a1");
  const turn = (next: Availability) =>
    act(() => {
      attachments = next;
      changed.emit();
    });
  return { uploads, onSend, turn, ...view };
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
const said = () => screen.getByTestId("files-said").textContent;
const composerCard = () => box().closest(".card") as HTMLElement;
/** Drops `dropped` on `target`; false when something took the drop (cancelled it). */
const drop = (target: Element | Window, dropped: File[]) => {
  const dataTransfer = { types: ["Files"], files: dropped, dropEffect: "copy" };
  fireEvent.dragOver(target, { dataTransfer });
  return fireEvent.drop(target, { dataTransfer });
};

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
      clipboardData: {
        files: [new File(["png"], "image.png", { type: "image/png" })],
        types: ["text/plain", "Files"],
        getData: () => "A1\tB1",
      },
    });
    expect(screen.queryByRole("list", { name: "Attached files" })).toBeNull();
    expect(uploads).toHaveLength(0);
  });

  it("take files dropped on the composer, and only files", async () => {
    const { uploads } = setup();
    expect(drop(composerCard(), [text("a.txt")])).toBe(false);
    expect(within(files()).getAllByRole("listitem")).toHaveLength(1);
    await waitFor(() => expect(uploads).toHaveLength(1));
    // Text dragged within the page is not a file drop: left to the browser.
    const words = { types: ["text/plain"], files: [] };
    expect(fireEvent.drop(composerCard(), { dataTransfer: words })).toBe(true);
    expect(within(files()).getAllByRole("listitem")).toHaveLength(1);
  });

  it("take no pasted or dropped file while off, and a file dropped anywhere never opens as the page", () => {
    const { uploads } = setup("gated");
    const stop = guardFileDrops();
    try {
      const paste = fireEvent.paste(box(), { clipboardData: { files: [text("a.txt")], types: ["Files"] } });
      expect(paste).toBe(true);
      // The composer leaves the drop; the window's guard cancels it so the browser does not open it.
      expect(drop(composerCard(), [text("b.txt")])).toBe(false);
      expect(drop(window, [text("c.txt")])).toBe(false);
      expect(screen.queryByRole("list", { name: "Attached files" })).toBeNull();
      expect(uploads).toHaveLength(0);
    } finally {
      stop();
    }
  });

  it("hold files attached before attachments turned off, saying why, until they are removed", async () => {
    const { uploads, onSend, turn } = setup();
    choose(text("notes.txt"));
    await waitFor(() => expect(uploads).toHaveLength(1));
    await act(async () => uploads[0]?.resolve(REF));
    fireEvent.change(box(), { target: { value: "Read this" } });
    expect(sendButton()).toHaveProperty("disabled", false);
    turn("gated");
    expect(sendButton()).toHaveProperty("disabled", true);
    expect(screen.getByText("Attachments were turned off. Remove the files to send your message.")).toBeTruthy();
    fireEvent.keyDown(box(), { key: "Enter" });
    expect(onSend).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Remove notes.txt" }));
    fireEvent.click(sendButton());
    expect(onSend).toHaveBeenCalledWith("Read this", undefined);
  });

  it("queue an early Retry of a rate-limited file until the wait is over, counting it down", async () => {
    const { uploads } = setup();
    choose(text("a.txt"));
    await waitFor(() => expect(uploads).toHaveLength(1));
    vi.useFakeTimers({ toFake: ["setTimeout", "setInterval", "Date"] });
    try {
      await act(async () => uploads[0]?.reject(new RpcError({ code: "RATE_LIMITED", message: "", retryAfterMs: 5000 })));
      expect(within(files()).getByText(/Sends again in 5 s/)).toBeTruthy();
      fireEvent.click(screen.getByRole("button", { name: "Retry a.txt (sends again in 5 s)" }));
      expect(within(files()).getByText(/Sends again in 5 s/)).toBeTruthy();
      act(() => vi.advanceTimersByTime(2000));
      expect(within(files()).getByText(/Sends again in 3 s/)).toBeTruthy();
      expect(uploads).toHaveLength(1);
      act(() => vi.advanceTimersByTime(3000));
      expect(uploads).toHaveLength(2);
      expect(within(files()).getByText(/Uploading 0%/)).toBeTruthy();
    } finally {
      vi.useRealTimers();
    }
  });

  // The server says why it refused a file's type with a code; the copy is always the app's own.
  const notAllowed = { en: "This file type isn't allowed", vi: "Loại tệp này không được phép" };
  const mismatch = { en: "This file's contents don't match its type", vi: "Nội dung tệp không khớp với loại tệp" };
  const macros = { en: "Files with macros aren't allowed", vi: "Không cho phép tệp chứa macro" };
  const notUtf8 = {
    en: "This file isn't UTF-8 text. Save it as UTF-8 and try again",
    vi: "Tệp này không phải văn bản UTF-8. Hãy lưu tệp dưới dạng UTF-8 rồi thử lại",
  };
  const typeRefusals: [string, string | undefined, { en: string; vi: string }][] = [
    ["type_not_allowed", "type_not_allowed", notAllowed],
    ["declared_type_mismatch", "declared_type_mismatch", mismatch],
    ["content_mismatch", "content_mismatch", mismatch],
    ["macro_content", "macro_content", macros],
    ["text_encoding_unsupported", "text_encoding_unsupported", notUtf8],
    ["an unknown code", "archive_nested", notAllowed],
    ["no reason", undefined, notAllowed],
    ["free text", "Executables are not allowed", notAllowed],
  ];
  for (const [label, reason, copies] of typeRefusals) {
    for (const locale of ["en", "vi"] as const) {
      const copy = copies[locale];
      it(`explain a refused file type for ${label} in ${locale}, with no Retry`, async () => {
        const { uploads } = setup("live", locale);
        choose(text("run.exe"));
        await waitFor(() => expect(uploads).toHaveLength(1));
        await act(async () =>
          uploads[0]?.reject(
            new RpcError({
              code: "INVALID_REQUEST",
              message: "",
              details: { relayCode: "media_type_refused", ...(reason === undefined ? {} : { reason }) },
              retryable: false,
            }),
          ),
        );
        expect(said()).toBe(`run.exe: ${copy}`);
        // The file's chip says why after its size.
        expect(screen.getByText(new RegExp(` · ${copy}$`))).toBeTruthy();
        expect(screen.queryByRole("button", { name: /Retry|Thử lại/ })).toBeNull();
        if (reason !== undefined) expect(document.body.textContent).not.toContain(reason);
      });
    }
  }

  it("explain a changed server certificate, with no Retry", async () => {
    const { uploads } = setup();
    choose(text("a.txt"));
    await waitFor(() => expect(uploads).toHaveLength(1));
    await act(async () =>
      uploads[0]?.reject(
        new RpcError({ code: "UNAVAILABLE", message: "", details: { relay_code: "no_answer", certificate_changed: true } }),
      ),
    );
    expect(within(files()).getByText(/certificate changed/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Retry/ })).toBeNull();
  });

  it("keep focus on the files: the next one after Remove, Attach after the last, the same one after Retry", async () => {
    const { uploads } = setup();
    choose(text("a.txt"), text("b.txt"));
    await waitFor(() => expect(uploads).toHaveLength(2));
    await act(async () => uploads[1]?.reject(new RpcError({ code: "UNAVAILABLE", message: "" })));
    fireEvent.click(screen.getByRole("button", { name: "Retry b.txt" }));
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Stop uploading b.txt" }));
    fireEvent.click(screen.getByRole("button", { name: "Stop uploading a.txt" }));
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Stop uploading b.txt" }));
    fireEvent.click(screen.getByRole("button", { name: "Stop uploading b.txt" }));
    expect(document.activeElement).toBe(screen.getByRole("button", { name: /^Attach/ }));
  });

  it("say progress at each quarter, Ready and failures politely, with the alert always in place", async () => {
    const { uploads } = setup();
    const alert = document.querySelector('[role="alert"]');
    expect(alert?.textContent).toBe("");
    choose(text("a.txt", "hello world"), text("b.txt"));
    await waitFor(() => expect(uploads).toHaveLength(2));
    act(() => uploads[0]?.options.onProgress?.(1, 10));
    expect(said()).toBe("");
    act(() => uploads[0]?.options.onProgress?.(3, 10));
    expect(said()).toBe("a.txt: 25% uploaded");
    act(() => uploads[0]?.options.onProgress?.(4, 10));
    expect(said()).toBe("a.txt: 25% uploaded");
    act(() => uploads[0]?.options.onProgress?.(6, 10));
    expect(said()).toBe("a.txt: 50% uploaded");
    await act(async () => uploads[0]?.resolve(REF));
    expect(said()).toBe("a.txt is attached");
    await act(async () => uploads[1]?.reject(new RpcError({ code: "UNAVAILABLE", message: "" })));
    expect(said()).toMatch(/^b\.txt: Didn't upload/);
    // The chips are not alerts: the live region says it once.
    expect(document.querySelectorAll('[role="alert"]')).toHaveLength(1);
    expect(document.querySelector('[role="alert"]')).toBe(alert);
  });

  it("count toward the warnings about unsent work while attached", async () => {
    const { uploads, unmount } = setup();
    expect(attachedCount()).toBe(0);
    choose(text("a.txt"), text("b.txt"));
    await waitFor(() => expect(uploads).toHaveLength(2));
    expect(attachedCount()).toBe(2);
    fireEvent.click(screen.getByRole("button", { name: "Stop uploading a.txt" }));
    expect(attachedCount()).toBe(1);
    unmount();
    expect(attachedCount()).toBe(0);
  });

  it("speak Vietnamese", async () => {
    const { uploads } = setup("live", "vi");
    expect(screen.getByRole("button", { name: /Đính kèm/ })).toBeTruthy();
    choose(text("báo-cáo.txt"));
    await waitFor(() => expect(uploads).toHaveLength(1));
    expect(within(screen.getByRole("list", { name: "Tệp đính kèm" })).getByText(/Đang tải lên 0%/)).toBeTruthy();
    await act(async () => uploads[0]?.resolve(REF));
    expect(said()).toBe("Đã đính kèm báo-cáo.txt");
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
    // A refused file type, from the web (`relayCode`) or the desktop (`relay_code`), explained by the server's code.
    const typeRefused = (details: Record<string, unknown>) =>
      uploadProblem(new RpcError({ code: "INVALID_REQUEST", message: "", details }));
    const byCode = {
      type_not_allowed: "type-refused",
      declared_type_mismatch: "type-mismatch",
      content_mismatch: "type-mismatch",
      macro_content: "macro-content",
      text_encoding_unsupported: "text-encoding",
    } as const;
    for (const [reason, problem] of Object.entries(byCode)) {
      expect(typeRefused({ relayCode: "media_type_refused", reason }), reason).toEqual({ problem });
      expect(typeRefused({ relay_code: "media_type_refused", status: 415, reason }), reason).toEqual({ problem });
    }
    // An unknown code, none, or anything that is not one of the codes: the plain sentence, never the server's words.
    for (const reason of [undefined, 7, "", "archive_nested", "constructor", "toString", " macro_content", "Executables are not allowed"]) {
      expect(typeRefused({ relayCode: "media_type_refused", reason }), String(reason)).toEqual({ problem: "type-refused" });
    }
    // An older server refuses the type without the code: a plain refusal.
    expect(typeRefused({ relayCode: "invalid_request" })).toEqual({ problem: "refused" });
    expect(
      uploadProblem(new RpcError({ code: "UNAVAILABLE", message: "", details: { relay_code: "no_answer", certificate_changed: true } })),
    ).toEqual({ problem: "certificate" });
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

  it("are used once: Check and retry finds a message the server took, and keeps its file names", async () => {
    let stored: unknown[] = [];
    let fail: (e: Error) => void = () => {};
    const send = vi.fn(
      () =>
        new Promise((_resolve, reject) => {
          stored = [{ role: "user", content: "Read this", author: { id: "me", name: "Duy" } }];
          fail = reject;
        }),
    );
    const { result } = harness({ "chat.history": () => ({ messages: stored }), "chat.send": send });
    await waitFor(() => expect(result.current.historyStatus).toBe("success"));
    act(() => result.current.send("Read this", undefined, [REF]));
    await waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    act(() => fail(new Error("socket closed")));
    await waitFor(() => expect(result.current.messages.at(-1)?.delivery).toBe("unknown"));
    await act(() => result.current.retry(result.current.messages.at(-1)?.id ?? ""));
    await waitFor(() => expect(result.current.messages.map((m) => m.delivery)).toEqual([undefined]));
    // Not sent again: its files were the turn's, and the server's copy still names them.
    expect(send).toHaveBeenCalledTimes(1);
    expect(result.current.messages[0]?.fileNames).toEqual(["notes.txt"]);
  });

  it("are used once: a resend the server refuses asks for the files again, with no Retry", async () => {
    let lost = true;
    const send = vi.fn((_params: unknown) => {
      if (lost) throw new Error("socket closed");
      throw new RpcError({ code: "INVALID_REQUEST", message: "invalid media path" });
    });
    const { result } = harness({ "chat.history": () => ({ messages: [] }), "chat.send": send });
    await waitFor(() => expect(result.current.historyStatus).toBe("success"));
    act(() => result.current.send("Read this", undefined, [REF]));
    await waitFor(() => expect(result.current.messages.at(-1)?.delivery).toBe("unknown"));
    lost = false;
    await act(() => result.current.retry(result.current.messages.at(-1)?.id ?? ""));
    await waitFor(() => expect(result.current.messages.at(-1)?.delivery).toBe("failed"));
    expect(result.current.messages.at(-1)?.failure).toEqual({ retryable: false, clientReason: "files-used" });
  });

  it("refused on a first send are not taken as used: the refusal keeps its usual meaning", async () => {
    const send = vi.fn((_params: unknown) => {
      throw new RpcError({ code: "INVALID_REQUEST", message: "invalid media path" });
    });
    const { result } = harness({ "chat.history": () => ({ messages: [] }), "chat.send": send });
    await waitFor(() => expect(result.current.historyStatus).toBe("success"));
    act(() => result.current.send("Read this", undefined, [REF]));
    await waitFor(() => expect(result.current.messages.at(-1)?.delivery).toBe("failed"));
    expect(result.current.messages.at(-1)?.failure?.clientReason).not.toBe("files-used");
  });

  // The server may refuse a turn because of a file it names, saying why with the same codes as an upload.
  const turnRefusals: [string, Record<string, unknown>, string][] = [
    ["type_not_allowed from the web", { relayCode: "media_type_refused", reason: "type_not_allowed" }, "type-refused"],
    ["content_mismatch from the desktop", { relay_code: "media_type_refused", status: 415, reason: "content_mismatch" }, "type-mismatch"],
    ["macro_content from the web", { relayCode: "media_type_refused", reason: "macro_content" }, "macro-content"],
    ["text_encoding_unsupported from the web", { relayCode: "media_type_refused", reason: "text_encoding_unsupported" }, "text-encoding"],
    [
      "text_encoding_unsupported from the desktop",
      { relay_code: "media_type_refused", status: 415, reason: "text_encoding_unsupported" },
      "text-encoding",
    ],
    ["an unknown code", { relayCode: "media_type_refused", reason: "archive_nested" }, "type-refused"],
    ["no reason", { relay_code: "media_type_refused", status: 415 }, "type-refused"],
  ];
  for (const [label, details, fileRefusal] of turnRefusals) {
    it(`refused for a file's type (${label}) say why in the app's words, with no Retry`, async () => {
      const send = vi.fn((_params: unknown) => {
        throw new RpcError({ code: "INVALID_REQUEST", message: "This file type is not allowed.", details, retryable: false });
      });
      const { result } = harness({ "chat.history": () => ({ messages: [] }), "chat.send": send });
      await waitFor(() => expect(result.current.historyStatus).toBe("success"));
      act(() => result.current.send("Read this", undefined, [REF]));
      await waitFor(() => expect(result.current.messages.at(-1)?.delivery).toBe("failed"));
      // Only the code's meaning is kept: never the server's words.
      expect(result.current.messages.at(-1)?.failure).toEqual({ retryable: false, fileRefusal });
    });
  }

  it("refused for a file's type on a resend say so, not that the files were used", async () => {
    let lost = true;
    const send = vi.fn((_params: unknown) => {
      if (lost) throw new Error("socket closed");
      throw new RpcError({
        code: "INVALID_REQUEST",
        message: "no",
        details: { relayCode: "media_type_refused", reason: "text_encoding_unsupported" },
        retryable: false,
      });
    });
    const { result } = harness({ "chat.history": () => ({ messages: [] }), "chat.send": send });
    await waitFor(() => expect(result.current.historyStatus).toBe("success"));
    act(() => result.current.send("Read this", undefined, [REF]));
    await waitFor(() => expect(result.current.messages.at(-1)?.delivery).toBe("unknown"));
    lost = false;
    await act(() => result.current.retry(result.current.messages.at(-1)?.id ?? ""));
    await waitFor(() => expect(result.current.messages.at(-1)?.delivery).toBe("failed"));
    expect(result.current.messages.at(-1)?.failure).toEqual({ retryable: false, fileRefusal: "text-encoding" });
  });

  it("refused for a file's type are never retryable, even when the error says so", async () => {
    const send = vi.fn((_params: unknown) => {
      throw new RpcError({
        code: "INVALID_REQUEST",
        message: "no",
        details: { relayCode: "media_type_refused", reason: "content_mismatch" },
        retryable: true,
      });
    });
    const { result } = harness({ "chat.history": () => ({ messages: [] }), "chat.send": send });
    await waitFor(() => expect(result.current.historyStatus).toBe("success"));
    act(() => result.current.send("Read this", undefined, [REF]));
    await waitFor(() => expect(result.current.messages.at(-1)?.delivery).toBe("failed"));
    // The same file is refused again on any resend: only a new message can help.
    expect(result.current.messages.at(-1)?.failure).toEqual({ retryable: false, fileRefusal: "type-mismatch" });
  });

  it("refused for a file's type while the connection dropped stay unknown, not explained as refused", async () => {
    let dropConnection = () => {};
    const send = vi.fn((_params: unknown) => {
      dropConnection();
      throw new RpcError({
        code: "INVALID_REQUEST",
        message: "no",
        details: { relayCode: "media_type_refused", reason: "text_encoding_unsupported" },
        retryable: false,
      });
    });
    const { result, setState } = harness({ "chat.history": () => ({ messages: [] }), "chat.send": send });
    dropConnection = () => setState("reconnecting");
    await waitFor(() => expect(result.current.historyStatus).toBe("success"));
    act(() => result.current.send("Read this", undefined, [REF]));
    await waitFor(() => expect(result.current.messages.at(-1)?.delivery).toBe("unknown"));
    // Without a connection the refusal cannot be trusted as final: the outcome is checked, not explained.
    expect(result.current.messages.at(-1)?.failure?.fileRefusal).toBeUndefined();
  });

  it("refused on a resend without files are not taken as used", async () => {
    let lost = true;
    const send = vi.fn((_params: unknown) => {
      if (lost) throw new Error("socket closed");
      throw new RpcError({ code: "INVALID_REQUEST", message: "bad" });
    });
    const { result } = harness({ "chat.history": () => ({ messages: [] }), "chat.send": send });
    await waitFor(() => expect(result.current.historyStatus).toBe("success"));
    act(() => result.current.send("Hello"));
    await waitFor(() => expect(result.current.messages.at(-1)?.delivery).toBe("unknown"));
    lost = false;
    await act(() => result.current.retry(result.current.messages.at(-1)?.id ?? ""));
    await waitFor(() => expect(result.current.messages.at(-1)?.delivery).toBe("failed"));
    expect(result.current.messages.at(-1)?.failure?.clientReason).not.toBe("files-used");
  });
});
