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
}

/** A file name that is only a UUID, a ULID or a long hexadecimal id says nothing to a person. */
const ID_NAME = /^(?:[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}|[0-9A-HJKMNP-TV-Z]{26}|[0-9a-f]{16,})(?:\.\w{1,8})?$/i;
const fileName = (name: string, words: TranscriptWords) => (!name.trim() || ID_NAME.test(name.trim()) ? words.file : name.trim());

/** Text with every server file URL or path in it, a link's target included, replaced by its file's name. */
function withFileNames(text: string, words: TranscriptWords): string {
  const nameOf = (url: string) => {
    const end = TRAILING.exec(url)?.[0] ?? "";
    const path = url.slice(0, url.length - end.length).split(/[?#]/)[0] ?? "";
    return fileName(agentFileBaseName(path), words) + end;
  };
  return withoutFileTokens(text)
    .replace(LINKS, (link, label: string, target: string) => {
      const path = target.match(FILE_URL)?.[0];
      if (path === undefined) return link;
      return label.trim() && !label.includes("/v1/") ? label : nameOf(path);
    })
    .replace(FILE_URL, nameOf);
}

/** Parameters that sign a link or let its holder in, by their whole name or a word in it. */
const SIGNING =
  /token|signature|secret|passw|credential|session|jwt|hmac|api[-_]?key|access[-_]?key|key[-_]?pair|auth(?!or)|(?:^|[-_.])(?:sig|sign|key|ft|code|otp|pwd|sid|sas|ticket|policy|hash|nonce|state|expires?|exp|se|sp|sr|sv)$/i;
/** A long value of letters and digits is a key under any name. */
const OPAQUE = /^(?=.*\d)(?=.*[a-z])[\w.~+/%=-]{40,}$/i;

/**
 * Text whose links let nobody in: one signed by its query or fragment (a storage link, a sign-in
 * link) keeps only its address, and a user name and password before a host go. An ordinary query
 * stays. A secret that is part of a link's path cannot be told from any other path.
 */
export function withoutSignedLinks(text: string): string {
  return text.replace(/[^\s<>"'`]+/g, (word) => {
    const link = word.replace(/:\/\/[^/?#]*@/, "://");
    const at = link.search(/[?#]/);
    if (at < 0) return link;
    const signed = link
      .slice(at)
      .split(/[?&;#]/)
      .some((pair) => {
        const eq = pair.indexOf("=");
        return eq > 0 && (SIGNING.test(pair.slice(0, eq)) || OPAQUE.test(pair.slice(eq + 1)));
      });
    if (!signed) return link;
    // What closes the sentence or the bracket around the link stays.
    return link.slice(0, at) + (/[)\]}.,;:!?*_~|]+$/.exec(link.slice(at + 1))?.[0] ?? "");
  });
}

/** Blocks as plain lines: what the screen shows, with list, quote and table marks a person can read. */
function lines(blocks: readonly Block[]): string[] {
  return blocks.flatMap((b): string[] => {
    switch (b.t) {
      case "p":
      case "h":
        return shownInline(b.text).split("\n");
      case "code":
        return b.text.split("\n");
      case "quote":
        return lines(b.blocks).map((line) => `> ${line}`);
      case "list":
        return b.items.flatMap((item, i) => {
          const mark = (b.ordered ? `${b.start + i}. ` : "- ") + (item.task ? (item.task === "done" ? "[x] " : "[ ] ") : "");
          const [first = "", ...rest] = lines(item.blocks);
          return [mark + first, ...rest.map((line) => `  ${line}`)];
        });
      case "table":
        return [b.head, ...b.rows].map((row) => b.head.map((_, i) => shownInline(row[i] ?? "")).join(" | "));
      default:
        return ["---"];
    }
  });
}

/** What one message says: its text, its files by name and its card's words. */
function body(m: ChatMessage, words: TranscriptWords): string {
  const text = lines(parseBlocks(withFileNames(m.text, words))).join("\n");
  // A delivered file its text already links is named there.
  const files =
    m.author.kind === "agent" ? (m.attachments ?? []).filter((a) => !a.path || !withoutFileTokens(m.text).includes(a.path)) : sentFiles(m);
  const card = m.widget ? widgetText(m.widget).filter(Boolean) : m.setupCard?.supported ? [m.setupCard.title] : [];
  const parts = [text, ...files.map((f) => `[${fileName(f.name, words)}]`), ...card.map((line) => withFileNames(line, words))].filter(
    Boolean,
  );
  if (parts.length === 0 && (m.widget || m.setupCard)) parts.push(`[${words.card}]`);
  return withoutSignedLinks(parts.join("\n"));
}

/**
 * Messages as plain text to paste elsewhere, in the order given: `[30 Dec 2026, 02:08] Mai: …`,
 * one blank line apart. It holds what the screen shows and never more: no file token, signed
 * link, server file path or id. A message the server gave no time for has none here either.
 */
export function transcript(messages: readonly ChatMessage[], words: TranscriptWords): string {
  return messages
    .map((m) => {
      // Always with its day and year, as it is read outside the app: "now" is never that day.
      const time = m.at === undefined ? "" : `[${formatDateTime(new Date(m.at), words.locale, new Date(0))}] `;
      const said = body(m, words);
      return `${time}${words.nameOf(m).replace(/\s+/g, " ").trim()}:${said.includes("\n") ? "\n" : " "}${said}`.trimEnd();
    })
    .join("\n\n");
}
