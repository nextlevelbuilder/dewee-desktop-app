// @vitest-environment jsdom
import {
  createCapabilities,
  createFixtureTransport,
  createPreferences,
  type HistoryAttachment,
  MAX_IMAGE_BYTES,
  MAX_IMAGE_PIXELS,
  memoryStorage,
  RpcError,
} from "@dewee/core";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RuntimeProvider } from "../../runtime";
import { useSession } from "../../shell/session";
import type { CertificateRefusal, ServerTrustHost } from "../start/server-trust";
import { SignInAdapterProvider } from "../start/sign-in-adapter";
import { createFakeAdapter, TEST_ACCOUNT } from "../start/test-runtime.test-utils";
import {
  clearDeliveredImages,
  DENIED_RETRY_MS,
  IMAGE_READS_PER_MINUTE,
  keepImage,
  keptImage,
  MAX_IMAGE_READS,
  MAX_KEPT_IMAGES,
  readDeliveredImage,
  resetDeliveredImages,
} from "./delivered-image-store";
import { PREVIEW_PART } from "./local-image-previews";
import { AgentFileOpening } from "./markdown-text";
import { MessageItem } from "./message-item";
import { MessageList } from "./message-list";
import type { ChatMessage } from "./types";
import { announceSignOut, verifiedKey } from "./verified-key";

const OWNER = verifiedKey(TEST_ACCOUNT, PREVIEW_PART);
const PATH = "/v1/files/app/u_1/chart.png";
const SCOPE = { workspaceId: "ws_1", sessionKey: "agent:helper:app:direct:u_1" };
const IMAGE: HistoryAttachment = { kind: "image", name: "chart.png", mimeType: "image/png", path: PATH };
/** The start of a PNG of this size, all that is read of it here. */
const png = (width = 640, height = 480) => {
  const bytes = new Uint8Array(24);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const view = new DataView(bytes.buffer);
  view.setUint32(16, width);
  view.setUint32(20, height);
  return new Blob([bytes], { type: "image/png" });
};

const agentRow = (attachments: HistoryAttachment[], text = "Here it is.", id = "1"): ChatMessage => ({
  id,
  author: { kind: "agent", name: "Super Agent" },
  text,
  at: 1,
  attachments,
});

/** Every IntersectionObserver alive, so a test can bring its element near the view. */
interface Watch {
  init?: IntersectionObserverInit;
  report(near: boolean): void;
}
let watches: Watch[] = [];
const comeNear = (near = true) =>
  act(async () => {
    for (const w of [...watches]) w.report(near);
  });

let urls = 0;
let revoked: string[] = [];
beforeEach(() => {
  resetDeliveredImages();
  watches = [];
  urls = 0;
  revoked = [];
  URL.createObjectURL = vi.fn(() => `blob:image/${++urls}`);
  URL.revokeObjectURL = vi.fn((u: string) => void revoked.push(u));
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      watch: Watch;
      constructor(callback: (e: { isIntersecting: boolean }[]) => void, init?: IntersectionObserverInit) {
        this.watch = { init, report: (near) => callback([{ isIntersecting: near }]) };
        watches.push(this.watch);
      }
      observe() {}
      disconnect() {
        watches = watches.filter((w) => w !== this.watch);
      }
    },
  );
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

type Read = (params: unknown, signal: AbortSignal | undefined) => unknown;

function setup(
  node: React.ReactNode,
  read: Read = async () => png(),
  opts: { scope?: typeof SCOPE | null; locale?: "en" | "vi"; refusal?: CertificateRefusal } = {},
) {
  const asked = vi.fn(read);
  const openAgentFile = vi.fn(async () => ({ outcome: "opened" as const }));
  const runtime = {
    platform: "web" as const,
    demo: false,
    transport: createFixtureTransport({ "chat.file.image": (p, _emit, o) => asked(p, o?.signal) as never }),
    capabilities: createCapabilities({ chat: "live", "agent-files": "live" }),
    preferences: createPreferences(memoryStorage(), opts.locale ?? "en"),
    openExternal: vi.fn(),
    openAgentFile,
    ...(opts.refusal ? { serverTrust: { refusal: opts.refusal } as ServerTrustHost } : {}),
  };
  const fake = createFakeAdapter({}, { status: "signed-in", account: TEST_ACCOUNT });
  useSession.getState().setSession(TEST_ACCOUNT.user, TEST_ACCOUNT.workspace);
  const tree = (child: React.ReactNode) => (
    <RuntimeProvider runtime={runtime}>
      <SignInAdapterProvider adapter={fake.adapter}>
        <AgentFileOpening.Provider value={opts.scope === undefined ? SCOPE : opts.scope}>{child}</AgentFileOpening.Provider>
      </SignInAdapterProvider>
    </RuntimeProvider>
  );
  const view = render(tree(node));
  return { ...view, asked, openAgentFile, show: (child: React.ReactNode) => view.rerender(tree(child)) };
}
const item = (m: ChatMessage) => <MessageItem m={m} names={[]} handlers={{}} />;
const thumbnail = () => screen.queryByRole("button", { name: "Preview chart.png" });
const link = () => screen.queryByRole("button", { name: "Open chart.png" });

