import { Fragment, type ReactNode } from "react";
import { useRuntime } from "../../runtime";
import { splitMentions } from "./ui-helpers";

/**
 * Agent message text as a safe subset of GitHub-flavoured markdown: paragraphs, headings,
 * bold/italic/strike, inline and fenced code, bullet and numbered lists, block quotes, tables
 * and links. It builds React elements only: raw HTML in the text stays text, nothing is
 * injected as markup, and no remote resource loads (an image is shown as a link to it).
 * Links open outside the app, and only http, https and mailto links are links at all.
 */

type Block =
  | { t: "p"; text: string }
  | { t: "h"; level: number; text: string }
  | { t: "code"; text: string }
  | { t: "quote"; text: string }
  | { t: "list"; ordered: boolean; start: number; items: string[] }
  | { t: "table"; head: string[]; rows: string[][] }
  | { t: "hr" };

const FENCE = /^\s*(```|~~~)/;
const HEADING = /^(#{1,6})\s+(.*?)\s*#*\s*$/;
const BULLET = /^\s*[-*+]\s+(.*)$/;
const NUMBERED = /^\s*(\d{1,9})[.)]\s+(.*)$/;
const RULE = /^\s*([-*_])(\s*\1){2,}\s*$/;
const TABLE_SEP = /^\s*\|?\s*:?-{1,}:?\s*(\|\s*:?-{1,}:?\s*)*\|?\s*$/;

function cells(line: string): string[] {
  const s = line.trim().replace(/^\|/, "").replace(/\|$/, "");
  return s.split(/(?<!\\)\|/).map((c) => c.trim().replace(/\\\|/g, "|"));
}

/** Splits text into blocks. Exported for tests. */
export function parseBlocks(src: string): Block[] {
  const lines = src.replace(/\r\n?/g, "\n").split("\n");
  const out: Block[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i] ?? "";
    if (!line.trim()) {
      i++;
      continue;
    }
    const fence = FENCE.exec(line);
    if (fence) {
      const body: string[] = [];
      i++;
      while (i < lines.length && !(lines[i] ?? "").trim().startsWith(fence[1] ?? "```")) body.push(lines[i++] ?? "");
      i++;
      out.push({ t: "code", text: body.join("\n") });
      continue;
    }
    const h = HEADING.exec(line);
    if (h) {
      out.push({ t: "h", level: (h[1] ?? "#").length, text: h[2] ?? "" });
      i++;
      continue;
    }
    if (RULE.test(line)) {
      out.push({ t: "hr" });
      i++;
      continue;
    }
    if (line.includes("|") && TABLE_SEP.test(lines[i + 1] ?? "")) {
      const head = cells(line);
      const rows: string[][] = [];
      i += 2;
      while (i < lines.length && (lines[i] ?? "").includes("|") && (lines[i] ?? "").trim()) rows.push(cells(lines[i++] ?? ""));
      out.push({ t: "table", head, rows });
      continue;
    }
    if (/^\s*>/.test(line)) {
      const body: string[] = [];
      while (i < lines.length && /^\s*>/.test(lines[i] ?? "")) body.push((lines[i++] ?? "").replace(/^\s*>\s?/, ""));
      out.push({ t: "quote", text: body.join("\n") });
      continue;
    }
    const bullet = BULLET.exec(line);
    const numbered = NUMBERED.exec(line);
    if (bullet || numbered) {
      const ordered = !bullet;
      const re = ordered ? NUMBERED : BULLET;
      const items: string[] = [];
      while (i < lines.length) {
        const l = lines[i] ?? "";
        const m = re.exec(l);
        if (m) items.push((ordered ? m[2] : m[1]) ?? "");
        else if (l.trim() && /^\s{2,}/.test(l) && items.length) items[items.length - 1] += `\n${l.trim()}`;
        else break;
        i++;
      }
      out.push({ t: "list", ordered, start: ordered ? Number(numbered?.[1] ?? 1) : 1, items });
      continue;
    }
    const body: string[] = [];
    while (i < lines.length) {
      const l = lines[i] ?? "";
      if (!l.trim() || FENCE.test(l) || HEADING.test(l) || /^\s*>/.test(l) || BULLET.test(l) || NUMBERED.test(l)) break;
      if (l.includes("|") && TABLE_SEP.test(lines[i + 1] ?? "")) break;
      body.push(l);
      i++;
    }
    out.push({ t: "p", text: body.join("\n") });
  }
  return out;
}

