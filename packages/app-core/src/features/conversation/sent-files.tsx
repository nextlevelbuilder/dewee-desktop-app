import { type HistoryAttachment, mayBeChatImage, shownFileName } from "@dewee/core";
import { Icon } from "@dewee/ui";
import { useContext, useState } from "react";
import { useLocale, useRuntime, useT } from "../../runtime";
import { formatBytes } from "../start/build-info";
import { DeliveredImage, useDeliveredRead } from "./delivered-image";
import { ImageMosaic, type MosaicImage } from "./image-mosaic";
import { isPreviewableImage, localPreview, PREVIEW_PART } from "./local-image-previews";
import { OwnFileOpening, useFileOpen } from "./markdown-text";
import { mediaMessages } from "./media-messages";
import { convMessages } from "./messages";
import { SentImagePreview } from "./sent-image-preview";
import { TextPreviewDialog } from "./text-preview";
import type { ChatMessage } from "./types";
import { useVerifiedKey } from "./verified-key";

/** One file a person's message carried, as its chip shows it. An empty name shows the kind instead. */
export interface SentFile {
  kind?: HistoryAttachment["kind"];
  name: string;
  size?: number;
  /** The upload reference of a file sent from this device, whose bytes may still be here to preview. */
  previewRef?: string;
  mimeType?: string;
  /** The sealed reference the server reads its kept copy back by. */
  path?: string;
}

const KIND_LABEL = {
  image: "sharedImage",
  video: "sharedVideo",
  audio: "sharedAudio",
  document: "sharedDocument",
} as const;

/** Unicode format characters other than ZWNJ and ZWJ, which a name needs to read as written. */
const FORMAT_CHARS = /(?![\u200c\u200d])\p{Cf}/gu;

const KIND_ICON = { image: "image", video: "video", audio: "audio", document: "file" } as const;

/** A sent file's kind by its type's major part, when that names one; otherwise none (shown as a file). */
function kindOfType(mimeType: string | undefined): { kind?: HistoryAttachment["kind"] } {
  const major = mimeType?.split("/")[0];
  return major === "image" || major === "video" || major === "audio" ? { kind: major } : mimeType ? { kind: "document" } : {};
}

/**
 * The files a person's message carried, each once: the files history lists (`attachments`, with
 * kind and size), then those this device remembers sending (`fileNames`, or the turn's `media`)
 * that history does not list already. A remembered name is matched to one listed file of the same
 * name, so two files that share a name both stay.
 */
export function sentFiles(m: ChatMessage): SentFile[] {
  const listed: SentFile[] = (m.attachments ?? []).map((a) => ({
    kind: a.kind,
    name: shownFileName(a.name),
    ...(a.size === undefined ? {} : { size: a.size }),
    // Only a kept copy is read back, and its type says whether it has a thumbnail.
    ...(a.path ? { path: a.path, ...(a.mimeType ? { mimeType: a.mimeType } : {}) } : {}),
  }));
  const remembered: SentFile[] = m.fileNames
    ? m.fileNames.map((name, i) => withRef({ name: shownFileName(name) }, m.fileRefs?.[i]))
    : (m.media ?? []).map((f) => withRef({ ...kindOfType(f.mimeType), name: shownFileName(f.filename) }, f.path));
  // Compared in one Unicode composition and without format characters (ZWNJ and ZWJ kept): the
  // server stores a name composed differently, and removes every format character, not only
  // those `shownFileName` removes.
  const key = (f: SentFile) => f.name.normalize("NFC").replace(FORMAT_CHARS, "");
  const claimed = new Set<number>();
  const rest = remembered.filter((f) => {
    // A remembered file history lists already gives that listed file its upload reference.
    const i = listed.findIndex((l, n) => !claimed.has(n) && key(l) === key(f));
    if (i < 0) return true;
    claimed.add(i);
    const l = listed[i];
    if (l && f.previewRef) listed[i] = { ...l, previewRef: f.previewRef };
    return false;
  });
  return [...listed, ...rest];
}

/** `f` with the upload reference `ref`, when there is one. */
function withRef(f: SentFile, ref: string | undefined): SentFile {
  return ref ? { ...f, previewRef: ref } : f;
}

/**
 * The files a person's message carried. Two or more images are a mosaic above the other files,
 * with one lightbox over all of them. A text file this device still holds opens in a preview.
 * An image this device still holds (sent from here, not
 * yet reloaded) is a thumbnail that opens a larger preview (`SentImagePreview`). A file the
 * server kept a copy of (`path`), while reading it back is on here (`OwnFileOpening`), is a chip
 * that opens it, and an image among them also a thumbnail read from the server
 * (`DeliveredImage`). Every other file is a chip with a kind icon, the name (or the kind when the
 * name is empty) and the size when known, with no open or download action, and an image chip says
 * its preview is not kept after a reload. The name is shown as text, isolated from the text
 * around it, and ends in an ellipsis when long; its full form stays in the chip's title and in
 * the text a screen reader reads.
 */
