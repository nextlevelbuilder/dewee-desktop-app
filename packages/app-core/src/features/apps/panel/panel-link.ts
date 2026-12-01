/** A room page (`/chat/<room>`); the panel opens beside the conversation already on screen. */
const ROOM_PATH = /^\/chat\/[^/]+$/;

/**
 * Where to open a mini-app as a panel: the current room with `?app=` set (keeping its
 * other parameters), or the rooms page, which opens the first room on wide windows.
 */
export function panelHref(appId: string, location: { pathname: string; search: string }): string {
  if (ROOM_PATH.test(location.pathname)) {
    const params = new URLSearchParams(location.search);
    params.set("app", appId);
    return `${location.pathname}?${params.toString()}`;
  }
  return `/chat?${new URLSearchParams({ app: appId }).toString()}`;
}
