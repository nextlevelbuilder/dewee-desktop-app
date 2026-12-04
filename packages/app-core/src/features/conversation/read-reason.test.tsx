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
  ["NOT_FOUND", { en: "It no longer exists.", vi: "Nội dung này không còn tồn tại." }],
  ["NOT_IMPLEMENTED", { en: "This server doesn't support it yet.", vi: "Máy chủ này chưa hỗ trợ việc này." }],
  [
    "CLIENT_OUTDATED",
    { en: "Dewee Chat was updated. Reload the page to continue.", vi: "Dewee Chat đã được cập nhật. Hãy tải lại trang để tiếp tục." },
  ],
  ["INVALID_REQUEST", { en: "Dewee couldn't process this request.", vi: "Dewee không xử lý được yêu cầu này." }],
  [
    "RATE_LIMITED",
    { en: "Too many requests for now. Wait a moment, then try again.", vi: "Đang có quá nhiều yêu cầu. Hãy chờ một chút rồi thử lại." },
  ],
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
  }
});
