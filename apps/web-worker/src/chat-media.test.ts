import { describe, expect, it } from "vitest";
import { ACCOUNT_HEADER } from "./account-header";
import { handle } from "./handler";
import { CSRF_COOKIE, CSRF_HEADER, LOGIN_COOKIE, SESSION_COOKIE } from "./http";
import { APP, cookieValue, createHarness, type Harness, SECRET } from "./test-harness";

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

describe("chat media upload", () => {
  it("sends a rebuilt form with the one file and answers the stored reference", async () => {
    const h = createHarness();
    h.upstream.routes.set(`POST ${UPSTREAM_MEDIA}`, () => Response.json(STORED, { status: 201 }));
    const c = await signIn(h);
    const res = await handle(upload(c, [["file", file("hello"), "notes.txt"]]), h.deps);
    expect(res.status).toBe(201);
    expect(res.headers.get(ACCOUNT_HEADER)).not.toBeNull();
    const text = await res.text();
    expect(JSON.parse(text)).toEqual(STORED);
    expect(text).not.toContain(SECRET);
    const [call] = h.upstream.callsTo(UPSTREAM_MEDIA);
    expect(call?.headers.get("authorization")).toBe("Bearer dfa_access_1");
    expect(call?.headers.get("cookie")).toBeNull();
    expect(call?.headers.get("origin")).toBeNull();
    const sent = [...(call?.form?.entries() ?? [])];
    expect(sent.map(([name]) => name)).toEqual(["file"]);
    const part = sent[0]?.[1] as File;
    expect(part.name).toBe("notes.txt");
    expect(part.type).toBe("text/plain");
    expect(await part.text()).toBe("hello");
  });

  it("sends the same form again once a refused token is refreshed", async () => {
    const h = createHarness();
    let calls = 0;
    h.upstream.routes.set(`POST ${UPSTREAM_MEDIA}`, () =>
      ++calls === 1
        ? Response.json({ error: { code: "token_expired", message: "expired" } }, { status: 401 })
        : Response.json(STORED, { status: 201 }),
    );
    const c = await signIn(h);
    const res = await handle(upload(c, [["file", file("hello"), "notes.txt"]]), h.deps);
    expect(res.status).toBe(201);
    const forms = h.upstream.callsTo(UPSTREAM_MEDIA).map((x) => x.form);
    expect(forms).toHaveLength(2);
    expect(await (forms[1]?.get("file") as File | undefined)?.text()).toBe("hello");
  });

  it("names an unknown or malformed type as plain bytes; the server detects it from the name", async () => {
    const h = createHarness();
    h.upstream.routes.set(`POST ${UPSTREAM_MEDIA}`, () => Response.json(STORED, { status: 201 }));
    const c = await signIn(h);
    await handle(upload(c, [["file", file("a", "text/html; x=<script>"), "a.html"]]), h.deps);
    const part = h.upstream.callsTo(UPSTREAM_MEDIA)[0]?.form?.get("file") as File;
    expect(part.type).toBe("application/octet-stream");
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

  it.each<[string, Part[], number]>([
    ["no file", [], 400],
    [
      "two files",
      [
        ["file", file("a"), "a.txt"],
        ["file", file("b"), "b.txt"],
      ],
      400,
    ],
    ["a text field instead of a file", [["file", "hello"]], 400],
    [
      "another field beside the file",
      [
        ["file", file("a"), "a.txt"],
        ["owner", "u_2"],
      ],
      400,
    ],
    ["an empty file", [["file", file(""), "a.txt"]], 400],
    ["a name with a control character", [["file", file("a"), "a\u0007.txt"]], 400],
    ["a file past 10 MB", [["file", new Blob([new Uint8Array(10 * 1024 * 1024 + 1)]), "big.bin"]], 413],
  ])("refuses %s, sending nothing", async (_label, parts, status) => {
    const h = createHarness();
    const c = await signIn(h);
    const res = await handle(upload(c, parts), h.deps);
    expect(res.status).toBe(status);
    expect(h.upstream.callsTo(UPSTREAM_MEDIA)).toHaveLength(0);
  });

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

  it("refuses files without words", async () => {
    const h = createHarness();
    const c = await signIn(h);
    const res = await handle(postJson(STREAM, { ...turn([STORED]), message: "" }, c), h.deps);
    expect(res.status).toBe(400);
  });
});
