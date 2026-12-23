import { agentFileBaseName, formatDateTime, type Locale, withoutFileTokens } from "@dewee/core";
import { widgetText } from "./find-text";
import { type Block, FILE_URL, LINKS, parseBlocks, shownInline, TRAILING } from "./markdown-text";
import { sentFiles } from "./sent-files";
import type { ChatMessage } from "./types";

/** The words a copied message needs from the app's language. */
export interface TranscriptWords {
  locale: Locale;
  /** The author's name as the log shows it. */
  nameOf(m: ChatMessage): string;
  /** Stands for a file whose name is only an id. */
  file: string;
  /** Stands for a card that has no words of its own. */
  card: string;
  /** The exact origin of the signed-in server, from the host's session: only its file links are files here. */
  server: string | null;
}

/** A file name that is only a UUID, a ULID or a long hexadecimal id says nothing to a person. */
const ID_NAME = /^(?:[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}|[0-9A-HJKMNP-TV-Z]{26}|[0-9a-f]{16,})(?:\.\w{1,8})?$/i;
const fileName = (name: string, words: TranscriptWords) => (!name.trim() || ID_NAME.test(name.trim()) ? words.file : name.trim());

/**
 * A file token by its own form (`payload.expiry.id`), for one that no longer stands where the server
 * puts it: a rewritten link, or a path with a bracket or quote. No other text has this form.
 */
const FILE_TOKEN = /([?&])ft=[\w-]+\.\d+\.[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}(&?)/gi;
/** A path that code or an example builds (`/v1/files/${id}`, `/v1/files/{id}`) names no file. */
const BUILT_PATH = /\$\{|\/\{\w*\}(?:[/.?#]|$)/;

/** Text without the server's file tokens, wherever it put them. */
const withoutTokens = (text: string) => withoutFileTokens(text).replace(FILE_TOKEN, (_, sep: string, amp: string) => (amp ? sep : ""));

/** An inline code span, or what `pattern` matches outside one. */
const orCode = (pattern: RegExp) => new RegExp(`(?<code>(\`+)(?:[^\`]|[^\`][\\s\\S]*?[^\`])\\2(?!\`))|(?<other>${pattern.source})`, "g");
const CODE = /(`+)(?:[^`]|[^`][\s\S]*?[^`])\1(?!`)/g;
const CODE_OR_LINK = orCode(LINKS);
const CODE_OR_FILE = orCode(FILE_URL);
const ONE_LINK = new RegExp(`^${LINKS.source}$`);

/**
 * Prose with every link to this server's files replaced by its file's name, as the screen names
 * them. The same path on another host is another service's address, and in code it is part of the
 * code, so both stay as written.
 */
function withFileNames(text: string, words: TranscriptWords): string {
  const isOurs = (url: string, before: string) => {
    if (url.startsWith("/")) return !/[\p{L}\p{N}._~:/@%\\-]$/u.test(before);
    try {
      return new URL(url).origin === words.server;
    } catch {
      return false;
    }
  };
  const nameOf = (url: string, before = "") => {
    if (BUILT_PATH.test(url) || !isOurs(url, before)) return url;
    const end = TRAILING.exec(url)?.[0] ?? "";
    const path = url.slice(0, url.length - end.length).split(/[?#]/)[0] ?? "";
    return fileName(agentFileBaseName(path), words) + end;
  };
  return text
    .replace(CODE_OR_LINK, (link: string) => {
      const [, label = "", target = ""] = link.startsWith("`") ? [] : (ONE_LINK.exec(link) ?? []);
      const at = target.search(FILE_URL);
      const path = target.match(FILE_URL)?.[0];
      if (path === undefined) return link;
      const name = nameOf(path, target.slice(0, at));
      if (name === path) return link;
      return label.trim() && !label.includes("/v1/") ? label : name;
    })
    .replace(CODE_OR_FILE, (url: string, ...rest) => {
      const [at, whole] = rest.slice(-3) as [number, string];
      return url.startsWith("`") ? url : nameOf(url, whole.slice(Math.max(0, at - 1), at));
    });
}

/** Parameters that sign a link or let its holder in, by their whole name or a word in it. */
const SIGNING =
  /token|signature|secret|passw|credential|session|jwt|hmac|api[-_]?key|access[-_]?key|key[-_]?pair|auth(?!or)|(?:^|[-_.])(?:sig|sign|(?<!sort[-_])key|ft|code|otp|pass|pwd|sid|sas|ticket|hash)$/i;
