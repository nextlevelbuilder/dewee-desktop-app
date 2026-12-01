import { safeReturnPath } from "../../features/work/return-path";

/**
 * Conversation routes the trusted approval dialog may send someone back to, with their
 * sub-paths. `/compact` is the narrow room view, which renders the same approval card.
 */
const CONVERSATION_ROUTES = ["/chat", "/dm", "/shared", "/workbench/chat", "/compact"] as const;

// Browsers resolve "." and ".." segments, including their percent-encoded forms, when the
// router pushes the URL, so "/chat/%2e%2e/apps/x" would land on "/apps/x". Refuse them outright.
const isDotSegment = (segment: string) => {
  const decoded = segment.replace(/%2e/gi, ".");
  return decoded === "." || decoded === "..";
};

/**
 * The `from` value the Inbox may offer as "Back to conversation": a safe internal path that
 * points at a conversation route. Anything else returns null, which means the plain Inbox.
 */
export function conversationReturnPath(value: string | null | undefined): string | null {
  const path = safeReturnPath(value);
  if (!path) return null;
  const pathname = path.split(/[?#]/, 1)[0] ?? "";
  if (pathname.split("/").some(isDotSegment)) return null;
  return CONVERSATION_ROUTES.some((route) => pathname === route || pathname.startsWith(`${route}/`)) ? path : null;
}
