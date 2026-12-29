// @vitest-environment jsdom
import {
  createCapabilities,
  createFixtureTransport,
  createPreferences,
  type HistoryAttachment,
  mapHistory,
  memoryStorage,
} from "@dewee/core";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type AgentFileOutcome, type AgentFileRequest, RuntimeProvider } from "../../runtime";
import { type ChatState, chatReducer, initialChatState, visibleMessages } from "./chat-reducer";
import { AgentFileOpening, OwnFileOpening } from "./markdown-text";
import { MessageItem } from "./message-item";
import { convMessages } from "./messages";
import { parseHistory } from "./parse";
import { sentFiles } from "./sent-files";
import type { ChatMessage } from "./types";

const SCOPE = { workspaceId: "ws_1", sessionKey: "agent:helper:app:direct:u_1" };

function renderItem(m: ChatMessage, locale: "en" | "vi" = "en", own: typeof SCOPE | null = null) {
  const transport = createFixtureTransport({});
  const request = vi.spyOn(transport, "request");
  const openAgentFile = vi.fn<(r: AgentFileRequest) => Promise<AgentFileOutcome>>(async () => ({ outcome: "opened" }));
  const openExternal = vi.fn();
  const runtime = {
    platform: "web" as const,
    demo: false,
    transport,
    capabilities: createCapabilities({ chat: "live", "agent-files": "live" }),
    preferences: createPreferences(memoryStorage(), locale),
    openExternal,
    openAgentFile,
  };
  const view = render(
    <RuntimeProvider runtime={runtime}>
      <AgentFileOpening.Provider value={SCOPE}>
        <OwnFileOpening.Provider value={own}>
          <MessageItem m={m} names={[]} handlers={{}} />
        </OwnFileOpening.Provider>
      </AgentFileOpening.Provider>
    </RuntimeProvider>,
  );
  return { ...view, request, openAgentFile, openExternal };
}

/** A person's history turn as the server lists it, through the shared mapper and parser every host uses. */
function fromHistory(attachments: unknown[], extra: Record<string, unknown> = {}): ChatMessage {
  const mapped = mapHistory({ messages: [{ id: "h1", role: "user", content: "Read these", attachments, ...extra }] }, 0);
  const [m] = parseHistory(mapped, { ownSession: true });
  if (!m) throw new Error("history turn not shown");
  return m;
}

const chips = () => within(screen.getByRole("list", { name: /Attached files|Tệp đính kèm/ })).getAllByRole("listitem");

