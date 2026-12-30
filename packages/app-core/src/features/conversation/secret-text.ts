import { withoutLinkSecrets } from "./transcript";

/**
 * Known key shapes, wherever they start in the text. The separator is required, so "skincare" is
 * no key, and `sk-`, `pk-` and `rk-` need a long unbroken run too, so "sk-hynix-prices" is none.
 */
const KNOWN_SECRET =
  /(?:^|[^A-Za-z0-9])(?:(?:sk|pk|rk)[-_][-_A-Za-z0-9]*[A-Za-z0-9]{16}|(?:gh[a-z]_|github_pat_|glpat-|xox[a-z]-|AKIA|AIza|eyJ)[-_A-Za-z0-9]{12})/;
/** Unbroken runs only: the words of a slug, an email address or a link are not one long key. */
const LONG_RUN = /[A-Za-z0-9]{20,}/g;
/** Runs that `/`, `+` or `_` may divide: a path, or a base64 key those characters happen to fall in. */
const DIVIDED_RUN = /[A-Za-z0-9/+_]{20,}/g;
/** The pieces a reader sees in a run: a word (capitalized or not), capitals, or a number. */
const PIECE = /[A-Z]?[a-z]+|[A-Z]+|\d+/g;
/**
 * Pieces of one or two characters that make a divided run a key. A 40-character random key has
 * about 17; a path, even one ending in an 11-character video id, seldom has 10.
 */
const KEY_SHORT_PIECES = 10;

const mixesLettersAndDigits = (run: string) => /[A-Za-z]/.test(run) && /\d/.test(run);
const looksShuffled = (run: string) => (run.match(PIECE) ?? []).filter((p) => p.length <= 2).length >= KEY_SHORT_PIECES;

/**
 * Whether `text` holds something shaped like a key or token (a known shape, a long unbroken run
 * mixing letters and digits, or a divided run of mostly tiny pieces), pasted by mistake. A best
 * effort that keeps it off the screen later, not a guarantee. It misses a short
 * password, a random value divided by hyphens (a UUID, for example) and a few short divided keys.
 * It also leaves out a link holding a long document id, which cannot be told from a key.
 */
export function holdsSecret(text: string): boolean {
  return (
    KNOWN_SECRET.test(text) ||
    (text.match(LONG_RUN) ?? []).some(mixesLettersAndDigits) ||
    (text.match(DIVIDED_RUN) ?? []).some(looksShuffled)
  );
}

/** A PEM private key, however its type is written. */
const PRIVATE_KEY = /-----BEGIN[A-Z0-9 ]*PRIVATE KEY-----/;
/** Dewee's own key prefixes. */
const DEWEE_KEY = /(?:^|[^A-Za-z0-9])(?:dfa|dfr)_[-_A-Za-z0-9]{8}/;
const BEARER = /\bbearer\s+[-._~+/A-Za-z0-9]{16,}/i;
/** A password or key written out after its name, in English or Vietnamese. */
const NAMED_SECRET =
  /(?:password|passwd|passcode|pwd|secret|token|api[-_ ]?key|mật khẩu|mat khau)["']?\s*(?:[:=]|\bis\b|là)\s*["']?[^\s"']{4,}/iu;

/**
 * Whether a draft must stay off the disk: anything `holdsSecret` finds, a private key, a bearer
 * token, a password written out after its name, or a link with a login or a signed query. It errs
 * towards not saving: such a draft stays in memory and the warnings about unsent work count it. A
 * best effort, not a guarantee: a password on its own reads like any word.
 */
export function draftHoldsSecret(text: string): boolean {
  const plain = text.normalize("NFC");
  return (
    holdsSecret(plain) ||
    PRIVATE_KEY.test(plain) ||
    DEWEE_KEY.test(plain) ||
    BEARER.test(plain) ||
    NAMED_SECRET.test(plain) ||
    withoutLinkSecrets(plain) !== plain
  );
}
