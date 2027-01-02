// @vitest-environment jsdom
import { createCapabilities, createFixtureTransport, NoAnswerError, RpcError } from "@dewee/core";
import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { LoadError as AgentsLoadError } from "../features/agents/ui";
import { ComputerPolicySection } from "../features/computer-use/policy-section";
import { FileChip } from "../features/conversation/composer";
import { ConversationView, useLocalConversation } from "../features/conversation/conversation-view";
import { ImageLightbox } from "../features/conversation/image-lightbox";
import { useFileOpen } from "../features/conversation/markdown-text";
import { MessageItem } from "../features/conversation/message-item";
import { ListFailure } from "../features/conversation/room-sidebar";
import type { ChatMessage } from "../features/conversation/types";
import { SourceProblemNotice } from "../features/sources/source-views";
import type { CertificateWarning, ServerTrustHost } from "../features/start/server-trust";
import { createTestRuntime, renderScreen, stubMatchMedia } from "../features/start/test-runtime.test-utils";
import { useCertificateCopy } from "../features/start/use-certificate-warning";
import { LoadError as WorkLoadError } from "../features/work/parts";
import { useAppStatus } from "./app-status";
import { useSession } from "./session";
import { SystemBanners } from "./system-states";

beforeAll(stubMatchMedia);
afterEach(() => {
  cleanup();
  useAppStatus.setState({ degraded: {} });
});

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

function Probe({ seen }: { seen: unknown[] }) {
  seen.push(useCertificateCopy());
  const [presses, setPresses] = useState(0);
  return (
    <button type="button" onClick={() => setPresses(presses + 1)}>
      again
    </button>
  );
}

const refusedError = () => new RpcError({ code: "certificate_changed", message: "refused" });

// One array for every render: a new one is a new conversation to the hook.
const NO_MESSAGES: ChatMessage[] = [];

function History() {
  const model = useLocalConversation(NO_MESSAGES);
  return (
    <ConversationView
      model={{ ...model, historyStatus: "error", historyError: new NoAnswerError({ code: "UNAVAILABLE", message: "no answer" }) }}
      header={null}
      agentName="Agent"
      names={[]}
      draftKey="k"
      placeholder="-"
      emptyBody="-"
      label="Chat"
      minimal
    />
  );
}

const failedFile = { id: "f1", name: "a.pdf", size: 10, sent: 0, state: "failed", problem: "failed" } as const;

const SURFACES = [
  ["chat history", <History key="h" />, /Dewee didn't answer/],
  [
    "failed upload",
    <ul key="u">
      <FileChip file={failedFile} onRemove={() => {}} onRetry={() => {}} />
    </ul>,
    /Check your connection and retry/,
  ],
  [
    "sources",
    <SourceProblemNotice
      key="s"
      error={new RpcError({ code: "UNAVAILABLE", message: "" })}
      need={{ kind: "calendar" }}
      onRetry={() => {}}
    />,
    /didn't answer|Couldn't reach Google/,
  ],
  ["agents notice", <AgentsLoadError key="a" error={refusedError()} onRetry={() => {}} />, /server couldn't complete/],
  ["work notice", <WorkLoadError key="w" error={refusedError()} onRetry={() => {}} />, /turned this request down/],
  [
    "lightbox",
    <ImageLightbox key="l" images={[{ name: "c.png", source: async () => "Can't reach Dewee" }]} start={0} onClose={() => {}} />,
    /Can't reach Dewee/,
  ],
  ["computer rules", <ComputerPolicySection key="c" />, /load the rules/],
] as const;

describe("each failure surface while a certificate warning stands", () => {
  it.each(SURFACES)("%s shows the certificate's words, then its own once the warning clears", async (_, element, own) => {
    const trust = trustHost();
    const { runtime } = createTestRuntime({ demo: false });
    runtime.serverTrust = trust.host;
    runtime.capabilities = createCapabilities({ "computer-policy": "live" });
    runtime.transport = createFixtureTransport({
      "computer.policy.get": () => {
        throw refusedError();
      },
    });
    useSession.getState().setSession({ id: "u1", name: "Lan" }, { id: "ws_1", name: "ws" });
    renderScreen(runtime, element);
    const certificate = /stays off while the server's certificate is refused|Waiting on the server's certificate/;
    await waitFor(() => expect(document.body.textContent).toMatch(certificate));
    expect(document.body.textContent).not.toMatch(own);
    trust.clear();
    expect(document.body.textContent).not.toMatch(certificate);
    expect(document.body.textContent).toMatch(own);
  });

  it.each([
    ["en", "Chat couldn't be loaded while the server's certificate is refused.", /couldn't be reached yet/],
    ["vi", /Chưa tải được .+ vì chứng chỉ của máy chủ đang bị từ chối\./, /Chưa kết nối được tới/],
  ] as const)("the degraded banner still names the areas (%s)", (locale, refused, own) => {
    const trust = trustHost();
    const { runtime } = createTestRuntime({ demo: false, locale });
    runtime.serverTrust = trust.host;
    useAppStatus.setState({ degraded: { chat: { lastUpdate: null } } });
    renderScreen(runtime, <SystemBanners />);
    expect(screen.getByText(refused)).toBeTruthy();
    trust.clear();
    expect(document.body.textContent).toMatch(own);
  });

  it("keeps one copy object until the words change", () => {
    const trust = trustHost();
    const { runtime } = createTestRuntime({ demo: false });
    runtime.serverTrust = trust.host;
    const seen: unknown[] = [];
    renderScreen(runtime, <Probe seen={seen} />);
    fireEvent.click(screen.getByRole("button", { name: "again" }));
    expect(seen.length).toBeGreaterThan(1);
    expect(new Set(seen).size).toBe(1);
    trust.clear();
    expect(new Set(seen).size).toBe(2);
  });
});
