import { MAX_FILE_BYTES } from "@dewee/core/chat-file";
import { describe, expect, it } from "vitest";
import { ACCOUNT_HEADER } from "./account-header";
import { FILE_CSP, handle } from "./handler";
import { CSRF_COOKIE, CSRF_HEADER, LOGIN_COOKIE, SESSION_COOKIE } from "./http";
import { APP, cookieValue, createHarness, type Harness, SECRET } from "./test-harness";

const ACCOUNT = "u_1";
const OPEN = "/bff/api/workspaces/ws_1/chat/files/open";
const UPSTREAM_OPEN = "/api/client/v1/workspaces/ws_1/chat/files/open";
const KEY = "agent:helper:app:direct:u_1";
const PATH = "/v1/files/app/u_1/report.pdf";

type Cookies = { session: string; csrf: string };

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

const open = (c: Cookies, body: unknown, headers: Record<string, string> = {}) =>
  req(OPEN, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      origin: APP,
      [CSRF_HEADER]: c.csrf,
      [ACCOUNT_HEADER]: ACCOUNT,
      "sec-fetch-site": "same-origin",
      ...headers,
    },
    body: typeof body === "string" ? body : JSON.stringify(body),
    cookies: { [SESSION_COOKIE]: c.session, [CSRF_COOKIE]: c.csrf },
  });

/** A file answer as the upstream sends it, with whatever headers a test adds. */
const fileAnswer = (bytes: BodyInit, headers: Record<string, string>, status = 200) => new Response(bytes, { status, headers });

async function opened(h: Harness, answer: () => Response): Promise<Response> {
  h.upstream.routes.set(`POST ${UPSTREAM_OPEN}`, answer);
  const c = await signIn(h);
  return handle(open(c, { session_key: KEY, path: PATH }), h.deps);
}

describe("chat file open: what the page may send", () => {
  it("forwards exactly the session key and the path, with the bearer and nothing of the browser's", async () => {
    const h = createHarness();
    const res = await opened(h, () =>
      fileAnswer("%PDF-1.7", { "content-type": "application/pdf", "content-disposition": 'attachment; filename="report.pdf"' }),
    );
    expect(res.status).toBe(200);
    const [call] = h.upstream.callsTo(UPSTREAM_OPEN);
    expect(call?.body).toEqual({ session_key: KEY, path: PATH });
    expect(call?.headers.get("authorization")).toBe("Bearer dfa_access_1");
    expect(call?.headers.get("cookie")).toBeNull();
    expect(call?.headers.get("origin")).toBeNull();
    expect(call?.headers.get(CSRF_HEADER)).toBeNull();
    expect(call?.redirect).toBe("manual");
  });

  it.each([
    ["an unknown key", { session_key: KEY, path: PATH, extra: 1 }],
    ["no session key", { path: PATH }],
    ["no path", { session_key: KEY }],
    ["an absolute URL", { session_key: KEY, path: `https://issuer.example${PATH}` }],
    ["a path with a query", { session_key: KEY, path: `${PATH}?ft=abc` }],
    ["a dot-dot path", { session_key: KEY, path: "/v1/files/app/../x" }],
    ["an encoded slash", { session_key: KEY, path: "/v1/files/app%2Fx" }],
    ["another route", { session_key: KEY, path: "/v1/media/app/x.png" }],
    ["a bad session key", { session_key: "a/b", path: PATH }],
    ["a list", [KEY, PATH]],
  ])("refuses %s with 400 and calls nothing upstream", async (_, body) => {
    const h = createHarness();
    h.upstream.routes.set(`POST ${UPSTREAM_OPEN}`, () => fileAnswer("x", { "content-type": "text/plain" }));
    const c = await signIn(h);
    const res = await handle(open(c, body), h.deps);
    expect(res.status).toBe(400);
    expect(h.upstream.callsTo(UPSTREAM_OPEN)).toHaveLength(0);
  });

  it("refuses a query on the route, a GET and a body that is not JSON", async () => {
    const h = createHarness();
    const c = await signIn(h);
    const withQuery = req(`${OPEN}?path=${encodeURIComponent(PATH)}`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: APP, [CSRF_HEADER]: c.csrf, [ACCOUNT_HEADER]: ACCOUNT },
      body: JSON.stringify({ session_key: KEY, path: PATH }),
      cookies: { [SESSION_COOKIE]: c.session, [CSRF_COOKIE]: c.csrf },
    });
    expect((await handle(withQuery, h.deps)).status).toBe(400);
    const get = req(OPEN, { cookies: { [SESSION_COOKIE]: c.session, [CSRF_COOKIE]: c.csrf } });
    expect((await handle(get, h.deps)).status).toBe(405);
    expect((await handle(open(c, "{", {}), h.deps)).status).toBe(400);
    expect((await handle(open(c, { session_key: KEY, path: PATH }, { "content-type": "text/plain" }), h.deps)).status).toBe(415);
    expect(h.upstream.callsTo(UPSTREAM_OPEN)).toHaveLength(0);
  });

  it("requires the CSRF token and the page's own origin", async () => {
    const h = createHarness();
    const c = await signIn(h);
    const noToken = await handle(open(c, { session_key: KEY, path: PATH }, { [CSRF_HEADER]: "" }), h.deps);
    expect(noToken.status).toBe(403);
    expect(((await noToken.json()) as { error: { code: string } }).error.code).toBe("csrf_failed");
    const otherSite = await handle(
      open(c, { session_key: KEY, path: PATH }, { origin: "https://evil.example", "sec-fetch-site": "cross-site" }),
      h.deps,
    );
    expect(otherSite.status).toBe(403);
    expect(h.upstream.callsTo(UPSTREAM_OPEN)).toHaveLength(0);
  });
});

