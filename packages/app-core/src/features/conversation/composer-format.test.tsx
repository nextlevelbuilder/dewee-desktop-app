// @vitest-environment jsdom
import { cleanup } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { createTestRuntime, renderScreen } from "../start/test-runtime.test-utils";
import { activeFormats, type Format, formatEdit, refusalOf } from "./composer-format";
import { MarkdownText } from "./markdown-text";

afterEach(cleanup);

/** Text with its selection written in: `a [[b]] c`, or `a ‸b` for a bare caret. */
function read(marked: string) {
  const caret = marked.indexOf("‸");
  if (caret >= 0) return { value: marked.replace("‸", ""), start: caret, end: caret };
  const start = marked.indexOf("[[");
  const end = marked.indexOf("]]") - 2;
  return { value: marked.replace("[[", "").replace("]]", ""), start, end };
}

function apply(marked: string, format: Format): string | null {
  const { value, start, end } = read(marked);
  const e = formatEdit(value, start, end, format);
  if (!e) return null;
  const next = value.slice(0, e.from) + e.text + value.slice(e.to);
  if (e.start === e.end) return `${next.slice(0, e.start)}‸${next.slice(e.start)}`;
  return `${next.slice(0, e.start)}[[${next.slice(e.start, e.end)}]]${next.slice(e.end)}`;
}

function html(text: string) {
  cleanup();
  const { container } = renderScreen(createTestRuntime({ demo: false }).runtime, <MarkdownText text={text} names={[]} />, "/");
  return container;
}

describe("inline formats", () => {
  it.each<[string, Format, string]>([
    ["say [[hello]] now", "bold", "say **[[hello]]** now"],
    ["say [[hello]] now", "italic", "say *[[hello]]* now"],
    ["say [[hello]] now", "strike", "say ~~[[hello]]~~ now"],
    ["say [[hello]] now", "code", "say `[[hello]]` now"],
    ["chào [[thế giới]] nhé", "bold", "chào **[[thế giới]]** nhé"],
    // Spaces at the ends stay outside, where the renderer needs them.
    ["say[[ hello ]]now", "bold", "say **[[hello]]** now"],
    // Marks that would run together use the other form.
    ["[[**hello**]]", "italic", "_[[**hello**]]_"],
    ["[[*hello*]]", "bold", "__[[*hello*]]__"],
    ["[[2 * 3]]", "italic", "_[[2 * 3]]_"],
    ["[[a`b]]", "code", "``[[a`b]]``"],
    // Bold inside the selection is taken in, not doubled.
    ["[[a **b** c]]", "bold", "**[[a b c]]**"],
    // Half of another format is never cut.
    ["a [[b *c]] d* e", "bold", "a __[[b *c d*]]__ e"],
    ["see [[`x]]y`", "bold", "see **[[`xy`]]**"],
    // Stars here would end the italic around them, so the other form is used.
    ["*a [[b]] c*", "bold", "*a __[[b]]__ c*"],
  ])("%s, %s", (from, format, to) => {
    expect(apply(from, format)).toBe(to);
    // And the same command again takes it off.
    expect(apply(to, format)).not.toBeNull();
    const { value, start, end } = read(to);
    expect(activeFormats(value, start, end).has(format)).toBe(true);
    const back = read(apply(to, format) as string).value;
    expect(activeFormats(back, 0, back.length).has(format)).toBe(false);
  });

  it("takes a format off from its text, its marks or a part of it", () => {
    expect(apply("**[[hello]]**", "bold")).toBe("[[hello]]");
    expect(apply("[[**hello**]]", "bold")).toBe("[[hello]]");
    expect(apply("__[[hello]]__", "bold")).toBe("[[hello]]");
    expect(apply("**one [[two]]**", "bold")).toBe("one [[two]]");
    expect(apply("**bold *[[both]]* on**", "italic")).toBe("**bold [[both]] on**");
  });

  it("formats each line by itself, after its list, quote and heading marks, as one edit", () => {
    const made = apply("[[one\n\n- two\n> three\n- [ ] four\n# five]]", "bold");
    expect(made).toBe("**[[one**\n\n- **two**\n> **three**\n- [ ] **four**\n# **five]]**");
    expect(apply(made as string, "bold")).toBe("[[one\n\n- two\n> three\n- [ ] four\n# five]]");
  });

  it("opens an empty pair at a caret, closes it again, and steps out of finished text", () => {
    expect(apply("‸", "bold")).toBe("**‸**");
    expect(apply("**‸**", "bold")).toBe("‸");
    expect(apply("**‸**", "italic")).toBe("**_‸_**");
    expect(apply("~~‸~~", "strike")).toBe("‸");
    expect(apply("hello ‸", "code")).toBe("hello `‸`");
    expect(apply("**hello‸**", "bold")).toBe("**hello**‸");
    expect(apply("**hel‸lo**", "bold")).toBe("hel‸lo");
  });

  it("formats the word a caret is inside, Vietnamese letters included", () => {
    expect(apply("xin ch‸ào bạn", "bold")).toBe("xin **ch‸ào** bạn");
    expect(apply("xin đ\u01b0\u01a1\u0323‸c", "italic")).toBe("xin *đ\u01b0\u01a1\u0323‸c*");
  });

  it("refuses what would show as stray marks", () => {
    expect(apply("```\n[[code]]\n```", "bold")).toBeNull();
    expect(apply("```\nco‸de\n```", "bold")).toBeNull();
    expect(apply("`co‸ de`", "bold")).toBeNull();
    expect(apply("[[   ]]", "bold")).toBeNull();
    expect(apply("[[one\ntwo]]", "link")).toBeNull();
    expect(apply("[[a [b] c]]", "link")).toBeNull();
  });
});

