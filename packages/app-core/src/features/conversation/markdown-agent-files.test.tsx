// @vitest-environment jsdom
import {
  type CapabilityMap,
  createCapabilities,
  createFixtureTransport,
  createPreferences,
  memoryStorage,
  NoAnswerError,
  RpcError,
} from "@dewee/core";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type AgentFileOutcome, type AgentFileRequest, RuntimeProvider } from "../../runtime";
import { useSession } from "../../shell/session";
import { type SignInAdapter, SignInAdapterProvider, type SignInSession } from "../start/sign-in-adapter";
import { AgentFileOpening, MarkdownText, serverFilePath, useAgentFileScope } from "./markdown-text";

const PATH = "/v1/files/app/u_1/reports/q3%20final.pdf";
const KEY = "agent:helper:app:direct:u_1";
const SCOPE = { workspaceId: "ws_1", sessionKey: KEY };

type Opener = (r: AgentFileRequest) => Promise<AgentFileOutcome>;

function runtimeWith(
  openAgentFile: Opener | undefined,
  locale: "en" | "vi" = "en",
  caps: CapabilityMap = { chat: "live", "agent-files": "live" },
) {
  return {
    platform: "web" as const,
    demo: false,
    transport: createFixtureTransport({}),
    capabilities: createCapabilities(caps),
    preferences: createPreferences(memoryStorage(), locale),
    openExternal: vi.fn(),
    openAgentFile,
  };
}

function show(text: string, opts: { open?: Opener; fromAgent?: boolean; scope?: typeof SCOPE | null; locale?: "en" | "vi" } = {}) {
  const open = opts.open ?? vi.fn<Opener>(async () => ({ outcome: "opened" }));
  const view = render(
    <RuntimeProvider runtime={runtimeWith(open, opts.locale)}>
      <AgentFileOpening.Provider value={opts.scope === undefined ? SCOPE : opts.scope}>
        <MarkdownText text={text} names={[]} fromAgent={opts.fromAgent ?? true} />
      </AgentFileOpening.Provider>
    </RuntimeProvider>,
  );
  return { ...view, open };
}

const GW = "https://gw.example";

/** A host's sign-in adapter signed in to `origin`. */
function signedInTo(origin: string): SignInAdapter {
  const session = {
    status: "signed-in",
    account: { id: "acct", user: { id: "u1", name: "Lan" }, workspace: null, server: "self-hosted", where: "gw.example", origin },
  } as SignInSession;
  return { getSession: () => session, subscribe: () => () => {} } as unknown as SignInAdapter;
}

/** `text` as an agent's message, with opening on, in a host signed in to `origin`. */
function showSignedIn(text: string, origin = GW) {
  const open = vi.fn<Opener>(async () => ({ outcome: "opened" }));
  const runtime = runtimeWith(open);
  const view = render(
    <RuntimeProvider runtime={runtime}>
      <SignInAdapterProvider adapter={signedInTo(origin)}>
        <AgentFileOpening.Provider value={SCOPE}>
          <MarkdownText text={text} names={[]} fromAgent />
        </AgentFileOpening.Provider>
      </SignInAdapterProvider>
    </RuntimeProvider>,
  );
  return { ...view, open, openExternal: runtime.openExternal };
}

/** Every attribute value in the rendered tree, and its text. */
function everything(container: HTMLElement): string {
  const attrs = [...container.querySelectorAll("*")].flatMap((el) => [...el.attributes].map((a) => `${a.name}=${a.value}`));
  return `${attrs.join("\n")}\n${container.textContent}`;
}

afterEach(cleanup);

