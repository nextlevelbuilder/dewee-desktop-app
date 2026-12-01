/** A room page (`/chat/<room>`); the panel opens beside the conversation already on screen. */
const ROOM_PATH = /^\/chat\/[^/]+$/;

/** Catalog app ids: lowercase letters, digits, dots, dashes and underscores, at most 128 characters. */
const APP_ID = /^[a-z0-9][a-z0-9._-]{0,127}$/;

/**
 * The `?app=` value if it has the shape of a catalog app id, or null. Anything else is
 * dropped before it reaches a link, a redirect or a lookup.
 */
export function safeAppId(value: string | null | undefined): string | null {
  return value && APP_ID.test(value) ? value : null;
}

/**
 * Where to open a mini-app as a panel: the current room with `?app=` set (keeping its
 * other parameters), or the rooms page, which opens the first room on wide windows.
 * An id that is not a catalog id opens no panel.
 */
export function panelHref(appId: string, location: { pathname: string; search: string }): string {
  const id = safeAppId(appId);
  if (ROOM_PATH.test(location.pathname)) {
    const params = new URLSearchParams(location.search);
    if (id) params.set("app", id);
    else params.delete("app");
    const query = params.toString();
    return query ? `${location.pathname}?${query}` : location.pathname;
  }
  return id ? `/chat?${new URLSearchParams({ app: id }).toString()}` : "/chat";
}
