// @vitest-environment jsdom
import { createCapabilities, createFixtureTransport, createPreferences, memoryStorage } from "@dewee/core";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RuntimeProvider } from "../../runtime";
import { AttachedPreview } from "./attached-preview";
import { ImageMosaic, type MosaicImage } from "./image-mosaic";
import { clearLocalPreviews, rememberLocalPreview } from "./local-image-previews";
import mediaCss from "./media.css?raw";
import { SentFileChips } from "./sent-files";
import { TextPreviewDialog } from "./text-preview";
import { MAX_PREVIEW_BYTES, MAX_PREVIEW_ROWS, parseTable, readPreviewText } from "./text-preview-files";

vi.mock("./verified-key", async (load) => ({ ...(await load<typeof import("./verified-key")>()), useVerifiedKey: () => "me" }));

function show(node: ReactNode, locale: "en" | "vi" = "en") {
  const runtime = {
    platform: "web" as const,
    demo: false,
    transport: createFixtureTransport({}),
    capabilities: createCapabilities({ chat: "live" }),
    preferences: createPreferences(memoryStorage(), locale),
    openExternal: vi.fn(),
  };
  return render(<RuntimeProvider runtime={runtime}>{node}</RuntimeProvider>);
}

let made = 0;
beforeEach(() => {
  made = 0;
  URL.createObjectURL = vi.fn(() => `blob:media/${++made}`);
  URL.revokeObjectURL = vi.fn();
});
afterEach(() => {
  cleanup();
  clearLocalPreviews();
});

const images = (n: number): MosaicImage[] =>
  Array.from({ length: n }, (_, i) => ({
    name: `shot-${i + 1}.png`,
    source: new Blob(["x"], { type: "image/png" }),
    tile: (open) => (
      <button type="button" onClick={open}>
        tile {i + 1}
      </button>
    ),
  }));