describe("inline formats around other blocks", () => {
  const table = "| a | b |\n|---|---|\n| c | d |";
  const shows = (marked: string) => [...html(read(marked).value).querySelectorAll("th, td")].map((c) => c.innerHTML);

  it("formats table text cell by cell, and takes it off again", () => {
    const head = apply("| [[a | b]] |\n|---|---|\n| c | d |", "bold") as string;
    expect(head).toBe("| **[[a** | **b]]** |\n|---|---|\n| c | d |");
    expect(shows(head)).toEqual(["<strong>a</strong>", "<strong>b</strong>", "c", "d"]);
    expect(read(apply(head, "bold") as string).value).toBe(table);

    const row = apply("| a | b |\n|---|---|\n[[| c | d |]]", "italic") as string;
    expect(shows(row)).toEqual(["a", "b", "<em>c</em>", "<em>d</em>"]);
  });

  it.each<[Format, string]>([
    ["bold", "strong"],
    ["code", "code"],
  ])("keeps a wholly selected table a table: %s", (format, tag) => {
    const made = apply(`[[${table}]]`, format) as string;
    expect(read(made).value.split("\n")[1]).toBe("|---|---|");
    expect(shows(made)).toEqual(["a", "b", "c", "d"].map((c) => `<${tag}>${c}</${tag}>`));
  });

  it("reads quoted tables, bare rows and escaped pipes", () => {
    expect(apply("> [[a | b\n> --|--\n> c | d]]", "bold")).toBe("> **[[a** | **b**\n> --|--\n> **c** | **d]]**");
    expect(apply("| a [[\\| x]] | b |\n|---|---|", "bold")).toBe("| a **[[\\| x]]** | b |\n|---|---|");
  });

  it("formats at a caret in a cell, and refuses beside the cells", () => {
    expect(apply("| wo‸rd | b |\n|---|---|", "bold")).toBe("| **wo‸rd** | b |\n|---|---|");
    expect(apply("| a | b |\n|---|---|\n| ‸ | d |", "bold")).toBe("| a | b |\n|---|---|\n| **‸** | d |");
    expect(apply("‸| a | b |\n|---|---|", "bold")).toBeNull();
    expect(apply("| a | b |\n|--‸-|---|", "bold")).toBeNull();
    expect(apply("| a | b |\n[[|---|---|]]", "bold")).toBeNull();
    expect(apply("| [[a | b]] |\n|---|---|", "link")).toBeNull();
  });

  it("neither lists a table nor cuts one in two", () => {
    expect(apply(`[[${table}]]`, "bullets")).toBeNull();
    expect(apply("| a | b |\n|---|---|\n[[| c | d |]]", "quote")).toBeNull();
    expect(apply("| a | b |\n|---|---|\n[[| c | d |]]", "codeblock")).toBeNull();
    expect(apply(`[[${table}]]`, "quote")).toBe("[[> | a | b |\n> |---|---|\n> | c | d |]]");
  });

  it("takes a quote off a whole code block or table, never off a part", () => {
    const code = "> ```\n> x\n> ```";
    const quoted = "> | a | b |\n> |---|---|\n> | c | d |";
    expect(apply("> ```\n> [[x]]\n> ```", "quote")).toBeNull();
    expect(apply("> ```\n> x‸\n> ```", "quote")).toBeNull();
    expect(apply("> | a | b |\n> |---|---|\n> | c | d‸ |", "quote")).toBeNull();
    expect(apply("> | a | b |\n[[> |---|---|\n> | c | d |]]", "quote")).toBeNull();
    expect(refusalOf(code, 8, 8, "quote")).toBe("cutBlock");
    expect(refusalOf(quoted, quoted.length, quoted.length, "quote")).toBe("cutBlock");
    expect(apply(`[[${code}]]`, "quote")).toBe("[[```\nx\n```]]");
    expect(apply(`[[${quoted}]]`, "quote")).toBe(`[[${table}]]`);
  });

  it("refuses text in cells past the head's, which messages do not show", () => {
    expect(apply("| a | b |\n|---|---|\n| c | d | [[e]] |", "bold")).toBeNull();
    expect(apply("| a | b |\n|---|---|\n[[| c | d | e |]]", "bold")).toBe("| a | b |\n|---|---|\n| **[[c** | **d]]** | e |");
  });

  it("leaves a horizontal rule alone", () => {
    expect(apply("[[a\n\n---\n\nb]]", "bold")).toBe("**[[a**\n\n---\n\n**b]]**");
    expect(apply("a\n\n[[---]]\n\nb", "bold")).toBeNull();
  });

  it("leaves a heading's closing # run out", () => {
    const made = apply("# [[five #]]", "bold") as string;
    expect(made).toBe("# **[[five]]** #");
    expect(html(read(made).value).textContent).toBe("five");
    expect(apply("# [[C#]]", "bold")).toBe("# **[[C#]]**");
  });

  it("refuses code that runs over a line break, and formats the text around it", () => {
    expect(apply("x `[[a\nb]]` y", "bold")).toBeNull();
    expect(apply("x [[`a\nb`]] y", "bold")).toBeNull();
    expect(apply("> x `a\n> [[b]]` y", "italic")).toBeNull();
    expect(apply("x `a\nb` [[y]]", "bold")).toBe("x `a\nb` **[[y]]**");
    // Marks as code would pair up with the ticks of the code already there.
    expect(apply("``a\n[[b]]\n`", "code")).toBeNull();
    // Two paragraphs: neither tick has a partner.
    expect(apply("x ` a\n\nb ` [[y]]", "bold")).toBe("x ` a\n\nb ` **[[y]]**");
  });

  it("refuses new code whose ticks an earlier line would take", () => {
    expect(apply("a ` b\n[[c]]", "code")).toBeNull();
    expect(apply("a b\n[[c]]", "code")).toBe("a b\n`[[c]]`");
  });

  it("stays quick on deeply repeated list marks, read as deep as messages show them", () => {
    const deep = `${"- ".repeat(5_000)}x`;
    const from = performance.now();
    activeFormats(deep, deep.length, deep.length);
    expect(performance.now() - from).toBeLessThan(200);
    expect(apply(`${"- ".repeat(6)}[[- x]]`, "bold")).toBe(`${"- ".repeat(6)}**[[- x]]**`);
  });

  it.each<[string, Format, string]>([
    ["[[   ]]", "bold", "noText"],
    ["a\n\n[[---]]", "bold", "noText"],
    ["```\n[[a]]\n```", "bold", "code"],
    ["`a‸ b`", "bold", "code"],
    ["`[[a\nb]]`", "link", "code"],
    ["[[a\n```\nb]]\n```", "quote", "cutBlock"],
    ["```\n[[a]]\n```", "bullets", "listBlock"],
    ["[[a\nb]]", "link", "linkSpan"],
    ["[[a [b] c]]", "link", "linkBrackets"],
    ["a ` b\n[[c]]", "code", "marks"],
  ])("says why %j refuses %s", (marked, format, why) => {
    expect(apply(marked, format)).toBeNull();
    const { value, start, end } = read(marked);
    expect(refusalOf(value, start, end, format)).toBe(why);
  });
});

