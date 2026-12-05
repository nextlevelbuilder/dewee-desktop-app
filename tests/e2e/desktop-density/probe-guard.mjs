// A static guard on density-probe.js, run before the probe goes into the macOS density test's
// build (wkwebview-build.mjs). The probe is meant to read the page only. This guard refuses the
// common ways a script writes to a page or reaches past its own nodes: storage, style sheets
// and <style>, attribute/dataset/class/style writes on any element but the probe's own, DOM
// insertions other than the probe's, navigation from `document`, global objects and computed
// member access. It is a guard, not a proof: JavaScript has more ways to write than a static
// check can list, so a change to the probe is still reviewed like any other source.

// The only reads the probe makes of the document root (`const root = document.documentElement`).
const ROOT_READS = ["root.dataset.density ??", "root.dataset.theme ??", "getComputedStyle(root)"];
// The elements the probe creates: a canvas to resolve --paper, and its own output nodes.
const CREATED = new Set(["canvas", "div", "span", "p"]);
// The probe's only DOM insertions: its output nodes, appended to <body>.
const INSERTIONS = ["out.append(label, text)", "document.body.append(out)"];
// The only reads of <body>, besides that insertion.
const BODY_READS = ["if (!document.body) return;", "if (document.body) launch", "el === document.body"];
// The only properties the probe sets: on its canvas, its output nodes and its own record.
const ASSIGNED = new Set([
  "canvas.width",
  "canvas.height",
  "context.fillStyle",
  "out.style.cssText",
  "text.textContent",
  "launch.body",
  "launch.firstFrame",
  "launch.domContentLoaded",
]);

// Refused anywhere in the probe, strings included (so a name split across strings is caught
// by its parts where it can be: any "storage", "cookie" or "indexedDB").
const REFUSED = [
  [/storage/i, "storage"],
  [/indexedDB/i, "indexedDB"],
  [/cookie/i, "cookies"],
  [/\bcaches\b/, "the cache API"],
  [/<\s*\/?\s*(style|link|script|meta|base)\b/i, "markup for <style>, <link>, <script>, <meta> or <base>"],
  [/\b(styleSheets|insertRule|deleteRule|addRule|removeRule|adoptedStyleSheets|CSSStyleSheet|replaceSync)\b/, "style sheets"],
  [/\b(innerHTML|outerHTML|insertAdjacent\w*|createRange|createContextualFragment|DOMParser|setHTML\w*|parseHTML\w*)\b/, "HTML parsing"],
  [/\b(querySelector(All)?|getElements?By\w+|closest|elementsFromPoint|elementFromPoint)\b/, "element lookups"],
  [
    /\b(parentNode|parentElement|ownerDocument|firstChild|lastChild|firstElementChild|lastElementChild|nextSibling|previousSibling|nextElementSibling|previousElementSibling|childNodes|children|scrollingElement)\b/,
    "DOM navigation",
  ],
  [
    /\bdocument\s*\.\s*(head|forms|images|links|scripts|all|write|writeln|open|close|designMode|execCommand|adoptNode|importNode|append|prepend|replaceChildren)\b/,
    "document's other parts or writers",
  ],
  [
    /\b(window|globalThis|self|top|parent|frames|opener|frameElement|Reflect|Proxy|eval|Function|import|require)\b/,
    "global objects or dynamic code",
  ],
  [/\bObject\s*\.\s*(assign|defineProperty|defineProperties|setPrototypeOf)\b/, "Object writers"],
  [
    /\b(classList|className|attributes|removeAttribute|toggleAttribute|setAttributeNS|setAttributeNode\w*|removeAttributeNode)\b/,
    "attribute and class writes",
  ],
];

const count = (source, pattern) => (source.match(pattern) ?? []).length;
const occurrences = (source, snippets) => snippets.reduce((sum, snippet) => sum + source.split(snippet).length - 1, 0);
const KEYWORDS = new Set([
  "const",
  "let",
  "var",
  "return",
  "of",
  "in",
  "case",
  "typeof",
  "void",
  "yield",
  "await",
  "else",
  "do",
  "new",
  "delete",
  "throw",
]);