describe("the files a person's message carried, after a reload", () => {
  afterEach(cleanup);

  it("shows one chip per history attachment, with its name, kind and size", () => {
    const m = fromHistory([
      { filename: "Q3 final report.pdf", mime_type: "application/pdf", kind: "document", size: 48213 },
      { filename: "shot.png", mime_type: "image/png", kind: "image", size: 3 * 1024 * 1024 },
    ]);
    renderItem(m);
    const [pdf, png] = chips();
    expect(chips()).toHaveLength(2);
    expect(pdf?.textContent).toBe("Q3 final report.pdf · Document · 47 KB");
    expect(pdf?.getAttribute("title")).toBe("Q3 final report.pdf · Document · 47 KB");
    expect(png?.textContent).toBe("shot.png · Image · 3 MB");
    // A kind icon, drawn for sight only.
    expect(pdf?.querySelector("svg")?.getAttribute("aria-hidden")).toBe("true");
  });

  it("names a file without a name by its kind, and formats the size, in Vietnamese too", () => {
    const m = fromHistory([
      { mime_type: "audio/ogg", kind: "audio", size: 2048 },
      { filename: "", kind: "image" },
    ]);
    renderItem(m, "vi");
    const [audio, image] = chips();
    expect(audio?.textContent).toBe(`${convMessages.vi.sharedAudio} · 2 KB`);
    expect(image?.textContent).toBe(convMessages.vi.sharedImage);
    expect(within(screen.getByRole("list", { name: "Tệp đính kèm" })).getAllByRole("listitem")).toHaveLength(2);
  });

  it("offers no way to open or download a chip, and reads no file", () => {
    const m = fromHistory([{ filename: "notes.txt", mime_type: "text/plain", kind: "document", size: 9 }]);
    const { request, openAgentFile, openExternal, container } = renderItem(m);
    const list = screen.getByRole("list", { name: "Attached files" });
    expect(within(list).queryAllByRole("button")).toHaveLength(0);
    expect(within(list).queryAllByRole("link")).toHaveLength(0);
    expect(container.querySelector("a, [href], [tabindex]")).toBeNull();
    fireEvent.click(chips()[0] as HTMLElement);
    fireEvent.doubleClick(chips()[0] as HTMLElement);
    expect(request).not.toHaveBeenCalled();
    expect(openAgentFile).not.toHaveBeenCalled();
    expect(openExternal).not.toHaveBeenCalled();
    // Not the agent card's wording: these files are not kept, so there is no preview to wait for.
    expect(screen.queryByText(/Preview isn't available/)).toBeNull();
  });

  it("shows a name as isolated text: no bidi override survives, and markup stays text", () => {
    const m = fromHistory([
      { filename: "invoice‮fdp.exe", kind: "document" },
      { filename: "<img src=x onerror=alert(1)>.png", kind: "image" },
    ]);
    const { container } = renderItem(m);
    const names = [...container.querySelectorAll("bdi")];
    expect(names).toHaveLength(2);
    expect(names[0]?.textContent).toBe("invoicefdp.exe");
    expect(names[0]?.getAttribute("dir")).toBe("auto");
    expect(container.textContent).not.toMatch(/[‪-‮⁦-⁩‎‏]/);
    expect(container.querySelector("img")).toBeNull();
    expect(names[1]?.textContent).toBe("<img src=x onerror=alert(1)>.png");
  });

  it("keeps a long name whole in the page, for the ellipsis to cut and the title to show in full", () => {
    const long = `${"quarterly-board-pack-".repeat(9)}final.pdf`;
    expect(long.length).toBeGreaterThan(190);
    const m = fromHistory([{ filename: long, kind: "document", size: 1024 }]);
    const { container } = renderItem(m);
    const name = container.querySelector("bdi");
    expect(name?.className).toBe("cv-msg-file-name");
    expect(name?.textContent).toBe(long);
    expect(chips()[0]?.getAttribute("title")).toBe(`${long} · Document · 1 KB`);
  });

  it("leaves an agent's files as they were: its media_refs card, not a person's chip", () => {
    const mapped = mapHistory(
      {
        messages: [
          {
            id: "a1",
            role: "assistant",
            content: "Saved",
            media_refs: [{ kind: "image", mime_type: "image/png", path: "/x/shot.png" }],
            attachments: [{ filename: "forged.pdf", kind: "document", size: 1 }],
          },
        ],
      },
      0,
    );
    const [m] = parseHistory(mapped, {});
    renderItem(m as ChatMessage);
    expect(screen.queryByRole("list", { name: "Attached files" })).toBeNull();
    expect(screen.getByRole("list", { name: "Files from this message" }).textContent).toContain("shot.png");
    expect(document.body.textContent).not.toContain("forged.pdf");
  });
});

describe("a file a message carried is shown once", () => {
  afterEach(cleanup);

  const listed: HistoryAttachment[] = [
    { kind: "document", name: "notes.txt", mimeType: "text/plain", size: 9 },
    { kind: "image", name: "shot.png", mimeType: "image/png", size: 40 },
  ];
  const own = (extra: Partial<ChatMessage>): ChatMessage => ({
    id: "h1",
    author: { kind: "me", name: "Duy" },
    text: "Read these",
    ...extra,
  });

  it("when history lists the files this device remembers sending", () => {
    const m = own({ attachments: listed, fileNames: ["notes.txt", "shot.png"] });
    expect(sentFiles(m)).toEqual([
      { kind: "document", name: "notes.txt", size: 9 },
      { kind: "image", name: "shot.png", size: 40 },
    ]);
    renderItem(m);
    expect(chips()).toHaveLength(2);
  });

  it("matches one remembered name to one listed file, so two files that share a name both stay", () => {
    const twice = own({ attachments: [listed[0] as HistoryAttachment], fileNames: ["notes.txt", "notes.txt", "extra.csv"] });
    expect(sentFiles(twice).map((f) => f.name)).toEqual(["notes.txt", "notes.txt", "extra.csv"]);
    expect(sentFiles(twice)[0]?.size).toBe(9);
  });

  it("matches a remembered name with a bidi mark to the listed one", () => {
    const m = own({ attachments: [listed[0] as HistoryAttachment], fileNames: ["notes‎.txt"] });
    expect(sentFiles(m)).toHaveLength(1);
  });

  it("matches names stored in another Unicode composition", () => {
    const composed = "báo cáo.pdf".normalize("NFC");
    const m = own({ attachments: [{ kind: "document", name: composed }], fileNames: [composed.normalize("NFD")] });
    expect(sentFiles(m)).toHaveLength(1);
  });

  it("matches a remembered name with a format character the server removes and this app keeps", () => {
    // U+0600 and U+06DD are format characters the server drops from a stored name; ZWJ stays on both sides.
    const m = own({
      attachments: [
        { kind: "document", name: "report.pdf" },
        { kind: "image", name: "a\u200db.png" },
      ],
      fileNames: ["re\u0600port\u06dd.pdf", "a\u200db.png"],
    });
    expect(sentFiles(m).map((f) => f.name)).toEqual(["report.pdf", "a\u200db.png"]);
  });

  it("shows a file on its way that has no type as a file, never dropping it", () => {
    const m = own({ media: [{ path: "/uploads/u1/notes.bin", filename: "notes.bin" }] });
    expect(sentFiles(m)).toEqual([{ name: "notes.bin", previewRef: "/uploads/u1/notes.bin" }]);
    renderItem(m);
    expect(chips()[0]?.textContent).toBe("notes.bin · File");
  });

  it("shows a message still on its way by the files it sends, with their kind", () => {
    const m = own({ media: [{ path: "/uploads/u1/shot.png", filename: "shot.png", mimeType: "image/png" }] });
    expect(sentFiles(m)).toEqual([{ kind: "image", name: "shot.png", previewRef: "/uploads/u1/shot.png" }]);
    renderItem(m);
    expect(chips()[0]?.textContent).toBe("shot.png · Image");
    expect(document.body.innerHTML).not.toContain("/uploads/u1");
  });

  it("once a sent message lands in a history that lists its files, in the conversation's state", () => {
    const REF = { path: "/uploads/u1/notes.txt", filename: "notes.txt", mimeType: "text/plain" };
    let s: ChatState = chatReducer(initialChatState, { type: "history", messages: [] });
    s = chatReducer(s, {
      type: "send",
      id: "c1",
      text: "Read these",
      at: 1,
      author: { kind: "me", name: "Duy" },
      queued: false,
      media: [REF],
    });
    const landed = fromHistory([{ filename: "notes.txt", mime_type: "text/plain", kind: "document", size: 9 }]);
    s = chatReducer(s, { type: "history", messages: [landed] });
    const shown = visibleMessages(s);
    expect(shown).toHaveLength(1);
    renderItem(shown[0] as ChatMessage);
    expect(chips()).toHaveLength(1);
    expect(chips()[0]?.textContent).toBe("notes.txt · Document · 1 KB");
  });
});

describe("chip copy", () => {
  it("has every kind label and the unnamed-file label in English and Vietnamese", () => {
    for (const key of ["attachedFiles", "sharedImage", "sharedVideo", "sharedAudio", "sharedDocument", "sharedFile"] as const) {
      expect(convMessages.en[key]).toBeTruthy();
      expect(convMessages.vi[key]).toBeTruthy();
    }
    expect(convMessages.en.sharedFile).toBe("File");
    expect(convMessages.vi.sharedFile).toBe("Tệp");
  });
});

describe("a person's files the server kept a copy of", () => {
  afterEach(cleanup);
  const REF = "/v1/files/~ref/q1W2e3R4t5Y6/attachment";
  const kept = () => fromHistory([{ filename: "notes.pdf", mime_type: "application/pdf", kind: "document", size: 9, path: REF }]);

  it("opens one by its sealed reference, in the person's own conversation", async () => {
    const { openAgentFile } = renderItem(kept(), "en", SCOPE);
    fireEvent.click(within(chips()[0] as HTMLElement).getByRole("button", { name: /notes\.pdf/ }));
    expect(openAgentFile).toHaveBeenCalledWith({ ...SCOPE, path: REF, label: "notes.pdf" });
    await screen.findByRole("status");
  });

  it("says so when the copy is gone", async () => {
    const { openAgentFile } = renderItem(kept(), "en", SCOPE);
    openAgentFile.mockRejectedValueOnce({ code: "NOT_FOUND", message: "gone" });
    fireEvent.click(within(chips()[0] as HTMLElement).getByRole("button"));
    await screen.findByText("This file is no longer available.");
  });

  it("shows an image as a thumbnail read from the server, with no note that it is not kept", () => {
    const m = fromHistory([{ filename: "shot.png", mime_type: "image/png", kind: "image", path: REF }]);
    const { container } = renderItem(m, "en", SCOPE);
    expect(container.querySelector(".md-image")).not.toBeNull();
    expect(
      within(chips()[0] as HTMLElement)
        .getByRole("button")
        .getAttribute("title"),
    ).toBe("shot.png · Image");
  });

  it("stays a plain chip while reading them back is not on here", () => {
    renderItem(kept(), "en", null);
    expect(within(chips()[0] as HTMLElement).queryByRole("button")).toBeNull();
  });

  it("keeps no other path a history answer names", () => {
    for (const path of ["/v1/files/app/u_1/notes.pdf", "https://dewee.sh/v1/files/~ref/a/attachment", "/v1/files/~ref/a/../attachment"]) {
      expect(fromHistory([{ filename: "notes.pdf", kind: "document", path }]).attachments?.[0]?.path).toBeUndefined();
    }
  });
});
