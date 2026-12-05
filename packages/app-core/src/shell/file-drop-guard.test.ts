import { describe, expect, it } from "vitest";
import { carriesFiles, guardFileDrops } from "./file-drop-guard";

/** A drag event as the browser fires it, carrying `types`; `zone` cancels it first, as a drop zone does. */
function drag(target: EventTarget, type: "dragover" | "drop", types: string[], zone = false) {
  const data = { types, dropEffect: "copy" };
  const event = new Event(type, { cancelable: true });
  Object.defineProperty(event, "dataTransfer", { value: data });
  if (zone) event.preventDefault();
  target.dispatchEvent(event);
  return { cancelled: event.defaultPrevented, dropEffect: data.dropEffect };
}

describe("file drop guard", () => {
  it("cancels a file drop outside any drop zone, so the page is never replaced by the file", () => {
    const win = new EventTarget();
    guardFileDrops(win as unknown as Window);
    expect(drag(win, "dragover", ["Files"])).toEqual({ cancelled: true, dropEffect: "none" });
    expect(drag(win, "drop", ["Files"]).cancelled).toBe(true);
  });

  it("leaves a drop zone's own drag as it chose, and still cancels the drop", () => {
    const win = new EventTarget();
    guardFileDrops(win as unknown as Window);
    expect(drag(win, "dragover", ["Files"], true)).toEqual({ cancelled: true, dropEffect: "copy" });
    expect(drag(win, "drop", ["Files"], true).cancelled).toBe(true);
  });

  it("leaves text and links dragged within the page alone", () => {
    const win = new EventTarget();
    guardFileDrops(win as unknown as Window);
    expect(drag(win, "dragover", ["text/plain", "text/uri-list"])).toEqual({ cancelled: false, dropEffect: "copy" });
    expect(drag(win, "drop", ["text/plain"]).cancelled).toBe(false);
  });

  it("stops guarding once removed", () => {
    const win = new EventTarget();
    const remove = guardFileDrops(win as unknown as Window);
    remove();
    expect(drag(win, "drop", ["Files"]).cancelled).toBe(false);
  });

  it("tells a file drag from others", () => {
    expect(carriesFiles({ types: ["Files", "application/x-moz-file"] })).toBe(true);
    expect(carriesFiles({ types: ["text/plain"] })).toBe(false);
    expect(carriesFiles(null)).toBe(false);
  });
});