/** The probe's source without comments, as the guard reads it. */
export function stripComments(source) {
  return source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`\\])\/\/.*$/gm, "$1");
}

/** What the guard refuses in the probe's source: an empty list when it passes. */
export function probeProblems(rawSource) {
  const source = stripComments(rawSource);
  const problems = [];
  for (const [pattern, what] of REFUSED) {
    const found = source.match(pattern);
    if (found) problems.push(`${what} (${found[0]})`);
  }

  // The document root: reached once, then only read.
  if (count(source, /\bdocumentElement\b/g) !== 1 || !source.includes("const root = document.documentElement;")) {
    problems.push("the document root must be reached once, as `const root = document.documentElement;`");
  }
  if (count(source, /\broot\b/g) !== occurrences(source, ROOT_READS) + 1) {
    problems.push(`the document root is used other than by ${ROOT_READS.join(", ")}`);
  }
  if (
    count(source, /\bdataset\b/g) !==
    occurrences(
      source,
      ROOT_READS.filter((read) => read.includes("dataset")),
    )
  ) {
    problems.push("dataset is used other than to read the root's density and theme");
  }

  // <body>: read, and given the probe's output node; nothing else.
  if (
    count(source, /\bdocument\s*\.\s*body\b/g) !==
    occurrences(source, [...BODY_READS, ...INSERTIONS.filter((call) => call.startsWith("document.body"))])
  ) {
    problems.push("document.body is used other than to check for it and append the probe's output");
  }

  // Writes on elements: attributes on the probe's label only, style on its output node only.
  if (count(source, /setAttribute\b/g) !== count(source, /\blabel\.setAttribute\(/g)) {
    problems.push("setAttribute is called on something other than the probe's own label");
  }
  if (count(source, /\bstyle\b/g) !== occurrences(source, ["out.style.cssText = "])) {
    problems.push("style is used other than to hide the probe's output node (out.style.cssText)");
  }
  const created = [...source.matchAll(/createElement\s*\(\s*(["'])([a-z]+)\1\s*\)/g)];
  if (count(source, /createElement/g) !== created.length || created.some((call) => !CREATED.has(call[2]))) {
    problems.push(`createElement is used other than for ${[...CREATED].join(", ")}`);
  }

  // DOM insertions and removals: the probe's own output only.
  if (
    count(
      source,
      /\.\s*(append|prepend|appendChild|insertBefore|replaceChild|removeChild|replaceChildren|replaceWith|before|after|remove|insertAdjacentElement)\s*\(/g,
    ) !== occurrences(source, INSERTIONS)
  ) {
    problems.push(`the DOM is changed other than by ${INSERTIONS.join(" and ")}`);
  }

  // Property writes: only the probe's own objects.
  const assignment = /((?:[A-Za-z_$][\w$]*\s*\??\.\s*)+[A-Za-z_$][\w$]*)\s*(?:\*\*|>>>|<<|>>|&&|\|\||\?\?|[-+*/%&|^])?=(?![=>])/g;
  for (const [, target] of source.matchAll(assignment)) {
    const chain = target.replace(/[\s?]/g, "");
    if (!ASSIGNED.has(chain)) problems.push(`sets ${chain}`);
  }
  if (count(source, /\]\s*(?:\*\*|>>>|<<|>>|&&|\|\||\?\?|[-+*/%&|^])?=(?![=>])/g) !== occurrences(source, ["const [r, g, b] ="])) {
    problems.push("assigns through brackets");
  }

  // Member access by a computed name (`x["local" + "Storage"]`): only numeric indexes.
  for (const access of source.matchAll(/([\w$]+|[)\]])\s*(\?\.)?\s*\[([^\]]*)\]?/g)) {
    if (KEYWORDS.has(access[1])) continue;
    if (!/^\s*\d+\s*$/.test(access[3])) problems.push(`computed member access (${access[0].trim()})`);
  }
  return problems;
}
