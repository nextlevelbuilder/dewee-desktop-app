import { afterEach, describe, expect, it, vi } from "vitest";
import { ACCOUNT_HEADER } from "./account-header";
import { handle, UPLOAD_IDLE_MS, UPLOAD_TIMEOUT_MS } from "./handler";
import { CSRF_COOKIE, CSRF_HEADER, LOGIN_COOKIE, SESSION_COOKIE } from "./http";
import { APP, cookieValue, createHarness, type Harness, SECRET, type UpstreamCall } from "./test-harness";

const ACCOUNT = "u_1";
const MEDIA = "/bff/api/workspaces/ws_1/chat/media";
const UPSTREAM_MEDIA = "/api/client/v1/workspaces/ws_1/chat/media";
const STREAM = "/bff/api/workspaces/ws_1/chat/stream";
const UPSTREAM_STREAM = "/api/client/v1/workspaces/ws_1/chat/stream";
const STORED = { path: "/uploads/u_1/notes.txt", filename: "notes.txt", mime_type: "text/plain" };

type Cookies = { session: string; csrf: string };
type Part = [name: string, value: Blob | string, fileName?: string];

const req = (path: string, init: RequestInit & { cookies?: Record<string, string> } = {}) => {
  const headers = new Headers(init.headers);
  if (init.cookies)
    headers.set(
      "cookie",
      Object.entries(init.cookies)
        .map(([k, v]) => `${k}=${v}`)
        .join("; "),
    );
  return new Request(`${APP}${path}`, { ...init, headers });
};

async function signIn(h: Harness): Promise<Cookies> {
  const start = await handle(req("/bff/auth/login?return_to=%2Fchat"), h.deps);
  const login = cookieValue(start, LOGIN_COOKIE) ?? "";
  const state = new URL(start.headers.get("location") ?? "").searchParams.get("state") ?? "";
  const back = await handle(req(`/bff/auth/callback?code=dfc_code&state=${state}`, { cookies: { [LOGIN_COOKIE]: login } }), h.deps);
  return { session: cookieValue(back, SESSION_COOKIE) ?? "", csrf: cookieValue(back, CSRF_COOKIE) ?? "" };
}

const pageHeaders = (c: Cookies) => ({ origin: APP, [CSRF_HEADER]: c.csrf, [ACCOUNT_HEADER]: ACCOUNT, "sec-fetch-site": "same-origin" });
const cookies = (c: Cookies) => ({ [SESSION_COOKIE]: c.session, [CSRF_COOKIE]: c.csrf });

/** A browser upload: a form with the given parts, sent like the page's own requests. */
function upload(c: Cookies, parts: Part[], headers: Record<string, string> = {}): Request {
  const form = new FormData();
  for (const [name, value, fileName] of parts) {
    if (typeof value === "string") form.append(name, value);
    else form.append(name, value, fileName);
  }
  return req(MEDIA, { method: "POST", headers: { ...pageHeaders(c), ...headers }, body: form, cookies: cookies(c) });
}

const postJson = (path: string, body: unknown, c: Cookies) =>
  req(path, {
    method: "POST",
    headers: { "content-type": "application/json", ...pageHeaders(c) },
    body: JSON.stringify(body),
    cookies: cookies(c),
  });

const file = (text: string, type = "text/plain") => new Blob([text], { type });

/** The form an upstream call carried, parsed as the server parses it. */
async function sentForm(call: UpstreamCall | undefined): Promise<FormData> {
  return new Response(call?.bytes, { headers: { "content-type": call?.headers.get("content-type") ?? "" } }).formData();
}

/** A request body that streams `chunks` of `size` bytes each, like a large upload arriving. */
function streamed(c: Cookies, chunks: number, size: number): { request: Request; pulled: () => number } {
  let sent = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (sent === chunks) return controller.close();
      sent++;
      controller.enqueue(new Uint8Array(size));
    },
  });
  const request = req(MEDIA, {
    method: "POST",
    headers: { ...pageHeaders(c), "content-type": "multipart/form-data; boundary=x" },
    body,
    cookies: cookies(c),
    duplex: "half",
  } as RequestInit);
  return { request, pulled: () => sent };
}

/**
 * A request body that sends one 64 KiB chunk every `everyMs`, `chunks` times, then ends; a
 * slow connection under fake timers. `chunks` Infinity keeps it going.
 */
