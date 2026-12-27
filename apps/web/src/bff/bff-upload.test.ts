import { ACCOUNT_HEADER, accountHeaderValue } from "@dewee/web-worker/account-header";
import { describe, expect, it, vi } from "vitest";
import { BffClient } from "./bff-client";
import { BffTransport } from "./bff-transport";

const CSRF = "c".repeat(43);
const SESSION = {
  signIn: "available",
  issuer: "https://issuer.example",
  session: { user: { id: "u_1", email: "", displayName: "An" }, expiresAt: "2026-12-31T00:00:00.000Z" },
  csrfToken: CSRF,
};
const STORED = { path: "/uploads/u_1/notes.txt", filename: "notes.txt", mime_type: "text/plain" };

/** A stand-in for the browser's XMLHttpRequest: records the request; the test answers it. */
class FakeXhr {
  static last: FakeXhr | null = null;
  method = "";
  url = "";
  headers: Record<string, string> = {};
  body: FormData | null = null;
  status = 0;
  responseText = "";
  answerHeaders: Record<string, string> = {};
  aborted = false;
  upload: { onprogress: ((e: { lengthComputable: boolean; loaded: number; total: number }) => void) | null } = { onprogress: null };
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;
  ontimeout: (() => void) | null = null;
  onabort: (() => void) | null = null;
  constructor() {
    FakeXhr.last = this;
  }
  open(method: string, url: string) {
    this.method = method;
    this.url = url;
  }
  setRequestHeader(name: string, value: string) {
    this.headers[name.toLowerCase()] = value;
  }
  getResponseHeader(name: string) {
    return this.answerHeaders[name.toLowerCase()] ?? null;
  }
  send(body: FormData) {
    this.body = body;
  }
  abort() {
    this.aborted = true;
    this.onabort?.();
  }
  answer(status: number, body: unknown, headers: Record<string, string> = {}) {
    this.status = status;
    this.responseText = JSON.stringify(body);
    this.answerHeaders = { "content-type": "application/json", [ACCOUNT_HEADER]: accountHeaderValue("u_1"), ...headers };
    this.onload?.();
  }
}

async function setup() {
  const fetch: typeof globalThis.fetch = async () => Response.json(SESSION);
  const onSessionEnded = vi.fn();
  const client = new BffClient({ fetch, xhr: () => new FakeXhr() as unknown as XMLHttpRequest, onSessionEnded });
  await client.session();
  const transport = new BffTransport(client, { workspaceId: () => "ws_1", getSession: () => ({ status: "signed-in" }) });
  return { client, transport, onSessionEnded };
}

const file = new Blob(["hello"], { type: "text/plain" });
const sent = () => {
  const xhr = FakeXhr.last;
  if (!xhr) throw new Error("no upload was sent");
  return xhr;
};
const tick = () => new Promise((r) => setTimeout(r, 0));