describe("an image an agent delivered", () => {
  it("is read only once near the view, then shows a thumbnail that opens a larger preview", async () => {
    const { asked, container } = setup(item(agentRow([IMAGE])));
    expect(asked).not.toHaveBeenCalled();
    expect(screen.getByText("Loading image…")).toBeTruthy();
    // The file's own link works before, during and after.
    expect(link()).toBeTruthy();
    await comeNear();
    expect(asked).toHaveBeenCalledWith({ ...SCOPE, path: PATH }, expect.any(AbortSignal));
    const button = thumbnail() as HTMLElement;
    expect(button.querySelector("img")?.getAttribute("src")).toBe("blob:image/1");
    expect(link()).toBeTruthy();
    fireEvent.click(button);
    expect(within(screen.getByRole("dialog")).getByRole("button", { name: "Close" })).toBeTruthy();
    expect(container.innerHTML).not.toContain("/v1/files");
  });

  it("releases its object URL when its message goes", async () => {
    const { unmount } = setup(item(agentRow([IMAGE])));
    await comeNear();
    expect(revoked).toEqual([]);
    unmount();
    expect(revoked).toEqual(["blob:image/1"]);
  });

  it("stops its read when it scrolls away or its message goes, and asks again when it is back", async () => {
    const signals: (AbortSignal | undefined)[] = [];
    const { unmount } = setup(item(agentRow([IMAGE])), (_, signal) => {
      signals.push(signal);
      return new Promise(() => {});
    });
    await comeNear();
    await comeNear(false);
    expect(signals.map((s) => s?.aborted)).toEqual([true]);
    await comeNear();
    expect(signals.map((s) => s?.aborted)).toEqual([true, false]);
    unmount();
    expect(signals[1]?.aborted).toBe(true);
  });

  it("is never asked for when it is SVG, HTML or another file", async () => {
    const { asked, container } = setup(
      item(
        agentRow([
          { ...IMAGE, name: "chart.svg", mimeType: "image/svg+xml" },
          { ...IMAGE, name: "page.png", mimeType: "text/html" },
          { ...IMAGE, kind: "document", name: "q3.pdf", mimeType: "application/pdf" },
        ]),
      ),
    );
    await comeNear();
    expect(asked).not.toHaveBeenCalled();
    expect(container.querySelector(".md-image")).toBeNull();
    expect(screen.getAllByRole("button", { name: /^Open / })).toHaveLength(3);
  });

  it("is never asked for where agent files are off, nor for a person's own attachment", async () => {
    const off = setup(item(agentRow([IMAGE])), undefined, { scope: null });
    await comeNear();
    expect(off.asked).not.toHaveBeenCalled();
    expect(off.container.querySelector(".md-image")).toBeNull();
    cleanup();
    const mine = setup(item({ ...agentRow([IMAGE]), author: { kind: "me", name: "Duy" } }));
    await comeNear();
    expect(mine.asked).not.toHaveBeenCalled();
    expect(mine.container.querySelector(".md-image")).toBeNull();
  });

  it.each([
    ["PERMISSION_DENIED", "file_forbidden", "You don't have access to this image"],
    ["NOT_FOUND", "file_not_found", "This image is no longer available"],
    ["REQUEST_TOO_LARGE", "file_too_large", "Too large to preview"],
    ["UNAVAILABLE", "unexpected_answer", "No preview"],
    ["UNAVAILABLE", undefined, "Can't reach Dewee"],
    ["RATE_LIMITED", undefined, "Too many requests. Trying again soon"],
  ])("says why there is no thumbnail for %s %s, in the same box, and keeps the link", async (code, relayCode, words) => {
    const { container, openAgentFile } = setup(item(agentRow([IMAGE])), async () => {
      throw new RpcError({ code, message: "", ...(relayCode ? { details: { relayCode } } : {}) });
    });
    const box = container.querySelector(".md-image");
    vi.useFakeTimers();
    await comeNear();
    await act(() => vi.advanceTimersByTimeAsync(DENIED_RETRY_MS));
    expect(screen.getByText(words)).toBeTruthy();
    expect(container.querySelector(".md-image")).toBe(box);
    expect(thumbnail()).toBeNull();
    await act(async () => {
      fireEvent.click(link() as HTMLElement);
    });
    expect(openAgentFile).toHaveBeenCalledWith(expect.objectContaining({ ...SCOPE, path: PATH }));
  });

  it("names the certificate, not the connection, only while its warning stands", async () => {
    let warning: { origin: string; problem: "changed" } | null = { origin: "https://chat.corp.example", problem: "changed" };
    const listeners = new Set<() => void>();
    const refusal: CertificateRefusal = {
      get: () => warning,
      subscribe: (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      forget: () => {},
      recheck: () => {},
    };
    setup(
      item(agentRow([IMAGE])),
      async () => {
        throw new RpcError({ code: "certificate_changed", message: "" });
      },
      { refusal },
    );
    await comeNear();
    expect(screen.getByText("Waiting on the server's certificate")).toBeTruthy();
    expect(screen.queryByText("Can't reach Dewee")).toBeNull();
    act(() => {
      warning = null;
      for (const listener of listeners) listener();
    });
    expect(screen.getByText("Can't reach Dewee")).toBeTruthy();
  });

  it("is read again after a lost connection, when it next comes near or the device is back online", async () => {
    const lost = async () => {
      throw new RpcError({ code: "UNAVAILABLE", message: "" });
    };
    const { asked } = setup(item(agentRow([IMAGE])), lost);
    await comeNear();
    expect(asked).toHaveBeenCalledTimes(1);
    await comeNear(false);
    await comeNear();
    expect(asked).toHaveBeenCalledTimes(2);
    expect(screen.getByText("Can't reach Dewee")).toBeTruthy();
    asked.mockImplementation(async () => png());
    await act(async () => void window.dispatchEvent(new Event("online")));
    expect(asked).toHaveBeenCalledTimes(3);
    expect(thumbnail()).toBeTruthy();
    // Shown: nothing asks again.
    await act(async () => void window.dispatchEvent(new Event("online")));
    expect(asked).toHaveBeenCalledTimes(3);
  });

  it("is read again by itself once the hold after too many requests ends", async () => {
    vi.useFakeTimers();
    const { asked } = setup(item(agentRow([IMAGE])), async () => {
      throw new RpcError({ code: "RATE_LIMITED", message: "" });
    });
    await comeNear();
    asked.mockImplementation(async () => png());
    await act(() => vi.advanceTimersByTimeAsync(59_000));
    expect(asked).toHaveBeenCalledTimes(1);
    expect(screen.getByText("Too many requests. Trying again soon")).toBeTruthy();
    await act(() => vi.advanceTimersByTimeAsync(1_000));
    expect(asked).toHaveBeenCalledTimes(2);
    expect(thumbnail()).toBeTruthy();
  });

  it("is not read again after a failure that lasts", async () => {
    const { asked } = setup(item(agentRow([IMAGE])), async () => {
      throw new RpcError({ code: "NOT_FOUND", message: "", details: { relayCode: "file_not_found" } });
    });
    await comeNear();
    await comeNear(false);
    await comeNear();
    await act(async () => void window.dispatchEvent(new Event("online")));
    expect(asked).toHaveBeenCalledTimes(1);
  });

  it("holds still in the log and plays only in the preview", async () => {
    const drawImage = vi.fn();
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({ drawImage } as never);
    setup(item(agentRow([IMAGE])));
    await comeNear();
    const button = thumbnail() as HTMLElement;
    fireEvent.load(button.querySelector("img") as Element);
    expect(drawImage).toHaveBeenCalledTimes(1);
    expect(button.querySelector("img")).toBeNull();
    expect(button.querySelector("canvas")?.hidden).toBe(false);
    fireEvent.click(button);
    expect(screen.getByRole("dialog").querySelector("img")?.getAttribute("src")).toBe("blob:image/1");
  });

  it("names its file in full on the button, whose label may be cut off", () => {
    setup(item(agentRow([IMAGE])));
    expect(link()?.title).toBe("Open chart.png");
  });

  it("falls back the same way for an image that doesn't decode", async () => {
    setup(item(agentRow([IMAGE])));
    await comeNear();
    fireEvent.error(thumbnail()?.querySelector("img") as Element);
    expect(thumbnail()).toBeNull();
    expect(screen.getByText("No preview")).toBeTruthy();
    expect(link()).toBeTruthy();
    expect(revoked).toEqual(["blob:image/1"]);
  });

  it("shows a thumbnail but no second link when the text already links it", async () => {
    setup(item(agentRow([IMAGE], `Here: [the chart](${PATH}).`)));
    await comeNear();
    expect(thumbnail()).toBeTruthy();
    expect(screen.getAllByRole("button", { name: /^Open / })).toHaveLength(1);
    expect(link()).toBeNull();
  });

  it("speaks Vietnamese", () => {
    setup(item(agentRow([IMAGE])), undefined, { locale: "vi" });
    expect(screen.getByText("Đang tải hình ảnh…")).toBeTruthy();
  });

  it("is asked for once, though its row leaves the window and comes back", async () => {
    const { asked, show } = setup(item(agentRow([IMAGE])));
    await comeNear();
    show(null);
    show(item(agentRow([IMAGE])));
    expect(thumbnail()).toBeTruthy();
    expect(asked).toHaveBeenCalledTimes(1);
    // Another conversation forgets it.
    show(null);
    clearDeliveredImages();
    show(item(agentRow([IMAGE])));
    expect(thumbnail()).toBeNull();
  });

  it("is watched only in the rows a long log mounts, against the log's own edges", () => {
    const messages = Array.from({ length: 300 }, (_, i) =>
      agentRow([{ ...IMAGE, name: `c${i}.png`, path: `/v1/files/c${i}.png` }], `Message ${i}`, `m${i}`),
    );
    const { container } = setup(
      <MessageList
        label="Messages"
        messages={messages}
        run={null}
        agentName="Agent"
        names={[]}
        handlers={{}}
        onRetryRun={() => {}}
        onDismissRun={() => {}}
      />,
    );
    expect(watches.length).toBeGreaterThan(0);
    expect(watches.length).toBeLessThan(300);
    expect(watches).toHaveLength(container.querySelectorAll(".md-image").length);
    expect(watches.every((w) => w.init?.root === container.querySelector(".cv-list"))).toBe(true);
  });
});

describe("reading delivered images", () => {
  const transportOf = (read: () => Promise<Blob>) => createFixtureTransport({ "chat.file.image": read as never });
  const signal = () => new AbortController().signal;
  const settle = () => vi.advanceTimersByTimeAsync(0);

  it("runs a few at a time and leaves half the server's limit for clicks", async () => {
    vi.useFakeTimers();
    const done: (() => void)[] = [];
    const read = vi.fn(() => new Promise<Blob>((resolve) => done.push(() => resolve(png()))));
    const transport = transportOf(read);
    for (let i = 0; i < IMAGE_READS_PER_MINUTE + 5; i++) void readDeliveredImage(transport, SCOPE, `/v1/files/${i}.png`, signal());
    await settle();
    expect(read).toHaveBeenCalledTimes(MAX_IMAGE_READS);
    for (let i = 0; i < IMAGE_READS_PER_MINUTE; i++) {
      done[i]?.();
      await settle();
    }
    expect(read).toHaveBeenCalledTimes(IMAGE_READS_PER_MINUTE);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(read).toHaveBeenCalledTimes(IMAGE_READS_PER_MINUTE + MAX_IMAGE_READS);
  });

  it("holds every waiting read for a minute after the server says there were too many", async () => {
    vi.useFakeTimers();
    const read = vi.fn(async (): Promise<Blob> => {
      throw new RpcError({ code: "RATE_LIMITED", message: "" });
    });
    const transport = transportOf(read);
    expect(await readDeliveredImage(transport, SCOPE, PATH, signal())).toEqual({ failure: "rate-limited" });
    read.mockImplementation(async () => png());
    const next = readDeliveredImage(transport, SCOPE, PATH, signal());
    await vi.advanceTimersByTimeAsync(59_000);
    expect(read).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await next).toMatchObject({ blob: expect.any(Blob) });
  });

  it("believes a refusal only the second time, as a reply just finished may not be saved yet", async () => {
    vi.useFakeTimers();
    const refuse = async (): Promise<Blob> => {
      throw new RpcError({ code: "PERMISSION_DENIED", message: "", details: { relayCode: "file_forbidden" } });
    };
    const read = vi.fn(async () => png()).mockImplementationOnce(refuse);
    const first = readDeliveredImage(transportOf(read), SCOPE, PATH, signal());
    await vi.advanceTimersByTimeAsync(DENIED_RETRY_MS);
    expect(await first).toMatchObject({ blob: expect.any(Blob) });
    expect(read).toHaveBeenCalledTimes(2);

    const never = vi.fn(refuse);
    const second = readDeliveredImage(transportOf(never), SCOPE, PATH, signal());
    await vi.advanceTimersByTimeAsync(DENIED_RETRY_MS);
    expect(await second).toEqual({ failure: "denied" });
    expect(never).toHaveBeenCalledTimes(2);

    const stopped = vi.fn(refuse);
    const stop = new AbortController();
    const third = expect(readDeliveredImage(transportOf(stopped), SCOPE, PATH, stop.signal)).rejects.toBeTruthy();
    await settle();
    stop.abort();
    await third;
    await vi.advanceTimersByTimeAsync(DENIED_RETRY_MS);
    expect(stopped).toHaveBeenCalledTimes(1);
  });

  it("never asks for one that stopped waiting, and refuses one past the limit", async () => {
    const release: (() => void)[] = [];
    const read = vi.fn(() => new Promise<Blob>((resolve) => release.push(() => resolve(png()))));
    const transport = transportOf(read);
    const first = Array.from({ length: MAX_IMAGE_READS }, () => readDeliveredImage(transport, SCOPE, PATH, signal()));
    const stop = new AbortController();
    const waits = readDeliveredImage(transport, SCOPE, PATH, stop.signal);
    stop.abort();
    await expect(waits).rejects.toBeTruthy();
    await vi.waitFor(() => expect(release).toHaveLength(MAX_IMAGE_READS));
    for (const r of release) r();
    await Promise.all(first);
    expect(read).toHaveBeenCalledTimes(MAX_IMAGE_READS);
    const big = transportOf(async () => ({ size: MAX_IMAGE_BYTES + 1, type: "image/png" }) as Blob);
    expect(await readDeliveredImage(big, SCOPE, PATH, signal())).toEqual({ failure: "too-large" });
  });

  it("refuses one with too many pixels to decode, or that gives no size", async () => {
    const answer = (blob: Blob) =>
      readDeliveredImage(
        transportOf(async () => blob),
        SCOPE,
        PATH,
        signal(),
      );
    expect(await answer(png(MAX_IMAGE_PIXELS / 1000, 1000))).toMatchObject({ blob: expect.any(Blob) });
    expect(await answer(png(MAX_IMAGE_PIXELS / 1000 + 1, 1000))).toEqual({ failure: "too-large" });
    expect(await answer(new Blob(["png"], { type: "image/png" }))).toEqual({ failure: "broken" });
  });

  it("keeps a bounded number for the one verified reader, until the account signs out", async () => {
    for (let i = 0; i <= MAX_KEPT_IMAGES; i++) keepImage(OWNER, SCOPE, `/v1/files/${i}.png`, { blob: png() });
    expect(keptImage(OWNER, SCOPE, "/v1/files/0.png")).toBeUndefined();
    expect(keptImage(OWNER, SCOPE, "/v1/files/9.png")).toBeTruthy();
    expect(keptImage("someone else", SCOPE, "/v1/files/9.png")).toBeUndefined();
    expect(keptImage(null, SCOPE, "/v1/files/9.png")).toBeUndefined();
    expect(keptImage(OWNER, { ...SCOPE, sessionKey: "other" }, "/v1/files/9.png")).toBeUndefined();
    // A lost connection may be back the next time; a refusal is remembered.
    keepImage(OWNER, SCOPE, "/v1/files/x.png", { failure: "offline" });
    keepImage(OWNER, SCOPE, "/v1/files/y.png", { failure: "denied" });
    expect(keptImage(OWNER, SCOPE, "/v1/files/x.png")).toBeUndefined();
    expect(keptImage(OWNER, SCOPE, "/v1/files/y.png")).toEqual({ failure: "denied" });
    await announceSignOut(TEST_ACCOUNT);
    expect(keptImage(OWNER, SCOPE, "/v1/files/9.png")).toBeUndefined();
  });

  it("keeps no more than its bytes allow", () => {
    const big = () => ({ size: MAX_IMAGE_BYTES, type: "image/png" }) as Blob;
    for (let i = 0; i < 5; i++) keepImage(OWNER, SCOPE, `/v1/files/${i}.png`, { blob: big() });
    expect([0, 1, 2, 3, 4].map((i) => !!keptImage(OWNER, SCOPE, `/v1/files/${i}.png`))).toEqual([false, true, true, true, true]);
  });
});
