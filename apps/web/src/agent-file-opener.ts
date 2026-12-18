/**
 * The web host's `openAgentFile`: opens a file an agent linked in chat through the BFF's chat
 * file route (`chat.file.open`). A passive file (image, PDF, plain text) is shown in a new tab;
 * anything else is downloaded, never shown. The tab is opened at the click, before the file is
 * read, as browsers only let a click open one; it starts blank, loses its way back to this
 * page (`opener`), and closes again when the file is downloaded instead or the open fails.
 *
 * The tab shows the file from a `blob:` URL, which has this app's origin; the BFF's file answer
 * policy (`default-src 'none'; sandbox`) stays on that answer and does not carry over to it. That
 * is safe only because a tab shows nothing but a passive type the BFF and this opener both
 * checked: an image and text (shown as `text/plain`) run nothing. A PDF relies on the browser's
 * own PDF viewer to keep the document apart from this origin; this opener adds no isolation of
 * its own for it. Every other type, HTML and SVG included, is only ever downloaded.
 */
import type { AgentFileOutcome, AgentFileRequest } from "@dewee/app-core";
import { isPassiveFileType, type OpenedFile, type Transport } from "@dewee/core";

/** How long a file's object URL lives: long enough for the tab or the download to read it. */
export const FILE_URL_LIFETIME_MS = 60_000;

/** The parts of the browser the opener uses, so tests can stand in for them. */
export interface FileOpenerEnv {
  open(url: string, target: string): Window | null;
  document: Document;
  createObjectURL(blob: Blob): string;
  revokeObjectURL(url: string): void;
  setTimeout(run: () => void, ms: number): unknown;
}

const browserEnv = (): FileOpenerEnv => ({
  open: (url, target) => window.open(url, target),
  document,
  createObjectURL: (blob) => URL.createObjectURL(blob),
  revokeObjectURL: (url) => URL.revokeObjectURL(url),
  setTimeout: (run, ms) => window.setTimeout(run, ms),
});

/** The type a text file is shown as in its tab. */
const SHOWN_TEXT = "text/plain; charset=utf-8";

/** An object URL for `blob`, revoked once the tab or the download had time to read it. */
function objectUrl(env: FileOpenerEnv, blob: Blob): string {
  const url = env.createObjectURL(blob);
  env.setTimeout(() => env.revokeObjectURL(url), FILE_URL_LIFETIME_MS);
  return url;
}

/** Closes a tab this opener opened, if it is still open. */
function closeTab(tab: Window | null): void {
  try {
    if (tab && !tab.closed) tab.close();
  } catch {
    // A tab the browser no longer lets this page reach: nothing to close.
  }
}

export function createAgentFileOpener(
  transport: Pick<Transport, "request">,
  env: FileOpenerEnv = browserEnv(),
): (request: AgentFileRequest) => Promise<AgentFileOutcome> {
  return async ({ workspaceId, sessionKey, path }) => {
    // Opened now, at the click; the file is read after. Plain, as `noopener` would hand back no
    // tab to navigate, and then cut off from this page at once.
    const tab = env.open("about:blank", "_blank");
    try {
      if (tab) tab.opener = null;
    } catch {
      // Nothing more to cut off.
    }
    try {
      const file = await transport.request<OpenedFile>("chat.file.open", { workspaceId, sessionKey, path });
      if (tab && !tab.closed && isPassiveFileType(file.mimeType)) {
        // Browsers download Markdown and CSV rather than show them: text is shown as plain text.
        const shown = file.mimeType.startsWith("text/") ? new Blob([file.blob], { type: SHOWN_TEXT }) : file.blob;
        tab.location.href = objectUrl(env, shown);
        return { outcome: "opened" };
      }
      closeTab(tab);
      const url = objectUrl(env, file.blob);
      const anchor = env.document.createElement("a");
      anchor.href = url;
      anchor.download = file.filename;
      anchor.rel = "noopener";
      anchor.hidden = true;
      env.document.body.append(anchor);
      try {
        anchor.click();
      } finally {
        anchor.remove();
      }
      return { outcome: "downloaded", filename: file.filename };
    } catch (error) {
      closeTab(tab);
      throw error;
    }
  };
}