function paced(c: Cookies, chunks: number, everyMs: number): { request: Request; pulled: () => number } {
  let sent = 0;
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (sent === chunks) return controller.close();
      await new Promise((r) => setTimeout(r, everyMs));
      sent++;
      controller.enqueue(new Uint8Array(1024));
    },
  });
  const request = req(MEDIA, {
    method: "POST",
    headers: { ...pageHeaders(c), "content-type": "multipart/form-data; boundary=x" },
    body,
    cookies: cookies(c),
    duplex: "half",
  } as RequestInit);
  return { request, pulled: () => sent };
}

/** Runs `handle` under fake timers, advancing them in steps until it answers or `limitMs` passes. */
async function slowly(h: Harness, request: Request, limitMs: number): Promise<{ res: Response | null; ms: number }> {
  let res: Response | null = null;
  const answered = handle(request, h.deps).then((r) => {
    res = r;
  });
  let ms = 0;
  while (res === null && ms < limitMs) {
    await vi.advanceTimersByTimeAsync(1_000);
    ms += 1_000;
  }
  await (res === null ? Promise.resolve() : answered);
  return { res, ms };
}

describe("chat media upload over a slow connection", () => {
  afterEach(() => vi.useRealTimers());

  it("keeps an upload going as long as bytes keep moving, past what a fixed deadline allowed", async () => {
    const h = createHarness();
    h.upstream.routes.set(`POST ${UPSTREAM_MEDIA}`, () => Response.json(STORED, { status: 201 }));
    const c = await signIn(h);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    // One chunk every 50 s for 8 minutes: never idle for a minute, and within the 10-minute bound.
    const { request, pulled } = paced(c, 10, 50_000);
    const { res, ms } = await slowly(h, request, UPLOAD_TIMEOUT_MS);
    expect(res?.status).toBe(201);
    expect(pulled()).toBe(10);
    expect(ms).toBeGreaterThan(120_000);
  });

  it("gives up an upload once no bytes moved for the idle window", async () => {
    const h = createHarness();
    h.upstream.routes.set(`POST ${UPSTREAM_MEDIA}`, () => Response.json(STORED, { status: 201 }));
    const c = await signIn(h);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    // One chunk, then a stall longer than any wait.
    const { request, pulled } = paced(c, 2, 10 * 60_000);
    const { res, ms } = await slowly(h, request, UPLOAD_TIMEOUT_MS + 60_000);
    expect(res?.status).toBe(503);
    expect(pulled()).toBe(0);
    expect(ms).toBeGreaterThanOrEqual(UPLOAD_IDLE_MS);
    expect(ms).toBeLessThan(UPLOAD_IDLE_MS + 5_000);
  });

  it("gives up an upload that keeps moving past the overall bound", async () => {
    const h = createHarness();
    h.upstream.routes.set(`POST ${UPSTREAM_MEDIA}`, () => Response.json(STORED, { status: 201 }));
    const c = await signIn(h);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const { request } = paced(c, Number.POSITIVE_INFINITY, 30_000);
    const { res, ms } = await slowly(h, request, UPLOAD_TIMEOUT_MS + 60_000);
    expect(res?.status).toBe(503);
    expect(ms).toBeGreaterThanOrEqual(UPLOAD_TIMEOUT_MS);
    expect(ms).toBeLessThan(UPLOAD_TIMEOUT_MS + 5_000);
  });
});

