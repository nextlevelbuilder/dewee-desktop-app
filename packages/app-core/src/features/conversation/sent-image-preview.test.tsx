// @vitest-environment jsdom

import type { Transport } from "@dewee/core";
import { createCapabilities, createFixtureTransport, createPreferences, mapHistory, memoryStorage } from "@dewee/core";
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RuntimeProvider } from "../../runtime";
import { useSession } from "../../shell/session";
import { SignInAdapterProvider } from "../start/sign-in-adapter";
import { createFakeAdapter, TEST_ACCOUNT } from "../start/test-runtime.test-utils";
import { type ChatState, chatReducer, initialChatState, visibleMessages } from "./chat-reducer";
import {
  clearLocalPreviews,
  isPreviewableImage,
  localPreview,
  MAX_LOCAL_PREVIEWS,
  PREVIEW_PART,
  rememberLocalPreview,
} from "./local-image-previews";
import { MessageItem } from "./message-item";
import { convMessages } from "./messages";
import { parseHistory } from "./parse";
import { sentFiles } from "./sent-files";
import type { ChatMessage } from "./types";
import { useAttachments } from "./use-attachments";
import { announceSignOut, verifiedKey } from "./verified-key";

const OWNER = verifiedKey(TEST_ACCOUNT, PREVIEW_PART);

let urls = 0;
const revoked: string[] = [];

beforeEach(() => {
  urls = 0;
  revoked.length = 0;
  URL.createObjectURL = vi.fn(() => `blob:preview/${++urls}`);
  URL.revokeObjectURL = vi.fn((u: string) => {
    revoked.push(u);
  });
});
afterEach(cleanup);

function renderItem(m: ChatMessage, locale: "en" | "vi" = "en") {
  const transport = createFixtureTransport({});
  const request = vi.spyOn(transport, "request");
  const runtime = {
    platform: "web" as const,
    demo: false,
    transport,
    capabilities: createCapabilities({ chat: "live" }),
    preferences: createPreferences(memoryStorage(), locale),
    openExternal: vi.fn(),
  };
  const fake = createFakeAdapter({}, { status: "signed-in", account: TEST_ACCOUNT });
  useSession.getState().setSession(TEST_ACCOUNT.user, TEST_ACCOUNT.workspace);
  const view = render(
    <RuntimeProvider runtime={runtime}>
      <SignInAdapterProvider adapter={fake.adapter}>
        <MessageItem m={m} names={[]} handlers={{}} />
      </SignInAdapterProvider>
    </RuntimeProvider>,
  );
  return { ...view, request };
}

const chip = () => within(screen.getByRole("list", { name: /Attached files|Tệp đính kèm/ })).getByRole("listitem");

const own = (extra: Partial<ChatMessage>): ChatMessage => ({
  id: "c1",
  text: "Look",
  at: 1,
  author: { kind: "me", name: "Duy" },
  ...extra,
});

const png = (name = "shot.png") => new File([new Uint8Array([137, 80, 78, 71])], name, { type: "image/png" });

describe("the local image store", () => {
  it("keeps only passive raster images", () => {
    expect(isPreviewableImage("image/png")).toBe(true);
    expect(isPreviewableImage("IMAGE/JPEG")).toBe(true);
    expect(isPreviewableImage("image/svg+xml")).toBe(false);
    expect(isPreviewableImage("application/pdf")).toBe(false);
    rememberLocalPreview(OWNER, "/u/svg", new File(["<svg/>"], "a.svg", { type: "image/svg+xml" }));
    expect(localPreview("/u/svg", OWNER)).toBeUndefined();
  });

  it("forgets the oldest image past its bound", () => {
    for (let i = 0; i <= MAX_LOCAL_PREVIEWS; i++) rememberLocalPreview(OWNER, `/u/bound-${i}`, png());
    expect(localPreview("/u/bound-0", OWNER)).toBeUndefined();
    expect(localPreview(`/u/bound-${MAX_LOCAL_PREVIEWS}`, OWNER)).toBeDefined();
  });
});

/** A transport that stores every upload at once, under a reference named after the file. */
const storing: Transport = {
  kind: "web",
  state: () => "connected",
  onState: () => () => {},
  subscribe: () => () => {},
  dispose() {},
  request<T>(_method: string, params?: unknown): Promise<T> {
    const { fileName } = params as { fileName: string };
    return Promise.resolve({ path: `/u/hook/${fileName}`, filename: fileName, mimeType: "image/png" } as T);
  },
} as Transport;

