/**
 * The conversation's copy for a file problem, shared by the composer's file chips and a
 * message's delivery line, so both explain the same problem the same way.
 */

import type { convMessages } from "./messages";
import type { AttachmentProblem } from "./use-attachments";

/** A key of the conversation's catalog. */
export type ConvKey = keyof typeof convMessages.en & string;

/** Copy for why a file is not attached, or why a chat turn naming files was refused. */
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