describe("chat media upload", () => {
  it("streams the browser's form upstream as sent and answers the stored reference", async () => {
    const h = createHarness();
    h.upstream.routes.set(`POST ${UPSTREAM_MEDIA}`, () => Response.json(STORED, { status: 201 }));
    const c = await signIn(h);
    const res = await handle(upload(c, [["file", file("hello"), 'Báo cáo "Q4".txt']]), h.deps);
    expect(res.status).toBe(201);
    expect(res.headers.get(ACCOUNT_HEADER)).not.toBeNull();
    const text = await res.text();
    expect(JSON.parse(text)).toEqual(STORED);
    expect(text).not.toContain(SECRET);
    const [call] = h.upstream.callsTo(UPSTREAM_MEDIA);
    expect(call?.headers.get("authorization")).toBe("Bearer dfa_access_1");
    expect(call?.headers.get("cookie")).toBeNull();
    expect(call?.headers.get("origin")).toBeNull();
    expect(call?.headers.get(CSRF_HEADER)).toBeNull();
    expect(call?.headers.get("content-type")).toMatch(/^multipart\/form-data; boundary=/);
    const sent = [...(await sentForm(call)).entries()];
    expect(sent.map(([name]) => name)).toEqual(["file"]);
    const part = sent[0]?.[1] as File;
    expect(part.name).toBe('Báo cáo "Q4".txt');
    expect(part.type).toBe("text/plain");
    expect(await part.text()).toBe("hello");
  });

  it("streams a large body through in its chunks", async () => {
    const h = createHarness();
    h.upstream.routes.set(`POST ${UPSTREAM_MEDIA}`, () => Response.json(STORED, { status: 201 }));
    const c = await signIn(h);
    // 10 MiB in 64 KiB chunks: within the cap with room for the form's framing.
    const { request, pulled } = streamed(c, 160, 64 * 1024);
    const res = await handle(request, h.deps);
    expect(res.status).toBe(201);
    expect(pulled()).toBe(160);
    expect(h.upstream.callsTo(UPSTREAM_MEDIA)[0]?.bytes?.byteLength).toBe(160 * 64 * 1024);
  });

  it("stops a body that streams past the cap, whatever it declared, and answers 413", async () => {
    const h = createHarness();
    let answered = false;
    h.upstream.routes.set(`POST ${UPSTREAM_MEDIA}`, () => {
      answered = true;
      return Response.json(STORED, { status: 201 });
    });
    const c = await signIn(h);
    // No declared length; 200 chunks of 64 KiB is 12.5 MiB.
    const { request, pulled } = streamed(c, 200, 64 * 1024);
    const res = await handle(request, h.deps);
    expect(res.status).toBe(413);
    expect((await res.json()) as unknown).toMatchObject({ error: { code: "request_too_large" } });
    expect(answered).toBe(false);
    // The read stopped at the chunk that passed the cap (plus what the stream had queued).
    expect(pulled()).toBeLessThan(200);
  });

  it("asks the page to send the file again once a refused token is refreshed", async () => {
    const h = createHarness();
    let calls = 0;
    h.upstream.routes.set(`POST ${UPSTREAM_MEDIA}`, () =>
      ++calls === 1
        ? Response.json({ error: { code: "token_expired", message: "expired" } }, { status: 401 })
        : Response.json(STORED, { status: 201 }),
    );
    const c = await signIn(h);
    const first = await handle(upload(c, [["file", file("hello"), "notes.txt"]]), h.deps);
    expect(first.status).toBe(409);
    expect((await first.json()) as unknown).toMatchObject({ error: { code: "upload_retry" } });
    const again = await handle(upload(c, [["file", file("hello"), "notes.txt"]]), h.deps);
    expect(again.status).toBe(201);
    const sentWith = h.upstream.callsTo(UPSTREAM_MEDIA);
    expect(sentWith.map((x) => x.headers.get("authorization"))).toEqual(["Bearer dfa_access_1", "Bearer dfa_access_2"]);
  });

  it("refuses an upload that fails the CSRF check before its body is read", async () => {
    const h = createHarness();
    const c = await signIn(h);
    const r = upload(c, [["file", file("hello"), "notes.txt"]], { [CSRF_HEADER]: "x".repeat(43) });
    const res = await handle(r, h.deps);
    expect(res.status).toBe(403);
    expect(r.bodyUsed).toBe(false);
    expect(h.upstream.callsTo(UPSTREAM_MEDIA)).toHaveLength(0);
  });

  it("passes the server's own refusal of a form through", async () => {
    const h = createHarness();
    h.upstream.routes.set(`POST ${UPSTREAM_MEDIA}`, () =>
      Response.json({ error: { code: "invalid_request", message: "Attach exactly one file." } }, { status: 400 }),
    );
    const c = await signIn(h);
    const res = await handle(
      upload(c, [
        ["file", file("a"), "a.txt"],
        ["owner", "u_2"],
      ]),
      h.deps,
    );
    expect(res.status).toBe(400);
    expect((await res.json()) as unknown).toMatchObject({ error: { code: "invalid_request" } });
  });

  // Every reason code is passed on as the server gave it; the page decides which ones it explains.
  it.each(["macro_content", "text_encoding_unsupported", "archive_nested"])(
    "passes a refused file type through with its reason code %s",
    async (reason) => {
      const h = createHarness();
      h.upstream.routes.set(`POST ${UPSTREAM_MEDIA}`, () =>
        Response.json(
          {
            error: {
              code: "media_type_refused",
              message: "This file type is not allowed.",
              details: { reason },
            },
          },
          { status: 415 },
        ),
      );
      const c = await signIn(h);
      const res = await handle(upload(c, [["file", file("a"), "run.exe"]]), h.deps);
      expect(res.status).toBe(415);
      expect((await res.json()) as unknown).toMatchObject({
        error: { code: "media_type_refused", details: { reason } },
      });
    },
  );

  it("refuses a body that is not a form, or declares more than the cap, before reading it", async () => {
    const h = createHarness();
    const c = await signIn(h);
    const json = await handle(postJson(MEDIA, { file: "x" }, c), h.deps);
    expect(json.status).toBe(415);
    const big = upload(c, [["file", file("a"), "a.txt"]], { "content-length": String(10 * 1024 * 1024 + 16 * 1024 + 1) });
    const declared = await handle(big, h.deps);
    expect(declared.status).toBe(413);
    expect(big.bodyUsed).toBe(false);
    const get = await handle(req(MEDIA, { cookies: cookies(c) }), h.deps);
    expect(get.status).toBe(405);
    expect(h.upstream.callsTo(UPSTREAM_MEDIA)).toHaveLength(0);
  });
});

