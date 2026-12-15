// @vitest-environment jsdom
import { fileOpenFailure, MAX_FILE_BYTES, NoAnswerError, type OpenedFile, RpcError } from "@dewee/core";
import { ACCOUNT_HEADER, accountHeaderValue } from "@dewee/web-worker/account-header";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createAgentFileOpener, FILE_URL_LIFETIME_MS, type FileOpenerEnv } from "./agent-file-opener";
import { BffClient } from "./bff/bff-client";
import { BffTransport } from "./bff/bff-transport";

const REQUEST = {
  workspaceId: "ws_1",
  sessionKey: "agent:helper:app:direct:u_1",
  path: "/v1/files/app/u_1/report.pdf",
  label: "report.pdf",
};

/** A stand-in for the placeholder tab the opener opens at the click. */
function fakeTab() {
  return {
    opener: {} as unknown,
    closed: false,
    location: { href: "about:blank" },
    close: vi.fn(function (this: { closed: boolean }) {
      this.closed = true;
    }),
  };
}

function harness(answer: () => Promise<OpenedFile>, tab: ReturnType<typeof fakeTab> | null = fakeTab()) {
  const timers: { run: () => void; ms: number }[] = [];
  const clicks: { href: string; download: string }[] = [];
  const env: FileOpenerEnv = {
    open: vi.fn(() => tab as unknown as Window),
    document,
    createObjectURL: vi.fn(() => "blob:https://chat.example/1"),
    revokeObjectURL: vi.fn(),
    setTimeout: (run, ms) => timers.push({ run, ms }),
  };
  const request = vi.fn(answer);
  const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) {
    clicks.push({ href: this.href, download: this.download });
  });
  const open = createAgentFileOpener({ request: request as never }, env);
  return { open, env, tab, timers, clicks, request, click };
}

const file = (mimeType: string, filename = "report.pdf"): OpenedFile => ({ blob: new Blob(["x"], { type: mimeType }), filename, mimeType });

afterEach(() => vi.restoreAllMocks());

describe("opening an agent's file on the web", () => {
  it("opens the tab at the click, before the file is read, and cuts it off from the page", async () => {
    let resolve!: (f: OpenedFile) => void;
    const h = harness(() => new Promise((r) => (resolve = r)));
    const pending = h.open(REQUEST);
    expect(h.env.open).toHaveBeenCalledWith("about:blank", "_blank");
    expect(h.tab?.opener).toBeNull();
    expect(h.request).toHaveBeenCalledWith("chat.file.open", { workspaceId: "ws_1", sessionKey: REQUEST.sessionKey, path: REQUEST.path });
    resolve(file("application/pdf"));
    expect(await pending).toEqual({ outcome: "opened" });
  });

  it("shows a passive file in that tab from an object URL that is revoked a minute later", async () => {
    const h = harness(async () => file("image/png", "chart.png"));
    expect(await h.open(REQUEST)).toEqual({ outcome: "opened" });
    expect(h.tab?.location.href).toBe("blob:https://chat.example/1");
    expect(h.tab?.close).not.toHaveBeenCalled();
    expect(h.clicks).toEqual([]);
    expect(h.timers.map((t) => t.ms)).toEqual([FILE_URL_LIFETIME_MS]);
    expect(h.env.revokeObjectURL).not.toHaveBeenCalled();
    h.timers[0]?.run();
    expect(h.env.revokeObjectURL).toHaveBeenCalledWith("blob:https://chat.example/1");
  });

  it("shows Markdown and CSV in the tab as plain text, which browsers would otherwise download", async () => {
    for (const [mimeType, filename] of [
      ["text/markdown; charset=utf-8", "notes.md"],
      ["text/csv; charset=utf-8", "rows.csv"],
    ] as const) {
      const h = harness(async () => file(mimeType, filename));
      expect(await h.open(REQUEST)).toEqual({ outcome: "opened" });
      const shown = vi.mocked(h.env.createObjectURL).mock.calls[0]?.[0];
      expect(shown?.type).toBe("text/plain; charset=utf-8");
      expect(await shown?.text()).toBe("x");
      expect(h.clicks).toEqual([]);
    }
    // An image keeps its own type.
    const image = harness(async () => file("image/png", "chart.png"));
    await image.open(REQUEST);
    expect(vi.mocked(image.env.createObjectURL).mock.calls[0]?.[0].type).toBe("image/png");
  });

  it("downloads anything else under its name, closing the tab, and leaves no anchor behind", async () => {
    const h = harness(async () => file("application/octet-stream", "page.html"));
    expect(await h.open(REQUEST)).toEqual({ outcome: "downloaded", filename: "page.html" });
    expect(h.tab?.close).toHaveBeenCalled();
    expect(h.tab?.location.href).toBe("about:blank");
    expect(h.clicks).toEqual([{ href: "blob:https://chat.example/1", download: "page.html" }]);
    expect(document.querySelectorAll("a").length).toBe(0);
    h.timers[0]?.run();
    expect(h.env.revokeObjectURL).toHaveBeenCalledWith("blob:https://chat.example/1");
  });

  it("downloads a passive file too when the browser opened no tab", async () => {
    const h = harness(async () => file("application/pdf"), null);
    expect(await h.open(REQUEST)).toEqual({ outcome: "downloaded", filename: "report.pdf" });
    expect(h.clicks).toHaveLength(1);
  });

  it("closes the tab and passes the error on when the open fails", async () => {
    const refused = new RpcError({ code: "NOT_FOUND", message: "", details: { relayCode: "file_not_found" } });
    const h = harness(async () => {
      throw refused;
    });
    await expect(h.open(REQUEST)).rejects.toBe(refused);
    expect(h.tab?.close).toHaveBeenCalled();
    expect(h.env.createObjectURL).not.toHaveBeenCalled();
    const offline = harness(async () => {
      throw new NoAnswerError({ code: "UNAVAILABLE", message: "" });
    });
    await expect(offline.open(REQUEST)).rejects.toBeInstanceOf(NoAnswerError);
    expect(offline.tab?.close).toHaveBeenCalled();
  });
});

