import { type HistoryAttachment, shownFileName } from "@dewee/core";
import { Icon } from "@dewee/ui";
import { useLocale, useT } from "../../runtime";
import { formatBytes } from "../start/build-info";
import { convMessages } from "./messages";
import type { ChatMessage } from "./types";

/** One file a person's message carried, as its chip shows it. An empty name shows the kind instead. */
export interface SentFile {
  kind?: HistoryAttachment["kind"];
  name: string;
  size?: number;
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
  }));
  const remembered: SentFile[] = m.fileNames
    ? m.fileNames.map((name) => ({ name: shownFileName(name) }))
    : (m.media ?? []).map((f) => ({ ...kindOfType(f.mimeType), name: shownFileName(f.filename) }));
  // Compared in one Unicode composition and without format characters (ZWNJ and ZWJ kept): the
  // server stores a name composed differently, and removes every format character, not only
  // those `shownFileName` removes.
  const key = (f: SentFile) => f.name.normalize("NFC").replace(FORMAT_CHARS, "");
  const unmatched = new Map<string, number>();
  for (const f of listed) unmatched.set(key(f), (unmatched.get(key(f)) ?? 0) + 1);
  const rest = remembered.filter((f) => {
    const left = unmatched.get(key(f)) ?? 0;
    if (left === 0) return true;
    unmatched.set(key(f), left - 1);
    return false;
  });
  return [...listed, ...rest];
}

/**
 * The files a person's message carried, as chips: a kind icon, the name (or the kind when the name
 * is empty) and the size when known. Display only: uploaded files are not kept after the turn,
 * so a chip has no open or download action and reads no file. The name is shown as text,
 * isolated from the text around it, and ends in an ellipsis when long; its full form stays in the
 * chip's title and in the text a screen reader reads.
 */
export function SentFileChips({ files }: { files: SentFile[] }) {
  const t = useT(convMessages);
  const locale = useLocale();
  if (!files.length) return null;
  return (
    <ul className="cv-msg-files row wrap small" aria-label={t("attachedFiles")}>
      {files.map((f, i) => {
        const kind = f.kind ? t(KIND_LABEL[f.kind]) : t("sharedFile");
        const size = f.size === undefined ? "" : formatBytes(f.size, locale);
        const title = [f.name || kind, f.name ? kind : "", size].filter(Boolean).join(" · ");
        return (
          // biome-ignore lint/suspicious/noArrayIndexKey: two files may share a name; the list never reorders
          <li key={i} className="cv-msg-file" title={title}>
            <Icon name={f.kind ? KIND_ICON[f.kind] : "file"} size={14} className="cv-msg-file-icon" />
            <bdi className="cv-msg-file-name" dir="auto">
              {f.name || kind}
            </bdi>
            {f.name && <span className="sr"> · {kind}</span>}
            {size && <span className="cv-msg-file-size muted"> · {size}</span>}
          </li>
        );
      })}
    </ul>
  );
}