describe("chat file open: what the page gets", () => {
  it("passes a passive file on with only the headers the BFF builds", async () => {
    const h = createHarness();
    const res = await opened(h, () =>
      fileAnswer("%PDF-1.7", {
        "content-type": "application/pdf",
        "content-disposition": 'inline; filename="report.pdf"',
        "set-cookie": "upstream=1",
        "x-upstream-secret": SECRET,
        "access-control-allow-origin": "*",
        "content-security-policy": "default-src *",
        link: "<https://evil.example>; rel=preload",
      }),
    );
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("%PDF-1.7");
    expect(res.headers.get("content-type")).toBe("application/pdf");
    expect(res.headers.get("content-disposition")).toBe(`attachment; filename="report.pdf"; filename*=UTF-8''report.pdf`);
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    // The app's own policy, and the file's as a second one: both apply.
    const policy = res.headers.get("content-security-policy") ?? "";
    expect(policy.endsWith(`, ${FILE_CSP}`)).toBe(true);
    expect(policy).not.toContain("default-src *");
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get(ACCOUNT_HEADER)).not.toBeNull();
    for (const name of ["set-cookie", "x-upstream-secret", "access-control-allow-origin", "link", "content-length"])
      expect(res.headers.get(name)).toBeNull();
    expect([...res.headers.values()].join("\n")).not.toContain(SECRET);
  });

  it.each(["text/html; charset=utf-8", "image/svg+xml", "application/xhtml+xml", "text/javascript", "application/x-msdownload"])(
    "serves %s as bytes to save",
    async (type) => {
      const h = createHarness();
      const res = await opened(h, () => fileAnswer("<script>alert(1)</script>", { "content-type": type }));
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toBe("application/octet-stream");
      expect(res.headers.get("content-disposition")).toMatch(/^attachment; /);
    },
  );

  it("names the file safely whatever the upstream's disposition says", async () => {
    const h = createHarness();
    const res = await opened(h, () =>
      fileAnswer("x", {
        "content-type": "text/plain",
        "content-disposition": `attachment; filename="../../gnp.exe";filename*=UTF-8''..%2F..%2F%E2%80%AEgnp.exe`,
      }),
    );
    const disposition = res.headers.get("content-disposition") ?? "";
    expect(disposition).toBe(`attachment; filename="gnp.exe"; filename*=UTF-8''gnp.exe`);
    expect(res.headers.get("content-type")).toBe("text/plain; charset=utf-8");
  });

  /** A cap a test can stream past in a few small chunks; the real one is `MAX_FILE_BYTES`. */
  const CAP = 1024;

  it("relays up to MAX_FILE_BYTES unless a test sets a smaller cap", async () => {
    const h = createHarness();
    expect(h.deps.maxFileBytes).toBeUndefined();
    const res = await opened(h, () =>
      fileAnswer(new ReadableStream({ pull: (c) => c.close() }), {
        "content-type": "application/pdf",
        "content-length": String(MAX_FILE_BYTES + 1),
      }),
    );
    expect(res.status).toBe(413);
  });

  it("refuses a declared length past the cap without passing the file on", async () => {
    const h = createHarness();
    h.deps.maxFileBytes = CAP;
    const res = await opened(h, () =>
      fileAnswer(new ReadableStream({ pull: (c) => c.close() }), {
        "content-type": "application/pdf",
        "content-length": String(CAP + 1),
      }),
    );
    expect(res.status).toBe(413);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe("file_too_large");
    // Exactly the cap is a file.
    const h2 = createHarness();
    h2.deps.maxFileBytes = CAP;
    const full = await opened(h2, () =>
      fileAnswer(new Uint8Array(CAP), { "content-type": "application/pdf", "content-length": String(CAP) }),
    );
    expect(full.status).toBe(200);
    expect((await full.arrayBuffer()).byteLength).toBe(CAP);
  });

  it("stops a file that streams past the cap, whatever it declared", async () => {
    const h = createHarness();
    h.deps.maxFileBytes = CAP;
    const chunk = new Uint8Array(256);
    let sent = 0;
    const res = await opened(h, () =>
      fileAnswer(
        new ReadableStream<Uint8Array>({
          pull(c) {
            // Ends well past the cap: only the relay's own count can stop it.
            if (sent >= 8 * CAP) return c.close();
            sent += chunk.byteLength;
            c.enqueue(chunk);
          },
        }),
        { "content-type": "application/octet-stream" },
      ),
    );
    expect(res.status).toBe(200);
    const read = await res.arrayBuffer().then(
      (body) => body.byteLength,
      () => "stopped",
    );
    expect(read).toBe("stopped");
  });

  it("passes on exactly the cap before failing, so the page can tell a file cut off for its size", async () => {
    const h = createHarness();
    h.deps.maxFileBytes = CAP;
    // 300 does not divide the cap: the chunk that crosses it is cut at the cap.
    const chunk = new Uint8Array(300);
    let sent = 0;
    const res = await opened(h, () =>
      fileAnswer(
        new ReadableStream<Uint8Array>({
          pull(c) {
            if (sent >= 8 * CAP) return c.close();
            sent += chunk.byteLength;
            c.enqueue(chunk);
          },
        }),
        { "content-type": "application/octet-stream" },
      ),
    );
    const reader = (res.body as ReadableStream<Uint8Array>).getReader();
    let got = 0;
    const failed = await (async () => {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) return false;
        got += value.byteLength;
      }
    })().catch(() => true);
    expect(failed).toBe(true);
    expect(got).toBe(CAP);
  });

  it("fails a file whose last chunk crosses the cap and then ends, rather than pass it on cut short", async () => {
    const h = createHarness();
    h.deps.maxFileBytes = CAP;
    const res = await opened(h, () => fileAnswer(new Uint8Array(CAP + 1), { "content-type": "application/octet-stream" }));
    const read = await res.arrayBuffer().then(
      (body) => body.byteLength,
      () => "stopped",
    );
    expect(read).toBe("stopped");
  });

  it("refuses a redirect and a success that is not 200", async () => {
    const h = createHarness();
    const moved = await opened(h, () => new Response(null, { status: 302, headers: { location: "https://evil.example/x" } }));
    expect(moved.status).toBe(502);
    expect(moved.headers.get("location")).toBeNull();
    const h2 = createHarness();
    const partial = await opened(h2, () => fileAnswer("x", { "content-type": "text/plain" }, 206));
    expect(partial.status).toBe(502);
  });

  it.each([
    [403, "file_forbidden"],
    [404, "file_not_found"],
    [404, "not_found"],
    [413, "file_too_large"],
    [429, "rate_limited"],
  ])("relays a %i %s as the server's own refusal", async (status, code) => {
    const h = createHarness();
    const res = await opened(h, () =>
      Response.json({ error: { code, message: "refused" } }, { status, headers: status === 429 ? { "retry-after": "7" } : {} }),
    );
    expect(res.status).toBe(status);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe(code);
    if (status === 429) expect(res.headers.get("retry-after")).toBe("7");
  });

  it("hides an upstream failure's body", async () => {
    const h = createHarness();
    const res = await opened(h, () => new Response(`trace ${SECRET}`, { status: 503, headers: { "content-type": "text/plain" } }));
    expect(res.status).toBe(503);
    expect(await res.text()).not.toContain(SECRET);
  });
});