describe("the files of a chat turn", () => {
  const turn = (media: unknown) => ({ agent_key: "super-agent", message: "Read this", session_key: "k", media });

  it("passes up to 10 references through", async () => {
    const h = createHarness();
    h.upstream.routes.set(
      `POST ${UPSTREAM_STREAM}`,
      () => new Response("event: chat.started\ndata: {}\n\n", { headers: { "content-type": "text/event-stream" } }),
    );
    const c = await signIn(h);
    const res = await handle(postJson(STREAM, turn(Array(10).fill(STORED)), c), h.deps);
    expect(res.status).toBe(200);
    expect(h.upstream.callsTo(UPSTREAM_STREAM)[0]?.body).toEqual(turn(Array(10).fill(STORED)));
  });

  it.each<[string, unknown]>([
    ["an empty list", []],
    ["eleven files", Array(11).fill(STORED)],
    ["a reference with another key", [{ ...STORED, owner: "u_2" }]],
    ["a reference without a path", [{ filename: "a.txt" }]],
    ["a path past 1024 characters", [{ ...STORED, path: "p".repeat(1025) }]],
    ["a name with a line break", [{ ...STORED, filename: "a\nb.txt" }]],
    ["a type past 127 characters", [{ ...STORED, mime_type: "t".repeat(128) }]],
    ["a list that is not one", { ...STORED }],
  ])("refuses %s", async (_label, media) => {
    const h = createHarness();
    const c = await signIn(h);
    const res = await handle(postJson(STREAM, turn(media), c), h.deps);
    expect(res.status).toBe(400);
    expect(h.upstream.callsTo(UPSTREAM_STREAM)).toHaveLength(0);
  });

  it("passes a turn refused for a file's type through with its reason code", async () => {
    const h = createHarness();
    h.upstream.routes.set(`POST ${UPSTREAM_STREAM}`, () =>
      Response.json(
        {
          error: {
            code: "media_type_refused",
            message: "This file is not UTF-8 text.",
            details: { reason: "text_encoding_unsupported" },
          },
        },
        { status: 415 },
      ),
    );
    const c = await signIn(h);
    const res = await handle(postJson(STREAM, turn([STORED]), c), h.deps);
    expect(res.status).toBe(415);
    expect((await res.json()) as unknown).toMatchObject({
      error: { code: "media_type_refused", details: { reason: "text_encoding_unsupported" } },
    });
  });

  it("refuses files without words", async () => {
    const h = createHarness();
    const c = await signIn(h);
    const res = await handle(postJson(STREAM, { ...turn([STORED]), message: "" }, c), h.deps);
    expect(res.status).toBe(400);
  });
});