/** Only these link targets become links; anything else (javascript:, data:, relative paths) stays text. */
export function safeHref(raw: string): string | undefined {
  try {
    const url = new URL(raw.trim());
    return url.protocol === "https:" || url.protocol === "http:" || url.protocol === "mailto:" ? url.href : undefined;
  } catch {
    return undefined;
  }
}

// Order matters: code first so nothing inside it is formatted.
const INLINE =
  /(`+)([^`]|[^`][\s\S]*?[^`])\1|!?\[([^\]\n]*)\]\(([^)\s]+)\)|\*\*([^*\n]+)\*\*|__([^_\n]+)__|~~([^~\n]+)~~|\*([^*\n]+)\*|(?<![\w])_([^_\n]+)_(?![\w])/;

function Inline({ text, names }: { text: string; names: string[] }): ReactNode {
  const { openExternal } = useRuntime();
  const render = (s: string, depth: number): ReactNode[] => {
    const out: ReactNode[] = [];
    let rest = s;
    let k = 0;
    while (rest) {
      const m = depth < 4 ? INLINE.exec(rest) : null;
      if (!m) {
        out.push(...plain(rest, k));
        break;
      }
      if (m.index > 0) out.push(...plain(rest.slice(0, m.index), k++));
      const key = `${depth}-${k++}`;
      if (m[1]) out.push(<code key={key}>{m[2]}</code>);
      else if (m[4] !== undefined) {
        const label = m[3] || m[4];
        const href = safeHref(m[4]);
        out.push(
          href ? (
            <a
              key={key}
              href={href}
              target="_blank"
              rel="noopener noreferrer"
              onClick={(e) => {
                e.preventDefault();
                openExternal(href);
              }}
            >
              {render(label, depth + 1)}
            </a>
          ) : (
            <Fragment key={key}>{label}</Fragment>
          ),
        );
      } else if (m[5] ?? m[6]) out.push(<strong key={key}>{render((m[5] ?? m[6]) as string, depth + 1)}</strong>);
      else if (m[7]) out.push(<s key={key}>{render(m[7], depth + 1)}</s>);
      else out.push(<em key={key}>{render((m[8] ?? m[9]) as string, depth + 1)}</em>);
      rest = rest.slice(m.index + m[0].length);
    }
    return out;
  };
  const plain = (s: string, k: number): ReactNode[] =>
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

/** Blocks with stable ids: their position, as a message's text never changes once shown. */
function withIds<T>(items: readonly T[], prefix: string): { id: string; item: T }[] {
  return items.map((item, n) => ({ id: `${prefix}${n}`, item }));
}

function BlockView({ b, names }: { b: Block; names: string[] }) {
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
        <p className="md-h">
          <strong>
            <Inline text={b.text} names={names} />
          </strong>
        </p>
      );
    case "code":
      return (
        <pre className="md-code">
          <code>{b.text}</code>
        </pre>
      );
    case "quote":
      return (
        <blockquote className="md-quote" style={{ whiteSpace: "pre-wrap" }}>
          <Inline text={b.text} names={names} />
        </blockquote>
      );
    case "hr":
      return <hr />;
    case "list": {
      const items = withIds(b.items, "li").map(({ id, item }) => (
        <li key={id} style={{ whiteSpace: "pre-wrap" }}>
          <Inline text={item} names={names} />
        </li>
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
                {cols.map(({ id, item }) => (
                  <th key={id} scope="col">
                    <Inline text={item} names={names} />
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {withIds(b.rows, "r").map(({ id, item: row }) => (
                <tr key={id}>
                  {cols.map(({ id: col }, c) => (
                    <td key={col}>
                      <Inline text={row[c] ?? ""} names={names} />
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

/** An agent's message as formatted text. */
export function MarkdownText({ text, names, small }: { text: string; names: string[]; small?: boolean }) {
  return (
    <div className={small ? "md s13" : "md"} style={{ overflowWrap: "anywhere" }}>
      {withIds(parseBlocks(text), "b").map(({ id, item }) => (
        <BlockView key={id} b={item} names={names} />
      ))}
    </div>
  );
}