describe("whose images the store keeps", () => {
  it("keeps an image only once it is sent, never one removed or left unsent", async () => {
    const { result } = renderHook(() => useAttachments(storing, "k"));
    act(() => result.current.add([png("kept.png"), png("removed.png")]));
    await waitFor(() => expect(result.current.ready).toHaveLength(2));
    expect(localPreview("/u/hook/kept.png", OWNER)).toBeUndefined();
    const removed = result.current.items.find((a) => a.name === "removed.png");
    act(() => result.current.remove(removed?.id ?? ""));
    act(() => result.current.rememberSent(OWNER));
    expect(localPreview("/u/hook/kept.png", OWNER)).toBeDefined();
    expect(localPreview("/u/hook/removed.png", OWNER)).toBeUndefined();
  });

  it("discards an account's images when it signs out, keeping another's", async () => {
    const mine = OWNER;
    const other = verifiedKey({ ...TEST_ACCOUNT, id: "acc-other", user: { id: "u-other", name: "Minh" } }, PREVIEW_PART);
    rememberLocalPreview(mine, "/u/a", png());
    rememberLocalPreview(other, "/u/b", png());
    await announceSignOut(TEST_ACCOUNT);
    expect(localPreview("/u/a", mine)).toBeUndefined();
    expect(localPreview("/u/b", other)).toBeDefined();
  });

  it("keeps nothing for a sender who is not verified", () => {
    rememberLocalPreview(null, "/u/anon", png());
    expect(localPreview("/u/anon", OWNER)).toBeUndefined();
  });

  it("shows an image only to the verified identity that sent it", () => {
    rememberLocalPreview(OWNER, "/u/own", png());
    const otherWorkspace = verifiedKey({ ...TEST_ACCOUNT, workspace: { id: "ws-other", name: "Other" } }, PREVIEW_PART);
    expect(localPreview("/u/own", otherWorkspace)).toBeUndefined();
    expect(localPreview("/u/own", null)).toBeUndefined();
    expect(localPreview("/u/own", OWNER)).toBeDefined();
  });

  it("clears every image on a conversation, account or workspace change", () => {
    rememberLocalPreview(OWNER, "/u/c", png());
    clearLocalPreviews();
    expect(localPreview("/u/c", OWNER)).toBeUndefined();
  });

  it("never shows an earlier image for a file that is not one under the same reference", () => {
    rememberLocalPreview(OWNER, "/u/same", png());
    rememberLocalPreview(OWNER, "/u/same", new File(["%PDF"], "a.pdf", { type: "application/pdf" }));
    expect(localPreview("/u/same", OWNER)).toBeUndefined();
  });
});