describe("links", () => {
  it("asks for the part that is missing", () => {
    expect(apply("see [[the docs]] now", "link")).toBe("see [the docs](‸) now");
    expect(apply("see [[https://dewee.sh/a_(b)]]", "link")).toBe("see [‸](https://dewee.sh/a_(b))");
    expect(apply("see ‸", "link")).toBe("see [‸]()");
    // Not an address the renderer opens: it is a label.
    expect(apply("[[javascript:alert(1)]]", "link")).toBe("[javascript:alert(1)](‸)");
  });

  it("leaves the label, or the address of a link without one", () => {
    expect(apply("[the [[docs]]](https://a.b)", "link")).toBe("the [[docs]]");
    expect(apply("[the docs](‸)", "link")).toBe("the docs‸");
    expect(apply("[‸](https://a.b)", "link")).toBe("[[https://a.b]]");
    expect(apply("[[[](https://a.b)]]", "link")).toBe("[[https://a.b]]");
  });
});

describe("line formats", () => {
  it.each<[string, Format, string]>([
    ["[[one\ntwo]]", "bullets", "[[- one\n- two]]"],
    ["[[one\n\ntwo]]", "numbers", "[[1. one\n\n2. two]]"],
    ["[[one\n\ntwo]]", "quote", "[[> one\n>\n> two]]"],
    ["on‸e", "quote", "> on‸e"],
    ["‸", "bullets", "- ‸"],
    ["> on‸e", "bullets", "> - on‸e"],
    ["on‸e", "codeblock", "```\non‸e\n```"],
    ["[[one\ntwo]]", "codeblock", "```\n[[one\ntwo]]\n```"],
    ["[[one\ntwo]]", "code", "```\n[[one\ntwo]]\n```"],
    ["[[a ``` b]]", "codeblock", "````\n[[a ``` b]]\n````"],
  ])("%j, %s, and back", (from, format, to) => {
    expect(apply(from, format)).toBe(to);
    const { value, start, end } = read(to);
    expect(activeFormats(value, start, end).has(format === "code" ? "codeblock" : format)).toBe(true);
    const back = apply(to, format) as string;
    expect(read(back).value).toBe(read(from).value);
  });

  it("swaps one list for the other, counting each level", () => {
    expect(apply("[[- a\n  - b\n  - c\n- d\n  - e]]", "numbers")).toBe("[[1. a\n  1. b\n  2. c\n2. d\n  1. e]]");
    expect(apply("[[1. a\n2. b]]", "bullets")).toBe("[[- a\n- b]]");
  });

  it("leaves a line the selection only reaches the start of", () => {
    expect(apply("[[one\n]]two", "bullets")).toBe("[[- one]]\ntwo");
  });

  it.each<[string, Format]>([
    ["[[bb ```]]\n_  bb `", "quote"],
    ["``\n[[`]]", "numbers"],
    ["x `a\n[[b` y]]", "bullets"],
    ["[[x `a\nb` y]]", "bullets"],
    ["x `a\n[[b` y]]", "codeblock"],
    // Without its mark the line would join the one above, and the ticks would pair up.
    ["x ` a\n[[- b ` y]]", "bullets"],
    ["x ` a\n```\n[[b ` y]]\n```", "codeblock"],
  ])("refuses to change which backticks pair up: %j, %s", (marked, format) => {
    expect(apply(marked, format)).toBeNull();
    const { value, start, end } = read(marked);
    expect(refusalOf(value, start, end, format)).toBe("marks");
  });

  it("takes code that runs over a line break whole", () => {
    expect(apply("[[x `a\nb` y]]", "quote")).toBe("[[> x `a\n> b` y]]");
    expect(apply("[[x `a\nb` y]]", "codeblock")).toBe("```\n[[x `a\nb` y]]\n```");
    expect(apply("`x` [[y\nz]]", "bullets")).toBe("[[- `x` y\n- z]]");
  });

  it("takes a code block off the line of its list mark, and keeps the item", () => {
    expect(apply("- ```\n  x‸\n  ```", "codeblock")).toBe("- x‸");
    expect(apply("[[- ```\n  x\n    y\n  ```]]", "codeblock")).toBe("- [[x\n    y]]");
    expect(apply("> 1. ```\n>    [[x]]\n>    ```\nz", "codeblock")).toBe("> 1. [[x]]\nz");
    expect(apply("- [ ] ```‸\n  ```", "codeblock")).toBe("- [ ] ‸");
  });

  it("keeps words typed on the opening fence's line, and drops only a language name", () => {
    expect(apply("```npm install foo‸", "codeblock")).toBe("npm install foo‸");
    expect(apply("hi\n```npm install foo\nnpm te‸st\n```", "codeblock")).toBe("hi\nnpm install foo\nnpm te‸st");
    expect(apply("[[``` npm install foo\nnpm test\n```]]", "code")).toBe("[[npm install foo\nnpm test]]");
    expect(apply("- ```npm install foo\n  x‸\n  ```", "codeblock")).toBe("- npm install foo\n  x‸");
    expect(apply("> ```npm install foo\n> x‸\n> ```\nz", "codeblock")).toBe("> npm install foo\n> x‸\nz");
    // One word is a language only where there is code under it.
    expect(apply("```hello‸", "codeblock")).toBe("hello‸");
    expect(apply("```hello\n\n```‸", "codeblock")).toBe("hello\n‸");
    expect(apply("```js\nx‸\n```", "codeblock")).toBe("x‸");
    expect(apply("- ```js\n  x‸\n  ```", "codeblock")).toBe("- x‸");
  });

  it("takes a code block that ends in an empty line whole", () => {
    expect(apply("[[```\nx\n]]", "quote")).toBe("[[> ```\n> x\n>]]");
    expect(apply("```\n[[x\n]]", "quote")).toBeNull();
  });

  it.each<[string, Format]>([
    ["[[> ```\n> x]]\nafter", "quote"],
    ["[[> a | b\n> --|--]]\nc | d", "quote"],
    // The second table would become rows of the first.
    ["[[> a | b\n> --|--]]\nc | d\n--|--", "quote"],
    ["a| a | b |\n[[|---|---|]]", "bullets"],
    ["[[- a | b\n- --|--]]", "bullets"],
    ["[[````\n```\nx\n````]]\nafter", "codeblock"],
  ])("refuses to make other lines code or a table: %j, %s", (marked, format) => {
    expect(apply(marked, format)).toBeNull();
    const { value, start, end } = read(marked);
    expect(refusalOf(value, start, end, format)).toBe("marks");
  });

  it("takes a quote off an unclosed code block with only empty lines under it", () => {
    expect(apply("[[> ```\n> x]]\n", "quote")).toBe("[[```\nx]]\n");
  });

  it("refuses to cut a code block, or to mark up its lines", () => {
    expect(apply("[[a\n```\nb]]\n```", "quote")).toBeNull();
    expect(apply("[[a\n```\nb]]\n```", "codeblock")).toBeNull();
    expect(apply("```\n[[b]]\n```", "bullets")).toBeNull();
  });
});

