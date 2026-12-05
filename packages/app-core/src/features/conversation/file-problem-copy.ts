/**
 * The conversation's copy for a file problem: on a file's chip in the composer, and on the
 * delivery line of a turn the server refused for a file's type, which adds the next step.
 */

import type { convMessages } from "./messages";
import type { AttachmentProblem, TypeRefusal } from "./use-attachments";

/** A key of the conversation's catalog. */
export type ConvKey = keyof typeof convMessages.en & string;

/** Copy for why a file is not attached, on its chip in the composer. */
export const PROBLEM_COPY = {
  "too-large": "fileTooLarge",
  empty: "fileEmpty",
  off: "fileOff",
  refused: "fileRefused",
  "type-refused": "fileTypeRefused",
  "type-mismatch": "fileTypeMismatch",
  "macro-content": "fileMacros",
  "text-encoding": "fileNotUtf8",
  "rate-limited": "fileRateLimited",
  certificate: "fileCertificate",
  failed: "fileFailed",
} as const satisfies Record<AttachmentProblem, ConvKey>;

/**
 * Copy for a chat turn refused for a file's type: what was wrong, then the next step. A refused
 * turn offers only Delete, so the next step is always a new message. The server does not say
 * which file it refused, so a turn with more than one file names none of them.
 */
const TURN_REFUSAL_COPY = {
  one: {
    "type-refused": "turnFileTypeRefused",
    "type-mismatch": "turnFileTypeMismatch",
    "macro-content": "turnFileMacros",
    "text-encoding": "turnFileNotUtf8",
  },
  many: {
    "type-refused": "turnFilesTypeRefused",
    "type-mismatch": "turnFilesTypeMismatch",
    "macro-content": "turnFilesMacros",
    "text-encoding": "turnFilesNotUtf8",
  },
} as const satisfies Record<"one" | "many", Record<TypeRefusal, ConvKey>>;

/** The copy key for a turn refused for a file's type, given how many files the turn carried. */
export function turnRefusalCopy(refusal: TypeRefusal, fileCount: number): ConvKey {
  return TURN_REFUSAL_COPY[fileCount > 1 ? "many" : "one"][refusal];
}
