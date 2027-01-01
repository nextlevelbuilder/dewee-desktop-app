// @vitest-environment jsdom
import { NoAnswerError, RpcError } from "@dewee/core";
import { act, cleanup, fireEvent, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { useFileOpen } from "../features/conversation/markdown-text";
import { MessageItem } from "../features/conversation/message-item";
import { ListFailure } from "../features/conversation/room-sidebar";
import type { ChatMessage } from "../features/conversation/types";
import type { CertificateWarning, ServerTrustHost } from "../features/start/server-trust";
import { createTestRuntime, renderScreen } from "../features/start/test-runtime.test-utils";

afterEach(cleanup);

function trustHost() {
  let warning: CertificateWarning | null = { origin: "https://chat.corp.example", problem: "changed" };
  const listeners = new Set<() => void>();
  const host: ServerTrustHost = {
    list: async () => ({ available: true, off: [], servers: [] }),
    review: async () => "closed",
    remove: async () => "removed",
    refusal: {
      get: () => warning,
      subscribe: (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      forget: () => {},
      recheck: () => {},
    },
  };
  const clear = () =>
    act(() => {
      warning = null;
      for (const listener of listeners) listener();
    });
  return { host, clear };
}

const message: ChatMessage = {
  id: "m1",
  author: { kind: "me", name: "Lan" },
  text: "hello",
  at: 0,
  delivery: "unknown",
  checkFailed: true,
};

function Opener() {
  const { open, status } = useFileOpen({ workspaceId: "ws_1", sessionKey: "chat" }, true);
  return (
    <>
      <button type="button" onClick={() => open("/v1/files/a.pdf", "a.pdf")}>
        open
      </button>
      {status}
    </>
  );
}

describe("messages about the connection while a certificate warning stands", () => {
  it.each([
    ["en", /stays off while the server's certificate is refused/, /once you're connected|Check your connection/],
    ["vi", /Phần này tạm tắt khi chứng chỉ/, /đã có kết nối|kiểm tra kết nối|Kiểm tra kết nối/],
  ] as const)("speak of the certificate instead, then give way to their own words (%s)", async (locale, certificate, connection) => {
    const trust = trustHost();
    const { runtime } = createTestRuntime({ demo: false, locale });
    runtime.serverTrust = trust.host;
    runtime.openAgentFile = async () => {
      throw new RpcError({ code: "certificate_changed", message: "refused" });
    };
    const view = renderScreen(
      runtime,
      <>
        <MessageItem m={message} continued={false} names={[]} handlers={{}} />
        <Opener />
        <ListFailure error={new NoAnswerError({ code: "UNAVAILABLE", message: "no answer" })} generic="-" onRetry={() => {}} busy={false} />
      </>,
    );
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "open" }));
    });
    expect(screen.getAllByText(certificate)).toHaveLength(3);
    expect(view.container.textContent).not.toMatch(connection);
    trust.clear();
    expect(screen.queryByText(certificate)).toBeNull();
    expect(view.container.textContent).toMatch(connection);
  });
});