describe("chat file upload on the web", () => {
  it("sends one file part with the page's account and CSRF token, reports progress and answers the reference", async () => {
    const { transport } = await setup();
    const progress: [number, number][] = [];
    const done = transport.request("chat.media.upload", { file, fileName: "notes.txt" }, { onProgress: (s, t) => progress.push([s, t]) });
    await tick();
    const xhr = sent();
    expect(xhr.method).toBe("POST");
    expect(xhr.url).toBe("/bff/api/workspaces/ws_1/chat/media");
    expect(xhr.headers["x-dewee-csrf"]).toBe(CSRF);
    expect(xhr.headers[ACCOUNT_HEADER]).toBe(accountHeaderValue("u_1"));
    expect([...(xhr.body?.keys() ?? [])]).toEqual(["file"]);
    expect((xhr.body?.get("file") as File | undefined)?.name).toBe("notes.txt");
    xhr.upload.onprogress?.({ lengthComputable: true, loaded: 3, total: 5 });
    xhr.answer(201, STORED);
    await expect(done).resolves.toEqual({ path: STORED.path, filename: STORED.filename, mimeType: "text/plain" });
    expect(progress).toEqual([[3, 5]]);
  });

  it("stops when its signal aborts, or when the session changes", async () => {
    const { transport } = await setup();
    const controller = new AbortController();
    const stopped = transport.request("chat.media.upload", { file, fileName: "a.txt" }, { signal: controller.signal });
    await tick();
    controller.abort();
    await expect(stopped).rejects.toMatchObject({ name: "AbortError" });
    expect(sent().aborted).toBe(true);

    const cut = transport.request("chat.media.upload", { file, fileName: "b.txt" });
    await tick();
    transport.sessionChanged(false);
    await expect(cut).rejects.toMatchObject({ name: "AbortError" });
    expect(sent().aborted).toBe(true);
  });

  it("explains a refusal with the client's codes, and a lost connection as no answer", async () => {
    const { transport, onSessionEnded } = await setup();
    const limited = transport.request("chat.media.upload", { file, fileName: "a.txt" });
    await tick();
    sent().answer(429, { error: { code: "rate_limited", message: "Slow down.", retry_after_seconds: 30 } });
    await expect(limited).rejects.toMatchObject({ code: "RATE_LIMITED", retryAfterMs: 30_000 });

    const large = transport.request("chat.media.upload", { file, fileName: "a.txt" });
    await tick();
    sent().answer(413, { error: { code: "request_too_large", message: "Too large." } });
    await expect(large).rejects.toMatchObject({ code: "REQUEST_TOO_LARGE" });

    const lost = transport.request("chat.media.upload", { file, fileName: "a.txt" });
    await tick();
    sent().onerror?.();
    await expect(lost).rejects.toMatchObject({ name: "NoAnswerError" });

    const ended = transport.request("chat.media.upload", { file, fileName: "a.txt" });
    await tick();
    sent().answer(401, { error: { code: "session_ended", message: "Sign in." } });
    await expect(ended).rejects.toMatchObject({ code: "UNAUTHENTICATED" });
    expect(onSessionEnded).toHaveBeenCalled();
  });

  it("sends the file once more when the BFF refreshed a refused token, and no more than once", async () => {
    const { transport } = await setup();
    const done = transport.request("chat.media.upload", { file, fileName: "a.txt" });
    await tick();
    const first = sent();
    first.answer(409, { error: { code: "upload_retry", message: "Send the file again." } });
    await tick();
    const second = sent();
    expect(second).not.toBe(first);
    expect((second.body?.get("file") as File | undefined)?.name).toBe("a.txt");
    second.answer(201, STORED);
    await expect(done).resolves.toMatchObject({ path: STORED.path });

    const twice = transport.request("chat.media.upload", { file, fileName: "a.txt" }).catch((e: unknown) => e);
    await tick();
    sent().answer(409, { error: { code: "upload_retry", message: "Send the file again." } });
    await tick();
    const last = sent();
    last.answer(409, { error: { code: "upload_retry", message: "Send the file again." } });
    await tick();
    expect(sent()).toBe(last);
    await expect(twice).resolves.toMatchObject({ details: { relayCode: "upload_retry" } });
  });

  it("sends the file once more after a refused CSRF token, and never a third time", async () => {
    let csrf = CSRF;
    const reads = vi.fn();
    const fetch: typeof globalThis.fetch = async () => {
      reads();
      return Response.json({ ...SESSION, csrfToken: csrf });
    };
    const client = new BffClient({ fetch, xhr: () => new FakeXhr() as unknown as XMLHttpRequest });
    await client.session();
    const transport = new BffTransport(client, { workspaceId: () => "ws_1", getSession: () => ({ status: "signed-in" }) });
    csrf = "n".repeat(43);
    const refusal = { error: { code: "csrf_failed", message: "Refused." } };
    const upload = () => transport.request("chat.media.upload", { file, fileName: "a.txt" }).catch((e: unknown) => e);
    // The Worker's own refusal names no account.
    const refuse = (xhr: FakeXhr) => xhr.answer(403, refusal, { [ACCOUNT_HEADER]: null as unknown as string });

    const done = upload();
    await tick();
    const first = sent();
    refuse(first);
    await tick();
    const second = sent();
    expect(second).not.toBe(first);
    expect(second.headers["x-dewee-csrf"]).toBe(csrf);
    expect(await (second.body!.get("file") as File).text()).toBe("hello");
    second.answer(409, { error: { code: "upload_retry", message: "Send the file again." } });
    await expect(done).resolves.toMatchObject({ details: { relayCode: "upload_retry" } });
    expect(sent()).toBe(second);
    expect(reads).toHaveBeenCalledTimes(2);

    // The same code relayed from the server says nothing about what ran: never sent again.
    const relayed = upload();
    await tick();
    const only = sent();
    only.answer(403, refusal);
    await expect(relayed).resolves.toMatchObject({ code: "PERMISSION_DENIED" });
    expect(sent()).toBe(only);
    expect(reads).toHaveBeenCalledTimes(2);
  });

  it("discards an answer for another account", async () => {
    const { transport } = await setup();
    const other = transport.request("chat.media.upload", { file, fileName: "a.txt" });
    await tick();
    sent().answer(201, STORED, { [ACCOUNT_HEADER]: accountHeaderValue("u_2") });
    await expect(other).rejects.toMatchObject({ code: "ACCOUNT_CHANGED" });
  });

  it("sends nothing for a file outside the bounds", async () => {
    const { transport } = await setup();
    FakeXhr.last = null;
    await expect(transport.request("chat.media.upload", { file: new Blob([]), fileName: "a.txt" })).rejects.toMatchObject({
      code: "INVALID_REQUEST",
    });
    await expect(transport.request("chat.media.upload", { file, fileName: "a\nb" })).rejects.toMatchObject({ code: "INVALID_REQUEST" });
    expect(FakeXhr.last).toBeNull();
  });
});

describe("a chat turn's files on the web", () => {
  it("names its files in the turn, and a plain turn names none", async () => {
    const bodies: unknown[] = [];
    const fetch: typeof globalThis.fetch = async (input, init) => {
      if (String(input) === "/bff/session") return Response.json(SESSION);
      bodies.push(JSON.parse(String(init?.body)));
      return new Response('event: chat.started\ndata: {"run_id":"r1"}\n\nevent: message.completed\ndata: {}\n\n', {
        headers: { "content-type": "text/event-stream" },
      });
    };
    const client = new BffClient({ fetch });
    await client.session();
    const transport = new BffTransport(client, { workspaceId: () => "ws_1", getSession: () => ({ status: "signed-in" }) });
    const turn = { agentId: "super-agent", sessionKey: "agent:super-agent:app:direct:u_1", message: "Read this" };
    const ref = { path: STORED.path, filename: STORED.filename, mimeType: "text/plain" };
    await transport.request("chat.send", { ...turn, media: [ref] });
    await transport.request("chat.send", { ...turn, media: [] });
    await expect(transport.request("chat.send", { ...turn, media: [{ path: "", filename: "a" }] })).rejects.toMatchObject({
      code: "INVALID_REQUEST",
    });
    expect(bodies).toEqual([
      { agent_key: "super-agent", session_key: turn.sessionKey, message: "Read this", media: [STORED] },
      { agent_key: "super-agent", session_key: turn.sessionKey, message: "Read this" },
    ]);
  });
});