/** A long value of letters and digits is a key under any name. */
const OPAQUE = /^(?=.*\d)(?=.*[a-z])[\w.~+/%=-]{40,}$/i;
/** `{token}`, `$TOKEN` or `YOUR_TOKEN` in an example stands for a secret and is none. */
const PLACEHOLDER = /^(?:\{\w*\}|\$[A-Z_][A-Z0-9_]*|YOUR_[A-Z0-9_]+)\W*$/;

const SCHEME = "[a-zA-Z][a-zA-Z0-9+.-]{0,30}://";
const LINK_START = new RegExp(`${SCHEME}|/v1/(?:files|media)/`, "g");
const SCHEME_HERE = new RegExp(SCHEME, "y");
/** A separator with no `name=value` after it: what follows is a command, not more of a query. */
const COMMAND = /[;|&]{1,2}(?![^\s=;|&]{1,100}=)/y;

/**
 * Where the link that starts at `start` ends: at white space, at what closes it in code (a
 * backtick, a quote, an angle bracket, `${`, an escape such as `\n`), at a bracket it did not
 * open, and before a further link after a separator. An apostrophe ends it when one opened it or
 * nothing of a link follows; it can also be part of a query or a password. In `code`, a link
 * outside quotes also ends where a shell ends the command: at `;`, `|` or `&&`, unless a further
 * parameter follows, which may be the secret one.
 */
