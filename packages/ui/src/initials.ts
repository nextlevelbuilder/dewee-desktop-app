/**
 * Initials for an avatar, safe for Vietnamese and emoji names.
 *
 * Rule: the first character of the first word, plus the first character of the last word
 * when the name has two or more words ("Nguyễn Minh" -> "NM", "Trần Thị Mai" -> "TM",
 * "Đặng" -> "Đ"). A "character" is a user-perceived character (grapheme cluster), so a
 * base letter keeps its combining marks and a joined emoji stays whole. Words with no
 * letter, digit or symbol ("-", "(") are skipped, as is leading punctuation in a word.
 * Bracketed asides are qualifiers, not part of the name, so they are dropped first
 * ("Setup Concierge (beta)" -> "SC", "Minh (on leave)" -> "M"); a name that is only an
 * aside keeps it ("(Bot)" -> "B"). Empty or unusable names give "?".
 *
 * The name is normalised to NFC first, so a decomposed "Nguyê\u0303n" and a precomposed
 * "Nguyễn" give the same initial. `Intl.Segmenter` is used where it exists; without it a
 * fallback keeps combining marks, emoji modifiers and zero-width-joined emoji together.
 */
export function avatarInitials(name: string, locale?: string): string {
  const normal = name.normalize("NFC");
  const unbracketed = usableWords(normal.replace(BRACKETED, " "));
  const words = unbracketed.length > 0 ? unbracketed : usableWords(normal);
  const first = words[0];
  if (first === undefined) return "?";
  const last = words.length > 1 ? words[words.length - 1] : undefined;
  const initials = [first, last]
    .filter((w): w is string => w !== undefined)
    .map((w) => firstGrapheme(w).toLocaleUpperCase(locale))
    .join("");
  return initials.normalize("NFC");
}

/** A balanced bracketed aside, such as "(beta)", "[bot]" or "（bạn）". */
const BRACKETED = /\([^()]*\)|\[[^[\]]*\]|\{[^{}]*\}|（[^（）]*）/gu;

/** Words with a letter, digit or symbol, leading punctuation removed. */
function usableWords(text: string): string[] {
  return text
    .split(/\s+/)
    .map((w) => w.replace(/^\p{P}+/u, ""))
    .filter((w) => /[\p{L}\p{N}\p{S}]/u.test(w));
}

/** Combining marks, variation selectors (both \p{M}) and emoji skin-tone modifiers. */
const EXTEND = "[\\p{M}\\u{1F3FB}-\\u{1F3FF}]";
/** A base character with its extenders, then any zero-width-joined continuations. */
const CLUSTER = new RegExp(`^(?:\\p{RI}\\p{RI}|[^\\p{M}]${EXTEND}*(?:\\u200D[^\\p{M}]${EXTEND}*)*)`, "u");

interface SegmenterLike {
  segment(input: string): Iterable<{ segment: string }>;
}
type SegmenterCtor = new (locale?: string, options?: { granularity: "grapheme" }) => SegmenterLike;

/** One segmenter per constructor, since avatars compute initials on every render. */
let cached: { ctor: SegmenterCtor; segmenter: SegmenterLike } | undefined;

/**
 * First grapheme cluster of a non-empty string. `Intl.Segmenter` is looked up at call
 * time so tests can remove it; the instance is reused while the constructor is the same.
 */
export function firstGrapheme(text: string): string {
  const Segmenter = (globalThis.Intl as { Segmenter?: SegmenterCtor } | undefined)?.Segmenter;
  if (typeof Segmenter === "function") {
    if (cached?.ctor !== Segmenter) cached = { ctor: Segmenter, segmenter: new Segmenter(undefined, { granularity: "grapheme" }) };
    for (const { segment } of cached.segmenter.segment(text)) return segment;
    return "";
  }
  return CLUSTER.exec(text)?.[0] ?? Array.from(text)[0] ?? "";
}