describe("agent file links", () => {
  it("makes an agent's relative file link a button that opens the exact path, labelled by the link text", async () => {
    const { container, open } = show(`The report is [Q3 report](${PATH}).`);
    const button = screen.getByRole("button", { name: "Open Q3 report" });
    expect(button.getAttribute("type")).toBe("button");
    expect(container.querySelector("a")).toBeNull();
    await act(async () => fireEvent.click(button));
    expect(open).toHaveBeenCalledWith({ ...SCOPE, path: PATH, label: "Q3 report" });
  });

  it("names a bare path or an unlabelled link by the file's base name, and never shows the path", () => {
    const { container } = show(`Saved to ${PATH}. Also [](/v1/files/app/u_1/chart.png)`);
    expect(screen.getByRole("button", { name: "Open q3 final.pdf" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Open chart.png" })).toBeTruthy();
    // The sentence's full stop stays the sentence's.
    expect(container.textContent).toContain("q3 final.pdf. Also");
    const all = everything(container);
    expect(all).not.toContain("/v1/files");
    expect(all).not.toContain("ft=");
  });

  it("names a link labelled by a path, its own or another file's, by the base name of what it opens", async () => {
    const { container, open } = show(`See [${PATH}](${PATH}) and [ /v1/files/app/u_1/other.csv ](/v1/files/app/u_1/chart.png).`);
    expect(screen.getByRole("button", { name: "Open q3 final.pdf" })).toBeTruthy();
    const chart = screen.getByRole("button", { name: "Open chart.png" });
    expect(everything(container)).not.toContain("/v1/files");
    await act(async () => fireEvent.click(chart));
    expect(open).toHaveBeenCalledWith({ ...SCOPE, path: "/v1/files/app/u_1/chart.png", label: "chart.png" });
  });

  it("opens on a middle click too, and only once while one is opening", async () => {
    let finish!: (o: AgentFileOutcome) => void;
    const open = vi.fn<Opener>(() => new Promise((r) => (finish = r)));
    show(`[the file](${PATH})`, { open });
    const button = screen.getByRole("button", { name: "Open the file" });
    act(() => {
      fireEvent(button, new MouseEvent("auxclick", { bubbles: true, button: 1 }));
    });
    expect(open).toHaveBeenCalledTimes(1);
    expect(button.getAttribute("aria-busy")).toBe("true");
    expect(screen.getByRole("status").textContent).toBe("Opening file…");
    fireEvent.click(button);
    expect(open).toHaveBeenCalledTimes(1);
    await act(async () => finish({ outcome: "opened" }));
    expect(button.getAttribute("aria-busy")).toBeNull();
    expect(screen.getByRole("status").textContent).toBe("");
  });

  it("strips a file token the text holds before anything is shown, and opens the bare path", async () => {
    const { container, open } = show(`[r](${PATH}?ft=SECRETTOKEN) and ${PATH}?ft=OTHER`);
    const all = everything(container);
    expect(all).not.toContain("SECRETTOKEN");
    expect(all).not.toContain("OTHER");
    expect(all).not.toContain("ft=");
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Open r" })));
    expect(open).toHaveBeenCalledWith(expect.objectContaining({ path: PATH }));
  });

  it("keeps a person's file link label-only, and so with no conversation scope or no host opener", () => {
    for (const view of [
      () => show(`[Q3 report](${PATH}) ${PATH}`, { fromAgent: false }),
      () => show(`[Q3 report](${PATH}) ${PATH}`, { scope: null }),
    ]) {
      const { container, open } = view();
      expect(screen.queryByRole("button")).toBeNull();
      expect(screen.queryByRole("status")).toBeNull();
      expect(container.textContent).toContain("Q3 report");
      expect(open).not.toHaveBeenCalled();
      cleanup();
    }
    render(
      <RuntimeProvider runtime={runtimeWith(undefined)}>
        <AgentFileOpening.Provider value={SCOPE}>
          <MarkdownText text={`[Q3 report](${PATH})`} names={[]} fromAgent />
        </AgentFileOpening.Provider>
      </RuntimeProvider>,
    );
    expect(screen.queryByRole("button")).toBeNull();
  });

  it.each([
    ["an absolute URL", "[x](https://evil.example/v1/files/a.pdf)"],
    ["a dot-dot path", "[x](/v1/files/a/../b.pdf)"],
    ["an encoded slash", "[x](/v1/files/a%2Fb.pdf)"],
    ["another route", "[x](/v1/media/a.png)"],
  ])("leaves %s as it was", (_, text) => {
    show(text);
    expect(screen.queryByRole("button", { name: /^Open / })).toBeNull();
  });

  it("leaves code as code", () => {
    const { container } = show(`\`${PATH}\``);
    expect(screen.queryByRole("button", { name: /^Open / })).toBeNull();
    expect(container.querySelector("code")?.textContent).toBe(PATH);
  });
});

describe("what a file open says", () => {
  const refusal = (code: string, relayCode?: string) =>
    new RpcError({ code, message: "", ...(relayCode ? { details: { relayCode } } : {}) });

  it.each([
    ["en", refusal("PERMISSION_DENIED", "file_forbidden"), "You don't have access to this file."],
    ["vi", refusal("PERMISSION_DENIED", "file_forbidden"), "Bạn không có quyền mở tệp này."],
    ["en", refusal("NOT_FOUND", "file_not_found"), "This file is no longer available."],
    ["vi", refusal("NOT_FOUND", "file_not_found"), "Tệp này không còn nữa."],
    ["en", refusal("REQUEST_TOO_LARGE", "file_too_large"), "This file is too large to open here."],
    ["vi", refusal("REQUEST_TOO_LARGE", "file_too_large"), "Tệp quá lớn để mở ở đây."],
    ["en", refusal("NOT_FOUND", "not_found"), "Opening files from chat isn't available in this workspace yet."],
    ["vi", refusal("NOT_FOUND", "not_found"), "Không gian làm việc này chưa hỗ trợ mở tệp từ cuộc trò chuyện."],
    ["en", refusal("RATE_LIMITED", "rate_limited"), "Too many files opened at once. Try again in a moment."],
    ["vi", refusal("RATE_LIMITED", "rate_limited"), "Bạn mở quá nhiều tệp cùng lúc. Thử lại sau giây lát."],
    [
      "en",
      refusal("UNAVAILABLE", "file_not_saved"),
      "Dewee couldn't save or show this file on this device. Check that there's free space, then open the link again.",
    ],
    [
      "vi",
      refusal("UNAVAILABLE", "file_not_saved"),
      "Dewee không lưu hoặc hiển thị được tệp này trên thiết bị. Kiểm tra dung lượng trống rồi mở lại liên kết.",
    ],
    ["en", refusal("UNAVAILABLE", "upstream_invalid"), "Dewee got something other than a file for this link, so nothing was opened."],
    ["vi", refusal("UNAVAILABLE", "unexpected_answer"), "Liên kết này không trả về tệp, nên Dewee không mở gì cả."],
    [
      "en",
      refusal("INVALID_REQUEST", "file_other_workspace"),
      "This file is from a workspace you've switched away from. Switch back to it to open the file.",
    ],
    [
      "vi",
      refusal("INVALID_REQUEST", "file_other_workspace"),
      "Tệp này thuộc không gian làm việc bạn vừa chuyển đi. Hãy chuyển lại để mở tệp.",
    ],
    ["en", refusal("INVALID_REQUEST"), "Dewee can't open this link."],
    ["vi", refusal("INVALID_REQUEST"), "Dewee không mở được liên kết này."],
  ] as const)("in %s, says %s plainly, with no Try again", async (locale, error, copy) => {
    show(`[f](${PATH})`, { locale, open: async () => Promise.reject(error) });
    await act(async () => fireEvent.click(screen.getByRole("button")));
    expect(screen.getByRole("status").textContent).toBe(copy);
    // Only the file's own link is a button: trying again at once would not go better.
    expect(screen.getAllByRole("button")).toHaveLength(1);
  });

  it.each([
    ["en", "Can't reach Dewee. Check your connection and try again.", "Try again"],
    ["vi", "Không kết nối được Dewee. Kiểm tra kết nối rồi thử lại.", "Thử lại"],
  ] as const)("in %s, offers Try again when Dewee can't be reached, which asks again", async (locale, copy, retry) => {
    const open = vi.fn<Opener>(async () => Promise.reject(new NoAnswerError()));
    show(`[f](${PATH})`, { locale, open });
    await act(async () => fireEvent.click(screen.getByRole("button", { name: /f$/ })));
    expect(screen.getByRole("status").textContent).toBe(`${copy}${retry}`);
    open.mockResolvedValueOnce({ outcome: "opened" });
    await act(async () => fireEvent.click(screen.getByRole("button", { name: retry })));
    expect(open).toHaveBeenCalledTimes(2);
    expect(screen.getByRole("status").textContent).toBe("");
  });

  it("asks the server on every click: a file that went away says so on the next click, nothing is kept", async () => {
    const open = vi.fn<Opener>(async () => ({ outcome: "opened" }));
    show(`[f](${PATH})`, { open });
    const button = screen.getByRole("button");
    await act(async () => fireEvent.click(button));
    expect(screen.getByRole("status").textContent).toBe("");
    open.mockRejectedValueOnce(refusal("NOT_FOUND", "file_not_found"));
    await act(async () => fireEvent.click(button));
    expect(screen.getByRole("status").textContent).toBe("This file is no longer available.");
    open.mockRejectedValueOnce(refusal("NOT_FOUND", "file_not_found"));
    await act(async () => fireEvent.click(button));
    expect(open).toHaveBeenCalledTimes(3);
    expect(screen.getByRole("status").textContent).toBe("This file is no longer available.");
  });

  it("says nothing when the sign-in ended, as the app's sign-in takes over", async () => {
    show(`[f](${PATH})`, { open: async () => Promise.reject(refusal("UNAUTHENTICATED", "token_expired")) });
    await act(async () => fireEvent.click(screen.getByRole("button")));
    expect(screen.getByRole("status").textContent).toBe("");
  });

  it.each([
    ["en", "Saved q3.html. It's shown in its folder because Dewee doesn't open this type of file directly."],
    ["vi", "Đã lưu q3.html. Tệp được hiển thị trong thư mục vì Dewee không mở trực tiếp loại tệp này."],
  ] as const)("in %s, says where a file the desktop saved but did not open is", async (locale, copy) => {
    show(`[f](${PATH})`, { locale, open: async () => ({ outcome: "revealed", filename: "q3.html" }) });
    await act(async () => fireEvent.click(screen.getByRole("button")));
    expect(screen.getByRole("status").textContent).toBe(copy);
  });

  it.each([
    [
      "en",
      "Saved q3.exe and showed it in its folder, but this device couldn't mark it as downloaded from the internet, so your system may not check it before it opens. Open it only if you trust it.",
    ],
    [
      "vi",
      "Đã lưu q3.exe và hiển thị trong thư mục, nhưng thiết bị này không đánh dấu được tệp là tải về từ internet, nên hệ thống có thể không kiểm tra tệp trước khi mở. Chỉ mở tệp nếu bạn tin tưởng nó.",
    ],
  ] as const)("in %s, says plainly when a file shown in its folder lacks the mark of a download", async (locale, copy) => {
    show(`[f](${PATH})`, { locale, open: async () => ({ outcome: "revealed", filename: "q3.exe", unmarked: true }) });
    await act(async () => fireEvent.click(screen.getByRole("button")));
    expect(screen.getByRole("status").textContent).toBe(copy);
  });
});

function Scoped({ ownSessionKey }: { ownSessionKey?: string }) {
  return (
    <AgentFileOpening.Provider value={useAgentFileScope(ownSessionKey)}>
      <MarkdownText text={`[Q3](${PATH})`} names={[]} fromAgent />
    </AgentFileOpening.Provider>
  );
}

describe("where agent file links open", () => {
  beforeEach(() => {
    useSession.setState({ workspace: { id: "ws_1", name: "Acme" } });
  });

  it("opens them in the person's own conversation only while the server reports the capability on", () => {
    const on = render(
      <RuntimeProvider runtime={runtimeWith(vi.fn())}>
        <Scoped ownSessionKey={KEY} />
      </RuntimeProvider>,
    );
    expect(screen.getByRole("button", { name: "Open Q3" })).toBeTruthy();
    on.unmount();
    for (const caps of [{ chat: "live" }, { chat: "live", "agent-files": "gated" }] as CapabilityMap[]) {
      const off = render(
        <RuntimeProvider runtime={runtimeWith(vi.fn(), "en", caps)}>
          <Scoped ownSessionKey={KEY} />
        </RuntimeProvider>,
      );
      expect(screen.queryByRole("button")).toBeNull();
      expect(off.container.textContent).toBe("Q3");
      off.unmount();
    }
    // A shared room has no own session key.
    render(
      <RuntimeProvider runtime={runtimeWith(vi.fn())}>
        <Scoped />
      </RuntimeProvider>,
    );
    expect(screen.queryByRole("button")).toBeNull();
  });
});

describe("an agent's link to the signed-in server's own file route", () => {
  it("opens a link on exactly the server's origin through the authorized route, by its path", async () => {
    const { container, open, openExternal } = showSignedIn(`See [Q3 report](${GW}${PATH}) and [](HTTPS://GW.Example:443${PATH}?dl=1#p).`);
    expect(container.querySelector("a")).toBeNull();
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Open Q3 report" })));
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Open q3 final.pdf" })));
    expect(open.mock.calls.map(([r]) => r)).toEqual([
      { ...SCOPE, path: PATH, label: "Q3 report" },
      { ...SCOPE, path: PATH, label: "q3 final.pdf" },
    ]);
    expect(openExternal).not.toHaveBeenCalled();
    expect(everything(container)).not.toContain("/v1/files");
  });

  it.each([
    ["another host", `https://attacker.example${PATH}`],
    ["a subdomain of the server", `https://files.gw.example${PATH}`],
    ["another port", `https://gw.example:8443${PATH}`],
    ["plain http", `http://gw.example${PATH}`],
    ["the media route", `${GW}/v1/media/app/c.png`],
    ["a path that leaves the file route", `${GW}/v1/files/../../admin/x`],
    ["a file route only inside the query", `${GW}/c?u=${PATH}`],
  ])("keeps a link to %s an external link that opens as shown", (_, url) => {
    const { container, open, openExternal } = showSignedIn(`[Q3 report](${url})`);
    expect(screen.queryByRole("button", { name: /^Open / })).toBeNull();
    const link = container.querySelector("a") as HTMLAnchorElement;
    fireEvent.click(link);
    expect(openExternal).toHaveBeenCalledWith(link.getAttribute("href"));
    expect(open).not.toHaveBeenCalled();
  });

  it("checks the origin and path exactly", () => {
    expect(serverFilePath(`${GW}${PATH}`, GW)).toBe(PATH);
    expect(serverFilePath(`${GW}${PATH}?x=1#y`, GW)).toBe(PATH);
    expect(serverFilePath(`${GW}${PATH}`, null)).toBeUndefined();
    expect(serverFilePath(`${GW}${PATH}`, `${GW}/`)).toBeUndefined();
    expect(serverFilePath(`https://u:p@gw.example${PATH}`, GW)).toBeUndefined();
    expect(serverFilePath(`https://other.example${PATH}`, GW)).toBeUndefined();
    expect(serverFilePath(`${GW}/v1/media/a.png`, GW)).toBeUndefined();
    expect(serverFilePath("not a url", GW)).toBeUndefined();
  });
});
