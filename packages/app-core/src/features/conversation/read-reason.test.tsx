// @vitest-environment jsdom
import { ClientError, createCapabilities, createFixtureTransport, createPreferences, memoryStorage, RpcError } from "@dewee/core";
import { cleanup, render, screen } from "@testing-library/react";
import { createMemoryRouter, RouterProvider } from "react-router";
import { afterEach, describe, expect, it } from "vitest";
import { type Runtime, RuntimeProvider } from "../../runtime";
import { useSession } from "../../shell/session";
import { ChatRoom } from "./room";
import { ListFailure } from "./room-sidebar";
import { discardUnsettled } from "./unsettled";

/** The server's words, which must never reach the screen. */
const SERVER_WORDS = "Server words, maybe internal";

function runtime(locale: "en" | "vi", handlers: Parameters<typeof createFixtureTransport>[0] = {}): Runtime {
  return {
    platform: "web",
    demo: false,
    transport: createFixtureTransport(handlers),
    capabilities: createCapabilities({ chat: "live" }),
    preferences: createPreferences(memoryStorage(), locale),
    openExternal: () => {},
  };
}

const generic = { en: "Couldn't load conversations.", vi: "Chưa tải được danh sách trò chuyện." } as const;

// Each kind a list does not name on its own gets the app's line for it, in the person's language.
const byCode: [string, { en: string; vi: string }][] = [
  ["NOT_FOUND", { en: "This item no longer exists.", vi: "Mục này không còn tồn tại." }],
  ["NOT_IMPLEMENTED", { en: "This server doesn't support it yet.", vi: "Máy chủ này chưa hỗ trợ việc này." }],
  [
    "CLIENT_OUTDATED",
    { en: "Dewee Chat was updated. Reload the page to continue.", vi: "Dewee Chat đã được cập nhật. Hãy tải lại trang để tiếp tục." },
  ],
  ["INVALID_REQUEST", { en: "Dewee couldn't process this request.", vi: "Dewee không xử lý được yêu cầu này." }],
  ["RATE_LIMITED", { en: "Too many requests for now. Wait a moment.", vi: "Đang có quá nhiều yêu cầu. Hãy chờ một chút." }],
];

describe("a list that failed to load", () => {
  afterEach(cleanup);

  for (const [code, reason] of byCode) {
    for (const locale of ["en", "vi"] as const) {
      it(`explains ${code} in the app's words in ${locale}`, () => {
        render(
          <RuntimeProvider runtime={runtime(locale)}>
            <ListFailure error={new RpcError({ code, message: SERVER_WORDS })} generic={generic[locale]} onRetry={() => {}} busy={false} />
          </RuntimeProvider>,
        );
        // The whole line, so the server's words, or any others, fail.
        expect(screen.getByText(`${generic[locale]} ${reason[locale]}`)).toBeTruthy();
      });
    }
  }

  it("adds nothing for a kind it has no line for, and never the server's words", () => {
    render(
      <RuntimeProvider runtime={runtime("en")}>
        <ListFailure
          error={new RpcError({ code: "SOMETHING_NEW", message: SERVER_WORDS })}
          generic={generic.en}
          onRetry={() => {}}
          busy={false}
        />
      </RuntimeProvider>,
    );
    expect(screen.getByText(generic.en)).toBeTruthy();
    expect(screen.queryByText(new RegExp(SERVER_WORDS))).toBeNull();
  });

  it("keeps a reason this client wrote, in the person's language", () => {
    const noWorkspace = new ClientError("no-workspace", { code: "NOT_FOUND", message: "No workspace is open." });
    render(
      <RuntimeProvider runtime={runtime("vi")}>
        <ListFailure error={noWorkspace} generic={generic.vi} onRetry={() => {}} busy={false} />
      </RuntimeProvider>,
    );
    expect(screen.getByText(`${generic.vi} Chưa có không gian làm việc nào được mở.`)).toBeTruthy();
  });

  it("says this client's own reason before an outdated page's", () => {
    // Its own reason is the more specific one, whatever code it was raised with.
    const own = new ClientError("no-workspace", { code: "CLIENT_OUTDATED", message: "No workspace is open." });
    render(
      <RuntimeProvider runtime={runtime("en")}>
        <ListFailure error={own} generic={generic.en} onRetry={() => {}} busy={false} />
      </RuntimeProvider>,
    );
    expect(screen.getByText(`${generic.en} No workspace is open.`)).toBeTruthy();
    expect(screen.queryByText(/Reload the page/)).toBeNull();
  });
});

describe("a conversation's history that was refused", () => {
  afterEach(() => {
    cleanup();
    discardUnsettled();
  });

  function setup(locale: "en" | "vi", error: RpcError) {
    const rt = runtime(locale, {
      "sessions.list": () => ({ sessions: [{ key: "s-1", agentId: "quote", label: "Supplier quotes" }] }),
      "agents.list": () => ({ agents: [{ id: "quote", displayName: "Quote Agent" }] }),
      "chat.history": () => {
        throw error;
      },
    });
    useSession.getState().setSession({ id: "me-1", name: "Duy" }, { id: "ws-live", name: "Live" });
    const router = createMemoryRouter([{ path: "/chat/:roomId?", element: <ChatRoom /> }], { initialEntries: ["/chat/s-1"] });
    render(
      <RuntimeProvider runtime={rt}>
        <RouterProvider router={router} />
      </RuntimeProvider>,
    );
  }

  for (const locale of ["en", "vi"] as const) {
    it(`says why in the app's words in ${locale}`, async () => {
      setup(locale, new RpcError({ code: "INVALID_REQUEST", message: SERVER_WORDS }));
      const [, reason] = byCode.find(([code]) => code === "INVALID_REQUEST") ?? ["", { en: "", vi: "" }];
      expect(await screen.findByText(reason[locale])).toBeTruthy();
      expect(screen.getByText(locale === "en" ? "Couldn't load messages" : "Chưa tải được tin nhắn")).toBeTruthy();
      expect(screen.queryByText(new RegExp(SERVER_WORDS))).toBeNull();
    });

    it(`asks to wait, with no Retry and no "try again", when rate limited for good in ${locale}`, async () => {
      setup(locale, new RpcError({ code: "RATE_LIMITED", message: SERVER_WORDS, retryable: false }));
      const [, reason] = byCode.find(([code]) => code === "RATE_LIMITED") ?? ["", { en: "", vi: "" }];
      expect(await screen.findByText(reason[locale])).toBeTruthy();
      // No Retry is offered here, so the words must not ask for one.
      expect(screen.queryByRole("button", { name: /Try again|Retry|Thử lại/ })).toBeNull();
      expect(reason[locale]).not.toMatch(/try again|thử lại/i);
      expect(screen.queryByText(new RegExp(SERVER_WORDS))).toBeNull();
    });
  }
});