describe("what the commands write", () => {
  it.each<[Format, string]>([
    ["bold", "strong"],
    ["italic", "em"],
    ["strike", "s"],
    ["code", "code"],
    ["quote", "blockquote"],
    ["bullets", "ul > li"],
    ["numbers", "ol > li"],
    ["codeblock", "pre > code"],
  ])("%s shows as %s in a message", (format, selector) => {
    const { value } = read(apply("[[xin chào]]", format) as string);
    const shown = html(value).querySelector(selector);
    expect(shown?.textContent?.trim()).toBe("xin chào");
  });

  it("a link shows as one once it has its address", () => {
    const { value, start } = read(apply("[[the docs]]", "link") as string);
    const link = html(`${value.slice(0, start)}https://dewee.sh${value.slice(start)}`).querySelector("a");
    expect(link?.textContent).toBe("the docs");
    expect(link?.getAttribute("href")).toBe("https://dewee.sh/");
  });

  it("never loses or adds words, whatever is selected", () => {
    const text =
      "a **b *c* d** `e` ~~f~~ [g](https://h.i) _j_\n- k **l**\n> m\n\n1. n o\n\n---\n\n# p #\nq `r\ns` t\n\n| u | v |\n|---|---|\n| w | x |";
    const words = (s: string) => html(s).textContent?.replace(/\s+/g, "");
    const plain = words(text);
    for (let a = 0; a < text.length; a++) {
      for (let b = a; b <= text.length; b += 7) {
        for (const format of ["bold", "italic", "strike"] as const) {
          const e = formatEdit(text, a, b, format);
          if (!e || a === b) continue;
          const next = text.slice(0, e.from) + e.text + text.slice(e.to);
          if (next.replace(/[*_~]/g, "") !== text.replace(/[*_~]/g, "")) throw new Error(`${format} ${a}-${b}: ${next}`);
          // Rendering every case is slow; a sample shows no mark is left standing.
          if ((a * 31 + b) % 23 === 0) expect(words(next), `${format} ${a}-${b}: ${next}`).toBe(plain);
        }
      }
    }
  });
});