describe("an image mosaic", () => {
  it("shows four tiles, and reaches the rest from the last one", () => {
    const { container } = show(<ImageMosaic images={images(6)} />);
    expect(container.querySelector(".cv-mosaic")?.getAttribute("data-count")).toBe("4");
    expect(screen.queryByText("tile 5")).toBeNull();
    // The tile under "+2" takes no focus of its own.
    expect(screen.getByText("tile 4").closest("[inert]")).toBeTruthy();
    expect(screen.getByText("tile 3").closest("[inert]")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Show more images (+2)" }));
    expect(screen.getByRole("dialog", { name: "shot-4.png" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Next image" }));
    expect(screen.getByRole("dialog", { name: "shot-5.png" })).toBeTruthy();
  });

  it("moves with the arrows, stops at the ends, zooms from 100% to 400%, turns and closes", () => {
    show(<ImageMosaic images={images(2)} />);
    const opener = screen.getByText("tile 1");
    opener.focus();
    fireEvent.click(opener);
    const dialog = () => screen.getByRole("dialog");
    const key = (k: string) => fireEvent.keyDown(document.activeElement as Element, { key: k });
    key("ArrowLeft");
    expect(dialog().getAttribute("aria-label")).toBe("shot-1.png");
    key("ArrowRight");
    expect(dialog().getAttribute("aria-label")).toBe("shot-2.png");
    // Focus stayed inside, so the keys still work.
    key("ArrowRight");
    expect(dialog().getAttribute("aria-label")).toBe("shot-2.png");
    for (let i = 0; i < 9; i++) key("+");
    expect(screen.getByRole("group", { name: "Image shot-2.png, 400% zoom" })).toBeTruthy();
    // A zoomed image's frame keeps the arrows for panning.
    key("ArrowLeft");
    expect(dialog().getAttribute("aria-label")).toBe("shot-2.png");
    key("0");
    key("r");
    expect(dialog().querySelector("img")?.style.transform).toContain("rotate(90deg)");
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(opener);
  });

  it("keeps focus in the content when a zoom button reaches its limit", () => {
    show(<ImageMosaic images={images(2)} />);
    fireEvent.click(screen.getByText("tile 1"));
    const zoomIn = screen.getByRole("button", { name: "Zoom in" });
    zoomIn.focus();
    for (let i = 0; i < 4; i++) fireEvent.click(zoomIn);
    expect(document.activeElement).toBe(screen.getByRole("group", { name: "Image shot-1.png, 400% zoom" }));
  });

  it("keeps the arrow keys working past an image that has none", async () => {
    const [first, second] = images(2) as [MosaicImage, MosaicImage];
    show(<ImageMosaic images={[first, { ...second, source: async () => "No image" }]} />);
    fireEvent.click(screen.getByText("tile 1"));
    fireEvent.click(screen.getByRole("button", { name: "Next image" }));
    expect((await screen.findByRole("alert")).textContent).toBe("No image");
    expect(document.activeElement?.getAttribute("role")).toBe("group");
    fireEvent.keyDown(document.activeElement as Element, { key: "ArrowLeft" });
    expect(screen.getByRole("dialog", { name: "shot-1.png" })).toBeTruthy();
  });

  it("lets the zoomed image grow past the single preview's size caps", () => {
    const rule = mediaCss.match(/\.cv-lightbox-frame img \{[^}]*\}/)?.[0];
    expect(rule).toContain("max-width: none");
    expect(rule).toContain("max-height: none");
  });

  it("says why an image that can't be read has none", async () => {
    show(<ImageMosaic images={[{ ...(images(1)[0] as MosaicImage), source: async () => "You can't see this image" }]} />, "vi");
    fireEvent.click(screen.getByText("tile 1"));
    expect((await screen.findByRole("alert")).textContent).toBe("You can't see this image");
    expect((screen.getByRole("button", { name: "Phóng to" }) as HTMLButtonElement).disabled).toBe(true);
  });
});

describe("a text file's preview", () => {
  const dialog = (name: string, body: string, type: string) =>
    show(<TextPreviewDialog blob={new Blob([body], { type })} name={name} onClose={() => {}} />);

  it("shows markup and scripts as their source, never as elements", async () => {
    const source = '<script>window.pwned = 1</script><img src=x onerror="alert(1)"><a href="javascript:alert(1)">x</a>';
    dialog("page.html", source, "text/html");
    expect(await screen.findByText(source)).toBeTruthy();
    expect(screen.getByRole("dialog").querySelector("script, img, a, iframe")).toBeNull();
    expect((window as unknown as { pwned?: number }).pwned).toBeUndefined();
  });

  it("shows a CSV file as a table of text", async () => {
    dialog("a.csv", 'name,note\n"Lan, A","=1+1 ""quoted""\nsecond line"\n', "text/csv");
    const rows = within(await screen.findByRole("table")).getAllByRole("row");
    expect(rows).toHaveLength(2);
    expect([...(rows[1]?.querySelectorAll("td") ?? [])].map((c) => c.textContent)).toEqual(["Lan, A", '=1+1 "quoted"\nsecond line']);
  });

  it("has a state for a file that is not text and for an empty one", async () => {
    dialog("bin.txt", "a\0b", "text/plain");
    expect((await screen.findByRole("alert")).textContent).toMatch(/isn't readable as text/);
    cleanup();
    dialog("empty.txt", "", "text/plain");
    expect(await screen.findByText("This file has no text")).toBeTruthy();
  });

  it("reads only the start of a large file, without failing on a split character", async () => {
    const read = await readPreviewText(new Blob(["a", "é".repeat(MAX_PREVIEW_BYTES)]));
    expect(read?.cut).toBe(true);
    expect(read?.text.endsWith("é")).toBe(true);
    expect(await readPreviewText(new Blob([new Uint8Array([0xff, 0xfe, 0x41])]))).toBeNull();
  });

  it("shows characters that reorder text by their code", async () => {
    expect((await readPreviewText(new Blob(["a\u202eb"])))?.text).toBe("a⟨U+202E⟩b");
  });

  it("bounds a table's rows", () => {
    const table = parseTable("a\n".repeat(MAX_PREVIEW_ROWS + 5), ",");
    expect(table.rows).toHaveLength(MAX_PREVIEW_ROWS);
    expect(table.cut).toBe(true);
  });
});

describe("previews of files this device holds", () => {
  it("opens a sent text file from its chip", async () => {
    rememberLocalPreview("me", "/u/1", new File(["hello there"], "snippet.txt", { type: "text/plain" }));
    show(<SentFileChips files={[{ name: "snippet.txt", kind: "document", previewRef: "/u/1" }]} />);
    fireEvent.click(screen.getByRole("button", { name: /snippet\.txt/ }));
    expect(await screen.findByText("hello there")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Download" })).toBeNull();
  });

  it("tiles two or more sent images, and keeps the other files as chips", () => {
    for (const n of [1, 2]) rememberLocalPreview("me", `/u/${n}`, new File(["x"], `${n}.png`, { type: "image/png" }));
    const { container } = show(
      <SentFileChips
        files={[
          { name: "1.png", kind: "image", previewRef: "/u/1" },
          { name: "a.pdf", kind: "document" },
          { name: "2.png", kind: "image", previewRef: "/u/2" },
        ]}
      />,
    );
    expect(container.querySelectorAll(".cv-mosaic-tile")).toHaveLength(2);
    expect(within(screen.getByRole("list", { name: "Attached files" })).getAllByRole("listitem")).toHaveLength(1);
  });

  it("previews a file before it is sent, only when it has a preview", async () => {
    show(<AttachedPreview file={new File(["# Title"], "notes.md")} name="notes.md" />);
    fireEvent.click(screen.getByRole("button", { name: "Preview notes.md" }));
    expect(await screen.findByText("# Title")).toBeTruthy();
    cleanup();
    for (const file of [new File(["x"], "a.pdf", { type: "application/pdf" }), new File(["<svg/>"], "a.svg", { type: "image/svg+xml" })]) {
      const { container } = show(<AttachedPreview file={file} name={file.name} />);
      expect(container.querySelector("button")).toBeNull();
      cleanup();
    }
  });
});

describe("local playback", () => {
  beforeEach(() => {
    vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
    vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(() => {});
  });
  afterEach(() => vi.restoreAllMocks());

  it.each(["audio/ogg", "audio/webm;codecs=opus", "audio/mp4"])("plays %s only after choosing Preview, and stops on Escape", (type) => {
    const file = new File(["sample"], "memo", { type });
    show(<AttachedPreview file={file} name={file.name} />);
    expect(made).toBe(0);
    fireEvent.click(screen.getByRole("button", { name: "Preview memo" }));
    const audio = screen.getByRole("dialog").querySelector("audio");
    expect(audio?.controls).toBe(true);
    expect(audio?.autoplay).toBe(false);
    expect(audio?.src).toBe("blob:media/1");
    fireEvent.keyDown(window, { key: "Escape" });
    expect(audio?.pause).toHaveBeenCalledOnce();
    expect(audio?.hasAttribute("src")).toBe(false);
    expect(URL.revokeObjectURL).toHaveBeenCalledWith("blob:media/1");
  });

  it("shows a local sent video, handles an unsupported codec and leaves picture-in-picture on unmount", () => {
    const file = new File(["video"], "clip.mp4", { type: "video/mp4" });
    rememberLocalPreview("me", "/u/clip", file);
    const { unmount } = show(<SentFileChips files={[{ name: file.name, kind: "video", previewRef: "/u/clip" }]} />, "vi");
    fireEvent.click(screen.getByRole("button", { name: /clip.mp4/ }));
    const video = screen.getByRole("dialog").querySelector("video");
    if (!video) throw new Error("Missing video");
    expect(video.src).toBe("blob:media/1");
    expect(video.playsInline).toBe(true);
    const exit = vi.fn(async () => {});
    Object.defineProperties(document, {
      pictureInPictureElement: { value: video, configurable: true },
      exitPictureInPicture: { value: exit, configurable: true },
    });
    try {
      fireEvent.error(video);
      expect(screen.getByRole("alert").textContent).toContain("không phát được");
      unmount();
      expect(exit).toHaveBeenCalledOnce();
      expect(video.pause).toHaveBeenCalledOnce();
      expect(URL.revokeObjectURL).toHaveBeenCalledOnce();
    } finally {
      Reflect.deleteProperty(document, "pictureInPictureElement");
      Reflect.deleteProperty(document, "exitPictureInPicture");
    }
  });

  it("never plays playlists, unverified bytes or history metadata", () => {
    rememberLocalPreview("someone-else", "/u/other", new Blob(["x"], { type: "audio/mpeg" }));
    rememberLocalPreview("me", "/u/list", new Blob(["#EXTM3U"], { type: "audio/x-mpegurl" }));
    const { container } = show(
      <SentFileChips
        files={[
          { name: "other.mp3", kind: "audio", previewRef: "/u/other" },
          { name: "list.m3u", kind: "audio", previewRef: "/u/list" },
          { name: "remote.mp4", path: "/file", kind: "video", mimeType: "video/mp4" },
        ]}
      />,
    );
    expect(container.querySelector("button, audio, video")).toBeNull();
    expect(made).toBe(0);
  });
});