export function SentFileChips({ files }: { files: SentFile[] }) {
  const t = useT(convMessages);
  const t2 = useT(mediaMessages);
  const locale = useLocale();
  /** Who is looking: only images this verified identity sent are previewed. */
  const viewer = useVerifiedKey(PREVIEW_PART);
  const scope = useContext(OwnFileOpening);
  const { openAgentFile } = useRuntime();
  const readable = !!(scope && openAgentFile);
  const { open, busy, status } = useFileOpen(scope, readable && files.some((f) => f.path));
  /** Files whose image did not decode: shown as a chip that says so. */
  const [broken, setBroken] = useState<ReadonlySet<number>>(() => new Set());
  const readImage = useDeliveredRead(scope);
  /** The text file whose preview is open. */
  const [reading, setReading] = useState<number>();
  if (!files.length) return null;
  const kindOf = (f: SentFile) => (f.kind ? t(KIND_LABEL[f.kind]) : t("sharedFile"));
  const sizeOf = (f: SentFile) => (f.size === undefined ? "" : formatBytes(f.size, locale));
  const detailsOf = (f: SentFile) => [f.name ? kindOf(f) : "", sizeOf(f)].filter(Boolean).join(" · ");
  const held = (f: SentFile, i: number) => (broken.has(i) ? undefined : localPreview(f.previewRef, viewer));
  const fail = (i: number) => setBroken((s) => new Set(s).add(i));

  const images = files.flatMap((f, i): (MosaicImage & { index: number })[] => {
    const label = f.name || kindOf(f);
    const blob = held(f, i);
    const path = readable ? f.path : undefined;
    const download = path ? () => open(path, label) : undefined;
    if (blob && isPreviewableImage(blob.type)) {
      const details = detailsOf(f);
      return [
        {
          index: i,
          name: label,
          details,
          source: blob,
          download,
          tile: (onOpen) => <SentImagePreview blob={blob} name={label} details={details} onError={() => fail(i)} onOpen={onOpen} />,
        },
      ];
    }
    if (blob || !path || !scope || f.kind !== "image" || !mayBeChatImage(f)) return [];
    return [
      {
        index: i,
        name: label,
        source: readImage(path),
        download,
        tile: (onOpen) => <DeliveredImage scope={scope} path={path} name={label} onOpen={onOpen} />,
      },
    ];
  });
  // One image keeps its own thumbnail, beside its chip.
  const tiled = new Set(images.length > 1 ? images.map((image) => image.index) : []);

  return (
    <>
      {tiled.size > 0 && <ImageMosaic images={images} />}
      <ul className="cv-msg-files row wrap small" aria-label={t("attachedFiles")}>
        {files.map((f, i) => {
          const kind = kindOf(f);
          const size = sizeOf(f);
          const label = f.name || kind;
          const blob = held(f, i);
          // A tiled image the server kept still has its chip, which opens the file.
          if (tiled.has(i) && (blob || !readable || !f.path)) return null;
          if (blob && isPreviewableImage(blob.type)) {
            return (
              // biome-ignore lint/suspicious/noArrayIndexKey: two files may share a name; the list never reorders
              <li key={i} className="cv-msg-thumb-item">
                <SentImagePreview
                  blob={blob}
                  name={label}
                  details={detailsOf(f)}
                  onError={() => fail(i)}
                  download={readable && f.path ? () => open(f.path as string, label) : undefined}
                />
              </li>
            );
          }
          const path = readable ? f.path : undefined;
          const image = !tiled.has(i) && !blob && f.kind === "image" && mayBeChatImage(f);
          const note = broken.has(i) ? t("previewBroken") : f.kind === "image" && !path ? t("previewNotKept") : "";
          const title = [label, f.name ? kind : "", size, note].filter(Boolean).join(" · ");
          const chip = (
            <>
              <Icon name={f.kind ? KIND_ICON[f.kind] : "file"} size={14} className="cv-msg-file-icon" />
              <bdi className="cv-msg-file-name" dir="auto">
                {label}
              </bdi>
              {f.name && <span className="sr"> · {kind}</span>}
              {size && <span className="cv-msg-file-size muted"> · {size}</span>}
            </>
          );
          if (blob) {
            return (
              // biome-ignore lint/suspicious/noArrayIndexKey: two files may share a name; the list never reorders
              <li key={i}>
                <button
                  type="button"
                  className="cv-msg-file cv-msg-file-open"
                  title={[title, t2("previewFile", { name: label })].join(" · ")}
                  aria-haspopup="dialog"
                  onClick={() => setReading(i)}
                >
                  {chip}
                </button>
                {reading === i && (
                  <TextPreviewDialog
                    blob={blob}
                    name={label}
                    details={detailsOf(f)}
                    download={path ? () => open(path, label) : undefined}
                    onClose={() => setReading(undefined)}
                  />
                )}
              </li>
            );
          }
          if (!path) {
            return (
              // biome-ignore lint/suspicious/noArrayIndexKey: two files may share a name; the list never reorders
              <li key={i} className="cv-msg-file" title={title}>
                {chip}
              </li>
            );
          }
          return (
            // biome-ignore lint/suspicious/noArrayIndexKey: two files may share a name; the list never reorders
            <li key={i} className={image ? "cv-msg-thumb-item" : undefined}>
              {image && scope && <DeliveredImage scope={scope} path={path} name={label} download={() => open(path, label)} />}
              <button
                type="button"
                className="cv-msg-file cv-msg-file-open"
                title={title}
                aria-busy={busy.has(path)}
                onClick={() => open(path, label)}
              >
                {chip}
              </button>
            </li>
          );
        })}
      </ul>
      {status}
    </>
  );
}
