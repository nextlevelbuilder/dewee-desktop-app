// @vitest-environment jsdom
import { createCapabilities, createFixtureTransport, createPreferences, memoryStorage } from "@dewee/core";
import { act, cleanup, render, screen } from "@testing-library/react";
import type { ComponentProps } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { RuntimeProvider } from "../../runtime";
import { keptDrafts, restoreDraft, writeDraft } from "../conversation/drafts";
import { RoomComposer } from "./composer";

vi.mock("../conversation/verified-key", async (original) => ({
  ...(await original<typeof import("../conversation/verified-key")>()),
  useVerifiedKey: (part: string) => `verified:${part}`,
}));

afterEach(cleanup);

const props = {
  feed: { room: { id: "late", kind: "room" }, members: [], agents: [] },
  directory: { self: "me", people: new Map() },
  name: "Launch",
  offline: false,
  restore: () => {},
  cancel: () => {},
  refresh: () => {},
} as unknown as ComponentProps<typeof RoomComposer>;

it("shows a draft read from the device after the empty composer opened, and keeps it", () => {
  render(
    <RuntimeProvider
      runtime={{
        platform: "web",
        transport: createFixtureTransport({}),
        demo: false,
        preferences: createPreferences(memoryStorage(), "en"),
        capabilities: createCapabilities({ rooms: "live" }),
        openExternal: () => {},
      }}
    >
      <RoomComposer {...props} />
    </RuntimeProvider>,
  );
  const box = () => screen.getByRole("textbox") as HTMLTextAreaElement;
  box().focus();
  const key = "verified:native/late/";
  act(() => {
    restoreDraft(key, JSON.stringify({ text: "saved", restricted: false, recipients: [] }), "");
  });
  expect(box().value).toBe("saved");
  expect(document.activeElement).toBe(box());
  expect(new Map(keptDrafts()).get(key)).toContain("saved");
  writeDraft(key, "", "");
});