function linkEnd(text: string, start: number, code: boolean): number {
  const quoted = text[start - 1] === "'";
  const shell = code && !/["'`]/.test(text[start - 1] ?? "");
  const opened = { ")": 0, "]": 0, "}": 0 };
  const path = text.startsWith("/", start);
  /** Before the path and query, where a password may hold any mark. */
  let host = !path;
  let i = path ? start : text.indexOf("//", start) + 2;
  for (; i < text.length; i++) {
    const c = text[i] as string;
    const next = text[i + 1] ?? "";
    const goesOn = /[\w%=&]/.test(next);
    if (/[\s`"<>]/.test(c) || (c === "$" && next === "{")) return i;
    if (c === "'" && (quoted || (!host && !goesOn))) return i;
    if (c === "\\" && (!next || /[\snrt"'`]/.test(next))) return i;
    if (/[/?#]/.test(c)) host = false;
    if (shell && !host && (c === ";" || c === "|" || (c === "&" && next === "&"))) {
      COMMAND.lastIndex = i;
      if (COMMAND.test(text)) return i;
    }
    if (c === "(") opened[")"]++;
    else if (c === "[") opened["]"]++;
    else if (c === "{") opened["}"]++;
    else if (c === ")" || c === "]" || c === "}") {
      if (opened[c]) opened[c]--;
      else if (!goesOn) return i;
    }
    if (/[,;|()[\]{}]/.test(c)) {
      SCHEME_HERE.lastIndex = i + 1;
      if (SCHEME_HERE.test(text)) return i + 1;
    }
  }
  return i;
}

/** Percent escapes of ASCII characters read once; the marks a nested link hides behind are all ASCII. */
const decoded = (s: string) => s.replace(/%([0-7][0-9a-f])/gi, (_, hex: string) => String.fromCharCode(Number.parseInt(hex, 16)));

/** Whether a query or fragment holds something that lets its holder in, also inside a link nested in it. */
function signed(query: string, depth = 0): boolean {
  const found = query.split(/[?&;#]/).some((pair) => {
    const eq = pair.indexOf("=");
    const value = pair.slice(eq + 1);
    return eq > 0 && value !== "" && !PLACEHOLDER.test(value) && (SIGNING.test(pair.slice(0, eq)) || OPAQUE.test(value));
  });
  if (found || (depth > 0 && withoutLogins(query) !== query)) return true;
  const inner = depth < 4 ? decoded(query) : query;
  return inner !== query && signed(inner, depth + 1);
}

/** Links without the user name and password before their host. A name alone goes on the web only, where it can be a key. */
function withoutLogins(link: string): string {
  return link.replace(/:\/\/([^/?#]*)@/g, (all, who: string, at: number) => {
    const colon = who.indexOf(":");
    if (colon >= 0) return PLACEHOLDER.test(who.slice(colon + 1)) ? all : "://";
    return /https?$/i.test(link.slice(Math.max(0, at - 5), at)) && /^[\w.~%+-]+$/.test(who) ? "://" : all;
  });
}

/** One link without its login and, when that holds something secret, without its query and fragment. */
function cleanLink(link: string): string {
  let out = withoutLogins(link);
  // The second mark is a query's own, percent-encoded with a link nested in the path.
  for (const mark of [/[?#]/, /%(?:25)*(?:3f|23)/i]) {
    const at = out.search(mark);
    if (at < 0 || !signed(out.slice(at))) continue;
    // What closes the sentence or the bracket around the link stays.
    let end = out.length;
    while (end > at + 1 && /[)\]}.,;:!?*|']/.test(out[end - 1] as string)) end--;
    out = out.slice(0, at).replace(/\\$/, "") + out.slice(end);
  }
  return out;
}

/**
 * Text whose links hold no login and no signed query. Only what is written as a link is read
 * (`scheme://…`, or a path on this server's file routes), in prose and code alike; everything
 * around it stays as written. An ordinary query stays too. What cannot be told from an ordinary
 * address is not found: a secret in the path, a parameter with a harmless name and a short value, a
 * link with no scheme, and what follows a `${…}` in a link that code builds.
 */
export function withoutLinkSecrets(text: string, code = false): string {
  const starts = LINK_START;
  let out = "";
  let from = 0;
  starts.lastIndex = 0;
  for (let m = starts.exec(text); m; m = starts.exec(text)) {
    const end = Math.max(linkEnd(text, m.index, code), starts.lastIndex);
    out += text.slice(from, m.index) + cleanLink(text.slice(m.index, end));
    from = end;
    starts.lastIndex = end;
  }
  return out + text.slice(from);
}

/** Reads a block's text: formatted text, or code. */
type Read = (text: string, code?: boolean) => string;

/** Blocks as plain lines: what the screen shows, with list, quote and table marks a person can read. */
function lines(blocks: readonly Block[], read: Read): string[] {
  return blocks.flatMap((b): string[] => {
    switch (b.t) {
      case "p":
      case "h":
        return read(b.text).split("\n");
      case "code":
        return read(b.text, true).split("\n");
      case "quote":
        return lines(b.blocks, read).map((line) => `> ${line}`);
      case "list":
        return b.items.flatMap((item, i) => {
          const mark = (b.ordered ? `${b.start + i}. ` : "- ") + (item.task ? (item.task === "done" ? "[x] " : "[ ] ") : "");
          const [first = "", ...rest] = lines(item.blocks, read);
          return [mark + first, ...rest.map((line) => `  ${line}`)];
        });
      case "table":
        return [b.head, ...b.rows].map((row) => b.head.map((_, i) => read(row[i] ?? "")).join(" | "));
      default:
        return ["---"];
    }
  });
}

export interface Transcript {
  text: string;
  /** A login or a signed query was taken out of a link in it. */
  cleaned: boolean;
}

/** What one message says: its text, its files by name and its card's words. */
function body(m: ChatMessage, words: TranscriptWords): Transcript {
  let cleaned = false;
  const clean: Read = (s, code) => {
    const out = withoutLinkSecrets(s, code);
    cleaned ||= out !== s;
    return out;
  };
  const read: Read = (s, code) =>
    code ? clean(s, true) : clean(shownInline(withFileNames(s, words).replace(CODE, (span) => clean(span, true))));
  const text = lines(parseBlocks(withoutTokens(m.text)), read).join("\n");
  // A delivered file its text already links is named there.
  const files =
    m.author.kind === "agent" ? (m.attachments ?? []).filter((a) => !a.path || !withoutFileTokens(m.text).includes(a.path)) : sentFiles(m);
  const card = m.widget ? widgetText(m.widget).filter(Boolean) : m.setupCard?.supported ? [m.setupCard.title] : [];
  const parts = [
    text,
    ...files.map((f) => clean(`[${fileName(f.name, words)}]`)),
    ...card.map((line) => clean(withFileNames(withoutTokens(line), words))),
  ].filter(Boolean);
  if (parts.length === 0 && (m.widget || m.setupCard)) parts.push(`[${words.card}]`);
  return { text: parts.join("\n"), cleaned };
}

/**
 * Messages as plain text to paste elsewhere, in the order given: `[30 Dec 2026, 02:08] Mai: …`,
 * one blank line apart. It holds what the screen shows and never more: no file token, no path of
 * a delivered file and no id outside code the author wrote, and no link's login or signed query (`withoutLinkSecrets`). A
 * message the server gave no time for has none here either.
 */
export function transcript(messages: readonly ChatMessage[], words: TranscriptWords): Transcript {
  let cleaned = false;
  const texts = messages.map((m) => {
    // Always with its day and year, as it is read outside the app: "now" is never that day.
    const time = m.at === undefined ? "" : `[${formatDateTime(new Date(m.at), words.locale, new Date(0))}] `;
    const said = body(m, words);
    cleaned ||= said.cleaned;
    return `${time}${words.nameOf(m).replace(/\s+/g, " ").trim()}:${said.text.includes("\n") ? "\n" : " "}${said.text}`.trimEnd();
  });
  return { text: texts.join("\n\n"), cleaned };
}
