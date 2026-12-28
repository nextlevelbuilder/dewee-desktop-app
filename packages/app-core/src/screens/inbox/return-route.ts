import { safeReturnPath } from "../../features/work/return-path";

/**
 * Conversation routes the trusted approval dialog may send someone back to, at the depths
 * the route table serves them. `param` allows one more segment (the room or person).
 * `/compact` is the narrow room view, which renders the same approval card.
 */
const CONVERSATION_ROUTES: readonly { segments: readonly string[]; param: boolean }[] = [
  { segments: ["chat"], param: true },
  { segments: ["dm"], param: true },
  { segments: ["rooms"], param: true },
  { segments: ["shared"], param: true },
  { segments: ["workbench", "chat"], param: false },
  { segments: ["compact"], param: false },
];

/** Query keys that select the conversation itself. Panel state such as `app` is not carried back. */
const KEPT_PARAMS = ["thread"] as const;

// Browsers resolve "." and ".." segments, including their percent-encoded forms, when the
// router pushes the URL, so "/chat/%2e%2e/apps/x" would land on "/apps/x". Refuse them outright.
const isDotSegment = (segment: string) => {
  const decoded = segment.replace(/%2e/gi, ".");
  return decoded === "." || decoded === "..";
};

const matchesRoute = (segments: string[]) =>
  CONVERSATION_ROUTES.some((route) => {
    const extra = segments.length - route.segments.length;
    if (extra < 0 || extra > (route.param ? 1 : 0)) return false;
    if (extra === 1 && segments[segments.length - 1] === "") return false;
    return route.segments.every((s, i) => segments[i] === s);
  });

/**
 * The `from` value the Inbox may offer as "Back to conversation": a safe internal path to
 * a conversation route, reduced to its path and the keys that pick the conversation.
 * Anything else returns null, which means the plain Inbox.
 */
export function conversationReturnPath(value: string | null | undefined): string | null {
  const path = safeReturnPath(value);
  if (!path) return null;
  const queryStart = path.search(/[?#]/);
  const pathname = queryStart === -1 ? path : path.slice(0, queryStart);
  const segments = pathname.split("/").slice(1);
  if (segments.some(isDotSegment) || !matchesRoute(segments)) return null;
  const query = queryStart !== -1 && path[queryStart] === "?" ? (path.slice(queryStart + 1).split("#", 1)[0] ?? "") : "";
  const source = new URLSearchParams(query);
  const kept = new URLSearchParams();
  for (const key of KEPT_PARAMS) {
    const v = source.get(key);
    if (v) kept.set(key, v);
  }
  const search = kept.toString();
  return search ? `${pathname}?${search}` : pathname;
}