describe("an image a person attached on this device", () => {
  it("shows a thumbnail that opens a larger preview, which Escape closes, without any request", () => {
    rememberLocalPreview(OWNER, "/u/live-1", png());
    const m = own({ media: [{ path: "/u/live-1", filename: "CleanShot 2026.png", mimeType: "image/png" }] });
    const { request } = renderItem(m);
    const thumb = screen.getByRole("button", { name: "Preview CleanShot 2026.png" });
    expect(thumb.getAttribute("aria-busy")).toBe("true");
    const img = thumb.querySelector("img");
    if (!img) throw new Error("no thumbnail image");
    expect(img.getAttribute("src")).toMatch(/^blob:/);
    fireEvent.load(img);
    expect(thumb.getAttribute("aria-busy")).toBe("false");

    thumb.focus();
    fireEvent.click(thumb);
    const dialog = screen.getByRole("dialog", { name: "CleanShot 2026.png" });
    // Named once, by the dialog's title.
    expect(dialog.querySelector("img")?.getAttribute("alt")).toBe("");
    act(() => {
      fireEvent.keyDown(window, { key: "Escape" });
    });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(thumb);
    expect(request).not.toHaveBeenCalled();
    expect(document.body.innerHTML).not.toContain("/u/live-1");
  });

  it("revokes its object URL when the message leaves the page", () => {
    rememberLocalPreview(OWNER, "/u/live-2", png());
    const { unmount } = renderItem(own({ media: [{ path: "/u/live-2", filename: "a.png", mimeType: "image/png" }] }));
    unmount();
    expect(revoked).toEqual(["blob:preview/1"]);
  });

  it("says so in the preview when the larger image does not decode", () => {
    rememberLocalPreview(OWNER, "/u/live-6", png());
    renderItem(own({ media: [{ path: "/u/live-6", filename: "a.png", mimeType: "image/png" }] }));
    fireEvent.click(screen.getByRole("button", { name: "Preview a.png" }));
    const img = screen.getByRole("dialog").querySelector("img");
    if (!img) throw new Error("no preview image");
    fireEvent.error(img);
    expect(screen.getByRole("alert").textContent).toBe("This image couldn't be shown");
  });

  it("falls back to a chip that says so when the image does not decode", () => {
    rememberLocalPreview(OWNER, "/u/live-3", png("bad.png"));
    renderItem(own({ media: [{ path: "/u/live-3", filename: "bad.png", mimeType: "image/png" }] }));
    const img = screen.getByRole("button", { name: "Preview bad.png" }).querySelector("img");
    if (!img) throw new Error("no thumbnail image");
    fireEvent.error(img);
    expect(screen.queryByRole("button", { name: /Preview/ })).toBeNull();
    expect(chip().title).toContain("This image couldn't be shown");
  });

  it("keeps its thumbnail once history takes the message over", () => {
    rememberLocalPreview(OWNER, "/u/live-4", png());
    let s: ChatState = chatReducer(initialChatState, { type: "history", messages: [] });
    s = chatReducer(s, {
      type: "send",
      id: "c1",
      text: "Look",
      at: 1,
      author: { kind: "me", name: "Duy" },
      queued: false,
      media: [{ path: "/u/live-4", filename: "shot.png", mimeType: "image/png" }],
    });
    const mapped = mapHistory(
      {
        messages: [
          {
            id: "h1",
            role: "user",
            content: "Look",
            attachments: [{ filename: "shot.png", mime_type: "image/png", kind: "image", size: 4 }],
          },
        ],
      },
      0,
    );
    s = chatReducer(s, { type: "history", messages: parseHistory(mapped, { ownSession: true }) });
    s = chatReducer(s, { type: "delivery", id: "c1", delivery: "sent" });
    expect(s.local).toHaveLength(0);
    const [landed] = visibleMessages(s);
    if (!landed) throw new Error("message not shown");
    expect(sentFiles(landed)).toEqual([{ kind: "image", name: "shot.png", size: 4, previewRef: "/u/live-4" }]);
    renderItem(landed);
    expect(screen.getByRole("button", { name: "Preview shot.png" }).title).toBe("shot.png · Image · 1 KB");
  });

  it("keeps its thumbnail while the send is still in flight and history already shows it", () => {
    rememberLocalPreview(OWNER, "/u/live-5", png());
    let s: ChatState = chatReducer(initialChatState, { type: "history", messages: [] });
    s = chatReducer(s, {
      type: "send",
      id: "c1",
      text: "Look",
      at: 1,
      author: { kind: "me", name: "Duy" },
      queued: false,
      media: [{ path: "/u/live-5", filename: "shot.png", mimeType: "image/png" }],
    });
    const mapped = mapHistory(
      {
        messages: [
          { id: "h1", role: "user", content: "Look", attachments: [{ filename: "shot.png", mime_type: "image/png", kind: "image" }] },
        ],
      },
      0,
    );
    s = chatReducer(s, { type: "history", messages: parseHistory(mapped, { ownSession: true }) });
    expect(s.local.some((m) => m.landed)).toBe(true);
    const shown = visibleMessages(s);
    expect(shown).toHaveLength(1);
    expect(sentFiles(shown[0] as ChatMessage)[0]?.previewRef).toBe("/u/live-5");
  });

  it("stays a chip after a reload, saying the preview is not kept, in Vietnamese too", () => {
    const mapped = mapHistory(
      {
        messages: [
          { id: "h1", role: "user", content: "Look", attachments: [{ filename: "shot.png", mime_type: "image/png", kind: "image" }] },
        ],
      },
      0,
    );
    const [m] = parseHistory(mapped, { ownSession: true });
    if (!m) throw new Error("history turn not shown");
    renderItem(m, "vi");
    expect(screen.queryByRole("button")).toBeNull();
    expect(chip().title).toContain(convMessages.vi.previewNotKept);
  });

  it("leaves a document as a chip with its kind and size", () => {
    rememberLocalPreview(OWNER, "/u/doc", new File(["%PDF"], "a.pdf", { type: "application/pdf" }));
    renderItem(own({ media: [{ path: "/u/doc", filename: "a.pdf", mimeType: "application/pdf" }] }));
    expect(screen.queryByRole("button")).toBeNull();
    expect(chip().textContent).toBe("a.pdf · Document");
  });
});

describe("preview copy", () => {
  it("exists in English and Vietnamese", () => {
    for (const key of ["previewImage", "previewClose", "previewNotKept", "previewBroken"] as const) {
      expect(convMessages.en[key]).toBeTruthy();
      expect(convMessages.vi[key]).toBeTruthy();
    }
  });
});