const CSRF = "c".repeat(43);
const SESSION = {
  signIn: "available",
  issuer: "https://issuer.example",
  session: { user: { id: "u_1", email: "", displayName: "An" }, expiresAt: "2026-12-31T00:00:00.000Z" },
  csrfToken: CSRF,
};
const OPEN = "/bff/api/workspaces/ws_1/chat/files/open";

async function transportWith(answer: (init: RequestInit) => Response, workspace = "ws_1") {
  const calls: { path: string; init: RequestInit }[] = [];
  const fetch = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const path = String(input);
    calls.push({ path, init });
    if (path === "/bff/session") return Response.json(SESSION);
    const res = answer(init);
    res.headers.set(ACCOUNT_HEADER, accountHeaderValue("u_1"));
    return res;
  }) as typeof globalThis.fetch;
  const client = new BffClient({ fetch, onSessionEnded: vi.fn() });
  await client.session();
  const transport = new BffTransport(client, { workspaceId: () => workspace, getSession: () => ({ status: "signed-in" }) });
  return { transport, calls: () => calls.filter((c) => c.path !== "/bff/session") };
}

describe("chat.file.open over the BFF", () => {
  it("posts the conversation and the path with the CSRF token, and reads the file and its served name and type", async () => {
    const { transport, calls } = await transportWith(
      () =>
        new Response("%PDF", {
          headers: {
            "content-type": "application/pdf",
            "content-disposition": `attachment; filename="r.pdf"; filename*=UTF-8''b%C3%A1o.pdf`,
          },
        }),
    );
    const opened = await transport.request<OpenedFile>("chat.file.open", REQUEST);
    expect(opened.filename).toBe("báo.pdf");
    expect(opened.mimeType).toBe("application/pdf");
    expect(opened.blob.type).toBe("application/pdf");
    expect(await opened.blob.text()).toBe("%PDF");
    const [call] = calls();
    expect(call?.path).toBe(OPEN);
    expect(call?.init.method).toBe("POST");
    expect(JSON.parse(String(call?.init.body))).toEqual({ session_key: REQUEST.sessionKey, path: REQUEST.path });
    expect((call?.init.headers as Record<string, string> | undefined)?.["x-dewee-csrf"]).toBe(CSRF);
  });

  it("serves whatever the answer names that is not passive as bytes, named after the path when it gives no name", async () => {
    const { transport } = await transportWith(() => new Response("<script>", { headers: { "content-type": "text/html" } }));
    const opened = await transport.request<OpenedFile>("chat.file.open", REQUEST);
    expect(opened.mimeType).toBe("application/octet-stream");
    expect(opened.blob.type).toBe("application/octet-stream");
    expect(opened.filename).toBe("report.pdf");
  });

  it.each([
    [403, "file_forbidden", "PERMISSION_DENIED"],
    [404, "file_not_found", "NOT_FOUND"],
    [404, "not_found", "NOT_FOUND"],
    [413, "file_too_large", "REQUEST_TOO_LARGE"],
    [429, "rate_limited", "RATE_LIMITED"],
  ])("maps a %i %s to %s with the relay code kept", async (status, code, rpc) => {
    const { transport } = await transportWith(() => Response.json({ error: { code, message: "" } }, { status }));
    await expect(transport.request("chat.file.open", REQUEST)).rejects.toMatchObject({ code: rpc, details: { relayCode: code } });
  });

  /** A body of `total` bytes in 1 MiB chunks that then fails, as the BFF cuts a file off or a connection drops. */
  const cutOff = (total: number, fail = true) => {
    const chunk = new Uint8Array(1024 * 1024);
    let sent = 0;
    return new ReadableStream<Uint8Array>({
      pull(c) {
        if (sent >= total) return fail ? c.error(new TypeError("network error")) : c.close();
        const part = chunk.subarray(0, Math.min(chunk.byteLength, total - sent));
        sent += part.byteLength;
        c.enqueue(part);
      },
    });
  };

  it("reads a file the BFF cut off at the cap as too large, not as a lost connection", async () => {
    const { transport } = await transportWith(
      () => new Response(cutOff(MAX_FILE_BYTES), { headers: { "content-type": "application/pdf" } }),
    );
    const error = await transport.request("chat.file.open", REQUEST).catch((e: unknown) => e);
    expect(error).toMatchObject({ code: "REQUEST_TOO_LARGE", details: { relayCode: "file_too_large" } });
    expect(error).not.toBeInstanceOf(NoAnswerError);
    expect(fileOpenFailure(error)).toBe("too-large");
  });

  it("stops reading a file past the cap itself, whatever the answer declared", async () => {
    const { transport } = await transportWith(
      () => new Response(cutOff(MAX_FILE_BYTES + 1, false), { headers: { "content-type": "application/pdf" } }),
    );
    const error = await transport.request("chat.file.open", REQUEST).catch((e: unknown) => e);
    expect(fileOpenFailure(error)).toBe("too-large");
  });

  it("reads a download that fails before the cap as a lost connection, which offers Try again", async () => {
    const { transport } = await transportWith(
      () => new Response(cutOff(3 * 1024 * 1024), { headers: { "content-type": "application/pdf" } }),
    );
    const error = await transport.request("chat.file.open", REQUEST).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(NoAnswerError);
    expect(fileOpenFailure(error)).toBe("offline");
  });

  it("opens a file of exactly the cap", async () => {
    const { transport } = await transportWith(
      () => new Response(cutOff(MAX_FILE_BYTES, false), { headers: { "content-type": "application/pdf" } }),
    );
    const opened = await transport.request<OpenedFile>("chat.file.open", REQUEST);
    expect(opened.blob.size).toBe(MAX_FILE_BYTES);
  });

  it("refuses a path that is not an agent file path, and a click from another workspace, before any request", async () => {
    const { transport, calls } = await transportWith(() => new Response("x"));
    await expect(transport.request("chat.file.open", { ...REQUEST, path: "/v1/files/a/../b" })).rejects.toMatchObject({
      code: "INVALID_REQUEST",
    });
    await expect(transport.request("chat.file.open", { ...REQUEST, path: "https://x.example/v1/files/a" })).rejects.toMatchObject({
      code: "INVALID_REQUEST",
    });
    await expect(transport.request("chat.file.open", { ...REQUEST, workspaceId: "ws_2" })).rejects.toMatchObject({
      code: "INVALID_REQUEST",
      details: { relayCode: "file_other_workspace" },
    });
    expect(calls()).toEqual([]);
  });
});
