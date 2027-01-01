import {
  agentFileBaseName,
  type FileOpenFailure,
  fileOpenFailure,
  isAbortError,
  isAgentFilePath,
  withoutFileToken,
  withoutFileTokens,
} from "@dewee/core";
import { Button, Icon } from "@dewee/ui";
import { createContext, Fragment, type ReactNode, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { useAvailability, useRuntime, useT } from "../../runtime";
import { useSession } from "../../shell/session";
import { useServerOrigin } from "../start/sign-in-adapter";
import { useCertificateCopy } from "../start/use-certificate-warning";
import { DeliveredImage, useDeliveredRead } from "./delivered-image";
import { ImageMosaic } from "./image-mosaic";
import { markdownMessages } from "./messages";
import { splitMentions } from "./ui-helpers";

/**
 * Message text as a safe subset of GitHub-flavoured markdown: paragraphs, headings,
 * bold/italic/strike, inline and fenced code, bullet, numbered and task lists (nested by
 * indentation), block quotes, tables and links. It builds React elements only: raw HTML in
 * the text stays text, nothing is injected as markup, and no remote resource loads (an image
 * is shown as a link to it). Links open outside the app, and only http and https links to a
 * host, with no user name or password in them, are links at all: the same rule the desktop
 * host applies before it opens one. Any other link shows its label as plain text and never its
 * target: the server signs file links (`/v1/files/...?ft=...`) as it delivers a message, so a
 * target can hold a token and a server path. The token is taken off every file URL before the
 * text is parsed, so it is never shown, put in an attribute or copied. A link opens the URL it
 * shows, with one exception: in text an agent's run delivered (never a person's), a link to the
 * signed-in server's own file routes (`/v1/files/`, `/v1/media/`), on exactly the origin the
 * host's verified session names, opens with the token the server signed into it, which only
 * the click handler holds (`signedFileOpening`); the shared relay parsing now takes every token
 * off before text reaches here, so that applies only to text that still holds one. Any other link, to any host, from anyone in
 * the room, never carries a reader's token. A file the message holds is shown as an attachment
 * under it, by name.
 *
 * In an agent's text in the person's own conversation, while the server offers it
 * (`AgentFileOpening`), a server-relative agent file path (`/v1/files/...`, `isAgentFilePath`),
 * as a link's target or as bare text, is a button named after the file that opens it through
 * the host (`openAgentFile`). So is a link to that path on exactly the signed-in server's origin
 * (`serverFilePath`), which the relay delivers without its token. The path is never shown or put in an attribute: only the click
 * handler holds it, and every click asks the server again.
 *
 * Text may still be arriving: every prefix of a message renders. A fence that has not closed
 * yet is code up to the end, and an unfinished emphasis, code span or link stays plain text.
 */

export type Block =
  | { t: "p"; text: string }
  | { t: "h"; level: number; text: string }
  | { t: "code"; lang: string; text: string }
  | { t: "quote"; blocks: Block[] }
  | { t: "list"; ordered: boolean; start: number; items: ListItem[] }
  | { t: "table"; head: string[]; rows: string[][] }
  | { t: "hr" };

interface ListItem {
  /** A GitHub task item: `- [x] done` or `- [ ] open`. */
  task?: "done" | "open";
  blocks: Block[];
}

/** Only the prefix: the closing # run comes off in code (`headingText`), so matching stays linear. */
export const HEADING = /^(#{1,6})[ \t]+([\s\S]*)$/;
const BULLET = /^(\s*)([-*+])(\s+)([\s\S]*)$/;
const NUMBERED = /^(\s*)(\d{1,9})([.)])(\s+)([\s\S]*)$/;
export const RULE = /^\s*([-*_])(\s*\1){2,}\s*$/;
/** One cell of a table's delimiter row, already trimmed: `---`, `:--`, `--:` or `:-:`. */
const SEP_CELL = /^:?-+:?$/;
export const TASK = /^\[([ xX])\](?:\s+([\s\S]*))?$/;
export const QUOTE = /^\s*>/;
/** A language name is only ever shown as a label, and only when it looks like one. */
const LANG = /^[\w#+.-]{1,24}$/;
/** Quotes and lists inside quotes and lists: deeper than this is shown as plain text. */
export const MAX_DEPTH = 6;

export interface Fence {
  char: string;
  len: number;
  lang: string;
}

export function fenceStart(line: string): Fence | null {
  const m = /^\s*(`{3,}|~{3,})([\s\S]*)$/.exec(line);
  if (!m) return null;
  const run = m[1] ?? "";
  const info = (m[2] ?? "").trim();
  // A backtick fence's info string has no backtick: "```x```" is inline code, not a fence.
  if (run[0] === "`" && info.includes("`")) return null;
  const word = info.split(/\s+/)[0] ?? "";
  return { char: run[0] ?? "`", len: run.length, lang: LANG.test(word) ? word : "" };
}

/** Only a bare fence of the same character, at least as long, closes a block. */
export function closesFence(line: string, f: Fence): boolean {
  const m = /^\s*(`{3,}|~{3,})\s*$/.exec(line);
  return !!m && (m[1] ?? "")[0] === f.char && (m[1] ?? "").length >= f.len;
}

/** Width of a line's leading whitespace, a tab counting as four columns. */
function indentOf(line: string): number {
  let n = 0;
  for (const c of line) {
    if (c === " ") n++;
    else if (c === "\t") n += 4;
    else break;
  }
  return n;
}

/** Removes up to `cols` columns of leading whitespace; a tab wider than what is left keeps the rest as spaces. */
function dedent(line: string, cols: number): string {
  let n = 0;
  let i = 0;
  while (i < line.length && n < cols) {
    const c = line[i];
    if (c === " ") n++;
    else if (c === "\t") {
      if (n + 4 > cols) return " ".repeat(n + 4 - cols) + line.slice(i + 1);
      n += 4;
    } else break;
    i++;
  }
  return line.slice(i);
}

export interface Marker {
  ordered: boolean;
  indent: number;
  /** Column where the item's text starts; continuation lines are dedented to it. */
  col: number;
  start: number;
  text: string;
}

/** A list item as typed: its first line's text, then the lines under it. */
interface RawItem {
  text: string;
  rest: string[];
  col: number;
  /** The least indentation among the lines under it, code inside a fence aside. */
  least: number;
}

export function marker(line: string): Marker | null {
  const b = BULLET.exec(line);
  if (b) {
    const indent = indentOf(b[1] ?? "");
    return { ordered: false, indent, col: indent + 1 + (b[3] ?? " ").length, start: 1, text: b[4] ?? "" };
  }
  const n = NUMBERED.exec(line);
  if (n) {
    const indent = indentOf(n[1] ?? "");
    const num = n[2] ?? "1";
    return { ordered: true, indent, col: indent + num.length + 1 + (n[4] ?? " ").length, start: Number(num), text: n[5] ?? "" };
  }
  return null;
}

/** Where each cell of a table row is in the line, without the spaces around it. */
export function cellRanges(line: string): (readonly [start: number, end: number])[] {
  let from = line.length - line.trimStart().length;
  let to = line.trimEnd().length;
  if (line[from] === "|") from++;
  if (to > from && line[to - 1] === "|") to--;
  const out: (readonly [number, number])[] = [];
  for (let i = from; i <= to; i++) {
    if (i < to && (line[i] !== "|" || line[i - 1] === "\\")) continue;
    const cell = line.slice(from, i);
    const start = from + cell.length - cell.trimStart().length;
    out.push([start, start + cell.trim().length]);
    from = i + 1;
  }
  return out;
}

const cells = (line: string) => cellRanges(line).map(([a, b]) => line.slice(a, b).replace(/\\\|/g, "|"));

/** A heading's text: trimmed, without a closing run of # that stands apart from it ("# C#" keeps its #). */
export function headingText(raw: string): string {
  const s = raw.trim();
  let end = s.length;
  while (end > 0 && s[end - 1] === "#") end--;
  if (end === s.length || (end > 0 && s[end - 1] !== " " && s[end - 1] !== "\t")) return s;
  return s.slice(0, end).trim();
}

/**
 * Whether a line and the one under it start a table: the line has a pipe, and the next is a
 * delimiter row with a pipe and as many cells as the line, as on GitHub. Checked cell by cell
 * rather than with one pattern, so a line full of spaces costs its length, not its square.
 */
export function tableStart(line: string, next: string | undefined): boolean {
  if (!line.includes("|") || !next?.includes("|")) return false;
  const sep = cells(next);
  return sep.length === cells(line).length && sep.every((c) => SEP_CELL.test(c));
}

/**
 * A line that ends the paragraph above it. A rule right under text is a rule: setext
 * headings (text underlined with --- or ===) are not supported, unlike on GitHub. A numbered
 * line ends a paragraph only when it counts from 1, as in CommonMark: "born in\n1990. Then"
 * stays one paragraph.
 */
function startsBlock(line: string, next: string | undefined): boolean {
  const m = marker(line);
  return (
    !!fenceStart(line) ||
    HEADING.test(line) ||
    RULE.test(line) ||
    QUOTE.test(line) ||
    (!!m && (!m.ordered || m.start === 1)) ||
    tableStart(line, next)
  );
}

function listItem(lines: string[], depth: number): ListItem {
  const first = lines[0] ?? "";
  const task = TASK.exec(first);
  const body = task ? [task[2] ?? "", ...lines.slice(1)] : lines;
  const blocks = parseBlocks(body.join("\n"), depth + 1);
  if (!task) return { blocks };
  return { task: task[1] === " " ? "open" : "done", blocks };
}

/** Splits text into blocks. Exported for tests. */
export function parseBlocks(src: string, depth = 0): Block[] {
  if (depth >= MAX_DEPTH) return src.trim() ? [{ t: "p", text: src }] : [];
  const lines = src.replace(/\r\n?/g, "\n").split("\n");
  const out: Block[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i] ?? "";
    if (!line.trim()) {
      i++;
      continue;
    }
    const fence = fenceStart(line);
    if (fence) {
      const body: string[] = [];
      // The code keeps its own indentation: only as much as the opening fence was indented goes.
      const indent = indentOf(line);
      i++;
      // An unclosed fence runs to the end: while a reply streams, its code is code already.
      while (i < lines.length && !closesFence(lines[i] ?? "", fence)) body.push(dedent(lines[i++] ?? "", indent));
      i++;
      out.push({ t: "code", lang: fence.lang, text: body.join("\n") });
      continue;
    }
    const h = HEADING.exec(line);
    if (h) {
      const text = headingText(h[2] ?? "");
      // A heading with no text ("# ", "## ##", or one whose text has not arrived yet) shows nothing.
      if (text) out.push({ t: "h", level: (h[1] ?? "#").length, text });
      i++;
      continue;
    }
    if (RULE.test(line)) {
      out.push({ t: "hr" });
      i++;
      continue;
    }
    if (tableStart(line, lines[i + 1])) {
      const head = cells(line);
      const rows: string[][] = [];
      i += 2;
      while (i < lines.length && (lines[i] ?? "").includes("|") && (lines[i] ?? "").trim()) rows.push(cells(lines[i++] ?? ""));
      out.push({ t: "table", head, rows });
      continue;
    }
    if (QUOTE.test(line)) {
      const body: string[] = [];
      while (i < lines.length && QUOTE.test(lines[i] ?? "")) body.push((lines[i++] ?? "").replace(/^\s*>\s?/, ""));
      out.push({ t: "quote", blocks: parseBlocks(body.join("\n"), depth + 1) });
      continue;
    }
    const first = marker(line);
    if (first) {
      const base = first.indent;
      const rawItem = (m: Marker): RawItem => ({ text: m.text, rest: [], col: m.col, least: Number.POSITIVE_INFINITY });
      const items: RawItem[] = [rawItem(first)];
      // A fence open inside the current item: every line is its code until the fence closes.
      let fence: Fence | null = fenceStart(first.text);
      i++;
      while (i < lines.length) {
        const l = lines[i] ?? "";
        const item = items[items.length - 1] as RawItem;
        if (fence) {
          // Blank or less indented lines in the fence are code too; an unclosed fence runs to the end.
          item.rest.push(l);
          if (closesFence(l, fence)) fence = null;
          i++;
          continue;
        }
        if (!l.trim()) break;
        const m = marker(l);
        const indent = indentOf(l);
        if (m && indent < base + 2) {
          // A marker at this list's own level: another item, or the end of this list.
          if (m.ordered !== first.ordered) break;
          items.push(rawItem(m));
          fence = fenceStart(m.text);
        } else if (indent >= base + 2) {
          // Indented under the item: its next line, or a list nested in it.
          item.rest.push(l);
          item.least = Math.min(item.least, indent);
          fence = fenceStart(l) ?? (m ? fenceStart(m.text) : null);
        } else break;
        i++;
      }
      out.push({
        t: "list",
        ordered: first.ordered,
        start: first.ordered ? first.start : 1,
        items: items.map((it) => {
          // One cut for the whole item, so its lines keep their indentation relative to each other
          // (code in a fence above all): the item's text column, or less where its lines sit left of it.
          const cut = Math.min(it.col, it.least);
          return listItem([it.text, ...it.rest.map((l) => dedent(l, cut))], depth);
        }),
      });
      continue;
    }
    const body: string[] = [];
    while (i < lines.length) {
      const l = lines[i] ?? "";
      if (!l.trim() || startsBlock(l, lines[i + 1])) break;
      body.push(l);
      i++;
    }
    // A line no block takes (it cannot happen today) still moves on, so parsing always ends.
    if (body.length === 0) body.push(lines[i++] ?? "");
    out.push({ t: "p", text: body.join("\n") });
  }
  return out;
}

/**
 * Only these link targets become links: http(s) with a host and no user info, which is what
 * the desktop host's `open_external` accepts too, so a link that looks clickable opens on every
 * surface. Anything else (mailto:, javascript:, data:, relative paths, `https://dewee.sh@evil.example`)
 * shows its label only (`refusedLabel`).
 */
export function safeHref(raw: string): string | undefined {
  try {
    const url = new URL(raw.trim());
    if (url.protocol !== "https:" && url.protocol !== "http:") return undefined;
    if (!url.hostname || url.username || url.password) return undefined;
    return url.href;
  } catch {
    return undefined;
  }
}

/**
 * Text with the `ft` token taken off every server file URL in it (`@dewee/core`): the transports
 * already take it off what they deliver, and the text is cleaned again here before it is parsed.
 */
export { withoutFileTokens };

/**
 * An absolute server file URL with the origin in front of its path, as the server signs it: its
 * own path pattern (`/v1/files/` or `/v1/media/`), so the match ends where the server put the token. The scheme may
 * be written in any case, as a URL allows; the path may not, as the server matches it as written.
 */
const ABSOLUTE_FILE_URL = /[hH][tT][tT][pP][sS]?:\/\/[^\t\n\f\r /()[\]<>"']+\/v1\/(?:files|media)\/[^\t\n\f\r )"'<>]+/g;

/** The signed form of each absolute file URL in `text`, by the form without its token. */
function signedFileUrls(text: string): ReadonlyMap<string, string> {
  const out = new Map<string, string>();
  if (!text.includes("ft=")) return out;
  for (const [url] of text.matchAll(ABSOLUTE_FILE_URL)) if (url.includes("ft=")) out.set(withoutFileToken(url), url);
  return out;
}

const FILE_ROUTE = /^\/v1\/(?:files|media)\//;

/**
 * What a click on a link opens: `href`, or the signed URL `signed` when all of these hold (the
 * caller has already checked that the text came from an agent's run, not a person):
 * - `server` is the exact origin of the server the active account signed in to, from the host's
 *   verified session; never from the message;
 * - the link and the signed URL are both on exactly that origin (scheme, host and port), with no
 *   user name or password;
 * - both name the same server file route (`/v1/files/` or `/v1/media/`), as the URL standard
 *   resolves the path, so `..` or a path inside the query never counts.
 * The signed URL goes only to `openExternal`, never into the page.
 */
export function signedFileOpening(href: string, signed: string | undefined, server: string | null): string {
  if (!signed || !server) return href;
  const shown = new URL(href);
  const opens = safeHref(signed);
  if (!opens) return href;
  const url = new URL(opens);
  const sameOrigin = shown.origin === server && url.origin === server;
  const sameRoute = FILE_ROUTE.test(shown.pathname) && url.pathname === shown.pathname && url.hash === shown.hash;
  return sameOrigin && sameRoute ? url.href : href;
}

/**
 * The agent file path a link's checked `href` opens by, when it is on exactly the origin of the
 * server the active account signed in to (`server`, from the host's verified session, never from
 * the message) and its path, as the URL standard resolves it, is an agent file path
 * (`isAgentFilePath`); undefined otherwise. The relay takes a file link's token off before the
 * text arrives, so such a link opens through the authorized route (`openAgentFile`) instead.
 * Its query and fragment are not part of the path that opens.
 */
export function serverFilePath(href: string, server: string | null): string | undefined {
  if (!server) return undefined;
  let url: URL;
  try {
    url = new URL(href);
  } catch {
    return undefined;
  }
  if (url.origin !== server || url.username || url.password) return undefined;
  return isAgentFilePath(url.pathname) ? url.pathname : undefined;
}

/** What a link's click opens, given its target as the text holds it and its checked `href`. */
type Opening = (target: string, href: string) => string;
const asShown: Opening = (_, href) => href;
const LinkOpening = createContext<Opening>(asShown);

/**
 * What a link that is not a link here shows: its label, never its target. A label that only
 * repeats a path (a file link, say) shows the file name the path ends in, as an attachment is
 * named, and so does a link with no label. A data: target shows nothing beyond a label of its own.
 */
function refusedLabel(label: string, target: string): string {
  const t = target.trim();
  const scheme = /^[a-z][a-z\d+.-]*:/i.test(t);
  const shown = label.trim();
  if (shown && (shown !== t || (scheme && !/^data:/i.test(t)))) return label;
  if (scheme) return "";
  const path = t.split(/[?#]/)[0] ?? "";
  return (path.split("/").pop() ?? "").slice(0, 255);
}

/** Where agent file links open: the open workspace and the person's own conversation. */
export interface AgentFileScope {
  workspaceId: string;
  sessionKey: string;
}

/**
 * Set by the conversation view only for the person's own agent conversation while the server
 * offers opening agent files (`agent-files`); null keeps agent file paths as text.
 */
export const AgentFileOpening = createContext<AgentFileScope | null>(null);

/**
 * Where agent file links in a conversation open: its workspace and `ownSessionKey`, only while
 * the server reports opening agent files on there; null otherwise, which keeps them text.
 */
export function useAgentFileScope(ownSessionKey: string | undefined): AgentFileScope | null {
  const workspaceId = useSession((s) => s.workspace?.id);
  const live = useAvailability("agent-files") === "live";
  return useMemo(
    () => (live && workspaceId && ownSessionKey ? { workspaceId, sessionKey: ownSessionKey } : null),
    [live, workspaceId, ownSessionKey],
  );
}

/**
 * Set by the conversation view only for the person's own agent conversation while the server
 * offers reading back what they attached (`own-attachments`); null leaves their files as chips.
 */
export const OwnFileOpening = createContext<AgentFileScope | null>(null);

/** Where the person's own attachments are read back from, as `useAgentFileScope` for agent files. */
export function useOwnFileScope(ownSessionKey: string | undefined): AgentFileScope | null {
  const workspaceId = useSession((s) => s.workspace?.id);
  const live = useAvailability("own-attachments") === "live";
  return useMemo(
    () => (live && workspaceId && ownSessionKey ? { workspaceId, sessionKey: ownSessionKey } : null),
    [live, workspaceId, ownSessionKey],
  );
}

/** Opens an agent's file link by its path; present only in an agent's text with opening on. */
interface FileLinks {
  open(path: string, label: string): void;
  busy: ReadonlySet<string>;
  /** The exact origin of the signed-in server, whose absolute file links open here too. */
  server: string | null;
}
const FileLinksContext = createContext<FileLinks | null>(null);

/**
 * A bare agent file path in text: on the file route, not after a host, a word or another path
 * (`https://host/v1/files/...` stays the signed-link case above), up to whitespace or a closing mark.
 */
const BARE_FILE_PATH = /(?<![\p{L}\p{N}._~:/@%\\-])\/v1\/files\/[^\t\n\f\r )"'<>`*\]]+/gu;
/** Sentence punctuation after a bare path is the sentence's, not the path's. */
export const TRAILING = /[.,;:!?]+$/;

/**
 * A file link's label: the link text, unless it is empty or itself names a file path (agents
 * often write the path as its own label), when the file's base name stands in.
 */
function fileLabel(text: string | undefined, path: string): string {
  const label = text?.trim();
  return label && !label.includes("/v1/files") ? label : agentFileBaseName(path);
}

/**
 * A button that opens an agent's file: its label and an icon, never its path. `clipped` is for a
 * place that may cut a long label off: the button then says it in full on hover.
 */
function FileLink({ path, label, clipped }: { path: string; label: string; clipped?: boolean }) {
  const links = useContext(FileLinksContext);
  const t = useT(markdownMessages);
  if (!links) return <>{label}</>;
  const busy = links.busy.has(path);
  const open = () => links.open(path, label);
  return (
    <button
      type="button"
      className="md-file"
      aria-label={t("fileOpen", { label })}
      // The same words as its accessible name, so they are not read twice.
      title={clipped ? t("fileOpen", { label }) : undefined}
      aria-busy={busy || undefined}
      onClick={open}
      // A middle click opens it the same way, not as the browser's own new tab.
      onAuxClick={(e) => {
        if (e.button !== 1) return;
        e.preventDefault();
        open();
      }}
      onMouseDown={(e) => {
        if (e.button === 1) e.preventDefault();
      }}
    >
      <Icon name="knowledge" size={13} />
      {label}
    </button>
  );
}

/** A link, as `INLINE` matches one: used past the nesting limit, where nothing else is formatted. */
const LINK = /!?\[([^[\]\n]*)\]\(((?:[^()\s[]|\([^()\s[]*\))+)\)/g;

// Order matters: code first so nothing inside it is formatted. Emphasis hugs its text, so
// "2 * 3 * 4" and "*.ts and *.tsx" in what a person typed stay as typed. Underscores also
// never open or close inside a word or a file name, in any script: foo__bar__baz, snake_case,
// __init__.py and hồ_sơ_đã_ký.pdf stay as typed (GitHub would bold "init" in __init__.py).
// A bare __init__ in prose is still bold, as on GitHub. Bold may hold italic made with
// single stars (**bold *nested* text**); a run of three stars opens no bold, as before.
// A backslash keeps the mark after it as typed (\*not italic\*, and an escaped mark never
// closes emphasis), for the marks this grammar acts on only, and not inside a Windows path:
// after a drive (C:\Program Files\_x) on the same line, or in a word with a backslash before
// a letter or digit of any script (D:\www\_tmp, \\server\share, \\đĩa\ảnh\_x), every
// backslash stays. A relative path whose only backslashes come before a mark (logs\*.log)
// still loses them. A link target ends at whitespace, "[" or the ")" that closes it, and may
// hold one level of balanced parentheses (https://en.wikipedia.org/wiki/Rust_(lang)), so
// matching stays linear. The composer's format commands (composer-format.ts) read spans with this
// same pattern, by group number, so what they write is what is shown.
export const INLINE =
  /(`+)([^`]|[^`][\s\S]*?[^`])\1|!?\[([^[\]\n]*)\]\(((?:[^()\s[]|\([^()\s[]*\))+)\)|\*\*(?![\s*])((?:\\.|[^*\n\\]|\*(?!\*))+)(?<!\s)\*\*|(?<![\p{L}\p{M}\p{N}_])__(?!\s)((?:\\.|[^_\n\\])+)(?<!\s)__(?![\p{L}\p{M}\p{N}_]|[./-][\p{L}\p{M}\p{N}_])|~~(?!\s)((?:\\.|[^~\n\\])+)(?<!\s)~~|\*(?!\s)((?:\\.|[^*\n\\])+)(?<!\s)\*|(?<![\p{L}\p{M}\p{N}_])_(?!\s)((?:\\.|[^_\n\\])+)(?<!\s)_(?![\p{L}\p{M}\p{N}_]|[./-][\p{L}\p{M}\p{N}_])|(?<![A-Za-z]:|[A-Za-z]:\\[^\n]{0,256}|\\[^\s!-/:-@[-`{-~]\S{0,256})\\([\\`*_~[\]])(?!\S{0,256}\\[^\s!-/:-@[-`{-~])/u;

function Inline({ text, names }: { text: string; names: string[] }): ReactNode {
  const { openExternal } = useRuntime();
  const opening = useContext(LinkOpening);
  const fileLinks = useContext(FileLinksContext);
  const render = (s: string, depth: number): ReactNode[] => {
    const out: ReactNode[] = [];
    let rest = s;
    let k = 0;
    while (rest) {
      const m = depth < 4 ? INLINE.exec(rest) : null;
      if (!m) {
        // Past the nesting limit nothing is formatted, but a link still shows only its label.
        const flat =
          depth < 4 ? rest : rest.replace(LINK, (_, label: string, to: string) => (safeHref(to) ? label || to : refusedLabel(label, to)));
        out.push(...plain(flat, k));
        break;
      }
      if (m.index > 0) out.push(...plain(rest.slice(0, m.index), k++));
      const key = `${depth}-${k++}`;
      if (m[1]) out.push(<code key={key}>{m[2]}</code>);
      else if (m[4] !== undefined) {
        const label = m[3] || m[4];
        // Already without a file token. What it opens is the same, except a signed link to the
        // signed-in server's own file routes in an agent's text (`signedFileOpening`).
        const href = safeHref(m[4]);
        const opens = href && opening(m[4].trim(), href);
        // A relative agent file path, or a link to it on exactly the signed-in server's origin.
        const filePath = !fileLinks ? undefined : href ? serverFilePath(href, fileLinks.server) : isAgentFilePath(m[4]) ? m[4] : undefined;
        out.push(
          filePath ? (
            <FileLink key={key} path={filePath} label={fileLabel(m[3], filePath)} />
          ) : href && opens ? (
            <a
              key={key}
              href={href}
              // The label is whatever the author typed: hovering shows where the link really goes.
              title={href}
              target="_blank"
              rel="noopener noreferrer"
              onClick={(e) => {
                e.preventDefault();
                openExternal(opens);
              }}
              // A middle click goes the same way as a click, not to the web view's own new-window handling.
              onAuxClick={(e) => {
                if (e.button !== 1) return;
                e.preventDefault();
                openExternal(opens);
              }}
            >
              {render(label, depth + 1)}
            </a>
          ) : (
            // Not a link here: its label, formatted as any text is, never its target (it may hold a file token).
            <Fragment key={key}>{render(refusedLabel(m[3] ?? "", m[4]), depth + 1)}</Fragment>
          ),
        );
      } else if (m[5] ?? m[6]) out.push(<strong key={key}>{render((m[5] ?? m[6]) as string, depth + 1)}</strong>);
      else if (m[7]) out.push(<s key={key}>{render(m[7], depth + 1)}</s>);
      else if (m[10]) out.push(<Fragment key={key}>{m[10]}</Fragment>);
      else out.push(<em key={key}>{render((m[8] ?? m[9]) as string, depth + 1)}</em>);
      rest = rest.slice(m.index + m[0].length);
    }
    return out;
  };
  const plain = (s: string, k: number): ReactNode[] => {
    if (!fileLinks || !s.includes("/v1/files/")) return mentions(s, k);
    const out: ReactNode[] = [];
    let at = 0;
    let n = 0;
    for (const m of s.matchAll(BARE_FILE_PATH)) {
      const path = m[0].replace(TRAILING, "");
      if (!isAgentFilePath(path)) continue;
      out.push(...mentions(s.slice(at, m.index), `${k}.${n}`));
      out.push(<FileLink key={`f${k}.${n++}`} path={path} label={agentFileBaseName(path)} />);
      at = m.index + path.length;
    }
    out.push(...mentions(s.slice(at), `${k}.${n}`));
    return out;
  };
  const mentions = (s: string, k: number | string): ReactNode[] =>
    splitMentions(s, names).map((part, i) =>
      part.mention ? (
        // biome-ignore lint/suspicious/noArrayIndexKey: text segments are positional and immutable
        <span key={`m${k}-${i}`} style={{ color: "var(--accent-ink)", fontWeight: 500 }}>
          {part.text}
        </span>
      ) : (
        // biome-ignore lint/suspicious/noArrayIndexKey: text segments are positional and immutable
        <Fragment key={`t${k}-${i}`}>{part.text}</Fragment>
      ),
    );
  return <>{render(text, 0)}</>;
}

/** Blocks with stable ids: their position, as a block only ever grows at the end while text streams. */
function withIds<T>(items: readonly T[], prefix: string): { id: string; item: T }[] {
  return items.map((item, n) => ({ id: `${prefix}${n}`, item }));
}

/** The outcome of the last copy; `n` counts copies, so each one shows for its own full 2 s. */
type CopyState = { kind: "idle" | "copied" | "failed"; n: number };

/**
 * Copies a code block's text. Absent where this host gives the page no clipboard. The button
 * keeps its name; the outcome shows beside it in one status line, so it is said once.
 */
function CopyCode({ text }: { text: string }) {
  const t = useT(markdownMessages);
  const [state, setState] = useState<CopyState>({ kind: "idle", n: 0 });
  useEffect(() => {
    if (state.kind === "idle") return;
    const id = setTimeout(() => setState((s) => ({ kind: "idle", n: s.n })), 2000);
    return () => clearTimeout(id);
  }, [state]);
  const clipboard = typeof navigator === "undefined" ? undefined : navigator.clipboard;
  if (!clipboard?.writeText) return null;
  const copy = () => {
    clipboard.writeText(text).then(
      () => setState((s) => ({ kind: "copied", n: s.n + 1 })),
      () => setState((s) => ({ kind: "failed", n: s.n + 1 })),
    );
  };
  const said = state.kind === "copied" ? t("copied") : state.kind === "failed" ? t("copyFailed") : "";
  return (
    <span className="md-copybox">
      <span role="status" className="md-copied">
        {said}
      </span>
      <Button variant="ghost" small className="md-copy" onClick={copy}>
        {t("copy")}
      </Button>
    </span>
  );
}

function CodeBlock({ lang, text }: { lang: string; text: string }) {
  const t = useT(markdownMessages);
  return (
    <figure className="md-codeblock" aria-label={lang ? t("codeIn", { lang }) : t("code")}>
      <div className="md-codebar">
        <span className="md-lang">{lang}</span>
        <CopyCode text={text} />
      </div>
      <pre className="md-code">
        <code>{text}</code>
      </pre>
    </figure>
  );
}

function Blocks({ blocks, names, prefix }: { blocks: Block[]; names: string[]; prefix: string }) {
  return (
    <>
      {withIds(blocks, prefix).map(({ id, item }) => (
        <BlockView key={id} b={item} names={names} id={id} />
      ))}
    </>
  );
}

function ItemView({ item, names, id }: { item: ListItem; names: string[]; id: string }) {
  const t = useT(markdownMessages);
  const only = item.blocks.length === 1 ? item.blocks[0] : undefined;
  // A one-line item is its text; an item with more lines or a nested list holds blocks.
  const body =
    only?.t === "p" ? <Inline text={only.text} names={names} /> : <Blocks blocks={item.blocks} names={names} prefix={`${id}.`} />;
  if (!item.task) return <li style={{ whiteSpace: "pre-wrap" }}>{body}</li>;
  const done = item.task === "done";
  // The label sits on the mark's line; anything under it (a nested list, code) follows below.
  const [lead, ...rest] = item.blocks;
  const label =
    lead?.t === "p" ? (
      <>
        <Inline text={lead.text} names={names} />
        {rest.length > 0 && <Blocks blocks={rest} names={names} prefix={`${id}.`} />}
      </>
    ) : (
      body
    );
  // A read-only mark, not a checkbox: ticking it here would change nothing anywhere.
  return (
    <li className="md-task" style={{ whiteSpace: "pre-wrap" }}>
      <span className={done ? "md-check md-check-done" : "md-check"} aria-hidden="true">
        {done && <Icon name="check" size={12} strokeWidth={2.4} />}
      </span>
      <span className="sr">{done ? t("taskDone") : t("taskOpen")} </span>
      {label}
    </li>
  );
}

function BlockView({ b, names, id }: { b: Block; names: string[]; id: string }) {
  switch (b.t) {
    case "p":
      return (
        <p style={{ whiteSpace: "pre-wrap" }}>
          <Inline text={b.text} names={names} />
        </p>
      );
    case "h":
      // Message headings are emphasis, not page structure: no heading level in the outline.
      return (
        <p className={`md-h md-h${Math.min(b.level, 3)}`}>
          <strong>
            <Inline text={b.text} names={names} />
          </strong>
        </p>
      );
    case "code":
      return <CodeBlock lang={b.lang} text={b.text} />;
    case "quote":
      return (
        <blockquote className="md-quote">
          <Blocks blocks={b.blocks} names={names} prefix={`${id}.`} />
        </blockquote>
      );
    case "hr":
      return <hr />;
    case "list": {
      const items = withIds(b.items, `${id}.li`).map(({ id: itemId, item }) => (
        <ItemView key={itemId} item={item} names={names} id={itemId} />
      ));
      return b.ordered ? <ol start={b.start}>{items}</ol> : <ul>{items}</ul>;
    }
    case "table": {
      const cols = withIds(b.head, "c");
      return (
        <div className="md-table">
          <table>
            <thead>
              <tr>
                {cols.map(({ id: col, item }) => (
                  <th key={col} scope="col">
                    <Inline text={item} names={names} />
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {withIds(b.rows, "r").map(({ id: row, item: cellsOfRow }) => (
                <tr key={row}>
                  {cols.map(({ id: col }, c) => (
                    <td key={col}>
                      <Inline text={cellsOfRow[c] ?? ""} names={names} />
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      );
    }
  }
}

/** A file an agent's message delivered, as `MarkdownText` lists it under the text. */
export interface DeliveredFile {
  path: string;
  name: string;
  /** Shown as a thumbnail too: its type or name says it is a raster image (`mayBeChatImage`). */
  image?: boolean;
  /** The text already links it, so it gets no button of its own. */
  linked?: boolean;
}

/**
 * A message's text, from an agent or a person, as formatted text. `fromAgent` is true only for
 * text an agent's run delivered (an agent's message, a run's streaming text), as the server's
 * history or stream says who wrote it; never for a person's own or anyone else's message.
 * `files` are the files the agent's message delivered (`useAgentFilesOn` says whether they can
 * be opened here), each a button named after the file under the text, opened as a file link in
 * the text is: by its path, which is never shown, and with the same status line. An image among
 * them also shows as a thumbnail (`DeliveredImage`) above its button.
 */
export function MarkdownText({
  text,
  names,
  small,
  fromAgent,
  files: delivered,
}: {
  text: string;
  names: string[];
  small?: boolean;
  fromAgent?: boolean;
  files?: DeliveredFile[];
}) {
  const scope = useContext(AgentFileOpening);
  const server = useServerOrigin();
  const t = useT(markdownMessages);
  const files = useAgentFiles(fromAgent, server);
  const readImage = useDeliveredRead(scope);
  // Two or more images are a mosaic over the files' own buttons; one stays with its button.
  const images = delivered?.filter((f) => f.image) ?? [];
  const mosaic = images.length > 1 && !!scope && !!files.links;
  const opening = useMemo((): Opening => {
    if (!fromAgent || !server) return asShown;
    const signed = signedFileUrls(text);
    return signed.size ? (target, href) => signedFileOpening(href, signed.get(target), server) : asShown;
  }, [text, fromAgent, server]);
  return (
    <div className={small ? "md s13" : "md"} style={{ overflowWrap: "anywhere" }}>
      {/* No file token reaches a block: not the text, a link, its tooltip or what Copy returns. Only a click may open one. */}
      <LinkOpening.Provider value={opening}>
        <FileLinksContext.Provider value={files.links}>
          <Blocks blocks={parseBlocks(withoutFileTokens(text))} names={names} prefix="b" />
          {mosaic && (
            <ImageMosaic
              images={images.map((f) => {
                const label = f.name || agentFileBaseName(f.path);
                const download = () => files.links?.open(f.path, label);
                return {
                  name: label,
                  source: readImage(f.path),
                  download,
                  tile: (onOpen) => <DeliveredImage scope={scope} path={f.path} name={label} onOpen={onOpen} />,
                };
              })}
            />
          )}
          {files.links && delivered?.some((f) => !mosaic || !f.linked) && (
            <ul className="md-files row wrap" aria-label={t("deliveredFiles")}>
              {delivered.map((f, i) => {
                const label = f.name || agentFileBaseName(f.path);
                const thumb = !mosaic && f.image;
                if (mosaic && f.linked) return null;
                return (
                  // biome-ignore lint/suspicious/noArrayIndexKey: two files may share a name; the list never reorders
                  <li key={i} className={thumb ? "md-image-item" : undefined}>
                    {thumb && scope && (
                      <DeliveredImage scope={scope} path={f.path} name={label} download={() => files.links?.open(f.path, label)} />
                    )}
                    {!f.linked && <FileLink path={f.path} label={label} clipped={thumb} />}
                  </li>
                );
              })}
            </ul>
          )}
        </FileLinksContext.Provider>
      </LinkOpening.Provider>
      {files.status}
    </div>
  );
}

/**
 * Whether an agent's files can be opened where this renders: in the person's own agent
 * conversation while the server offers it (`AgentFileOpening`) and the host can open them.
 */
export function useAgentFilesOn(fromAgent: boolean | undefined): boolean {
  const scope = useContext(AgentFileOpening);
  const { openAgentFile } = useRuntime();
  return !!(fromAgent && scope && openAgentFile);
}

/** A server file URL or path, with or without the origin before it, up to where its text ends. */
export const FILE_URL = /(?:[hH][tT][tT][pP][sS]?:\/\/[^\s/()[\]<>"']+)?\/v1\/(?:files|media)\/[^\s)"'<>`*\]]+/g;
/** A link or image as the grammar reads one: its label and target. */
export const LINKS = /!?\[([^[\]\n]*)\]\(((?:[^()\s[]|\([^()\s[]*\))+)\)/g;

/**
 * A message's text as a screen reader announces it: what the screen shows, in words. No mark
 * of the grammar is read out (emphasis, code, headings, list and quote marks, table rules), a
 * link reads as its label, and a server file URL or path, wherever it is, as the name of the file
 * it ends in: never the path, its host or its token. Whitespace runs read as one space.
 */
export function spokenText(text: string): string {
  const fileName = (url: string) => {
    const end = TRAILING.exec(url)?.[0] ?? "";
    const path = url.slice(0, url.length - end.length).split(/[?#]/)[0] ?? "";
    return agentFileBaseName(path) + end;
  };
  return withoutFileTokens(text)
    .replace(LINKS, (_, label: string, target: string) => refusedLabel(label, target).replace(FILE_URL, fileName))
    .replace(FILE_URL, fileName)
    .replace(/^\s*(?:`{3,}|~{3,}).*$/gm, "")
    .replace(/^\s*\|?(?:\s*:?-+:?\s*\|)+\s*:?-*:?\s*$/gm, "")
    .replace(/^\s{0,3}(?:#{1,6}\s+|(?:>\s?)+|[-*+]\s+(?:\[[ xX]\]\s+)?|\d{1,9}[.)]\s+)/gm, "")
    .replace(/\\([\\`*_~[\]])/g, "$1")
    .replace(/~~|[`*|]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** What `Inline` shows for a text, without its marks: a link is its label, a file path its file's name. */
export function shownInline(s: string, depth = 0): string {
  let out = "";
  let rest = s;
  while (rest) {
    const m = depth < 4 ? INLINE.exec(rest) : null;
    const plain = (m ? rest.slice(0, m.index) : rest).replace(BARE_FILE_PATH, (url) => {
      const path = url.replace(TRAILING, "");
      return isAgentFilePath(path) ? agentFileBaseName(path) + url.slice(path.length) : url;
    });
    if (!m) return out + (depth < 4 ? plain : plain.replace(LINK, (_, label: string, to: string) => label || refusedLabel(label, to)));
    out += plain;
    if (m[1]) out += m[2] ?? "";
    else if (m[4] !== undefined) out += shownInline(safeHref(m[4]) ? m[3] || m[4] : refusedLabel(m[3] ?? "", m[4]), depth + 1);
    else out += m[10] ?? shownInline(m[5] ?? m[6] ?? m[7] ?? m[8] ?? m[9] ?? "", depth + 1);
    rest = rest.slice(m.index + m[0].length);
  }
  return out;
}

/** The text `MarkdownText` puts on screen, one string for each paragraph, heading, code block or table cell. */
export function shownText(text: string): string[] {
  const of = (blocks: Block[]): string[] =>
    blocks.flatMap((b) => {
      switch (b.t) {
        case "p":
        case "h":
          return [shownInline(b.text)];
        case "code":
          return [b.text];
        case "quote":
          return of(b.blocks);
        case "list":
          return b.items.flatMap((item) => of(item.blocks));
        case "table":
          return [b.head, ...b.rows].flatMap((row) => b.head.map((_, i) => shownInline(row[i] ?? "")));
        default:
          return [];
      }
    });
  return of(parseBlocks(withoutFileTokens(text)));
}

/** What the status line under a message says about its last file open. */
type FileStatus = {
  kind: "opening" | "revealed" | "revealed-unmarked" | Exclude<FileOpenFailure, "sign-in">;
  path: string;
  label: string;
  name?: string;
};

const FILE_COPY = {
  opening: "fileOpening",
  revealed: "fileRevealed",
  "revealed-unmarked": "fileRevealedUnmarked",
  denied: "fileDenied",
  gone: "fileGone",
  "too-large": "fileTooLarge",
  off: "fileOff",
  offline: "fileOffline",
  "rate-limited": "fileRateLimited",
  "not-saved": "fileNotSaved",
  unexpected: "fileUnexpected",
  "other-workspace": "fileOtherWorkspace",
  invalid: "fileInvalid",
} as const satisfies Record<FileStatus["kind"], string>;

/**
 * Opening an agent's file links in one message: the links' handler, set only for an agent's text
 * in a conversation where opening is on and the host can, and the polite status line that says
 * how the last open went. Nothing is kept between opens: every click asks the server again. A
 * sign-in that ended says nothing here; the app's own sign-in flow takes over.
 */
function useAgentFiles(fromAgent: boolean | undefined, server: string | null): { links: FileLinks | null; status: ReactNode } {
  const scope = useContext(AgentFileOpening);
  const on = useAgentFilesOn(fromAgent);
  const { open, busy, status } = useFileOpen(scope, on);
  const links = useMemo(() => (on ? { open, busy, server } : null), [on, open, busy, server]);
  return { links, status };
}

/**
 * Opening files of one conversation (`scope`) by their path, and the status line that says how
 * the last open went; no line while `on` is false.
 */
export function useFileOpen(scope: AgentFileScope | null, on: boolean) {
  const { openAgentFile } = useRuntime();
  const t = useT(markdownMessages);
  const certificate = useCertificateCopy();
  const [busy, setBusy] = useState<ReadonlySet<string>>(() => new Set());
  const [status, setStatus] = useState<FileStatus | null>(null);
  const pending = useRef(new Set<string>());
  const open = useCallback(
    (path: string, label: string) => {
      if (!scope || !openAgentFile || pending.current.has(path)) return;
      pending.current.add(path);
      setBusy(new Set(pending.current));
      setStatus({ kind: "opening", path, label });
      // Called now, inside the click: the web host opens its tab before anything is awaited.
      openAgentFile({ ...scope, path, label })
        .then(
          (done) =>
            setStatus(
              done.outcome === "revealed"
                ? { kind: done.unmarked ? "revealed-unmarked" : "revealed", path, label, name: done.filename ?? label }
                : null,
            ),
          (error: unknown) => {
            const failure = isAbortError(error) ? "sign-in" : fileOpenFailure(error);
            setStatus(failure === "sign-in" ? null : { kind: failure, path, label });
          },
        )
        .finally(() => {
          pending.current.delete(path);
          setBusy(new Set(pending.current));
        });
    },
    [scope, openAgentFile],
  );
  if (!on) return { open, busy, status: null };
  return {
    open,
    busy,
    status: (
      // Always there while opening is on, so a screen reader hears each change.
      <div className="md-file-status small muted" role="status">
        {status && (
          <>
            {status.kind === "offline"
              ? certificate.body(t("fileOffline"))
              : t(FILE_COPY[status.kind], { name: status.name ?? status.label })}
            {/* Only a failure with no answer may go better at once; every other one says what to do. */}
            {status.kind === "offline" && (
              <Button variant="ghost" small className="md-file-retry" onClick={() => open(status.path, status.label)}>
                {t("fileTryAgain")}
              </Button>
            )}
          </>
        )}
      </div>
    ),
  };
}
