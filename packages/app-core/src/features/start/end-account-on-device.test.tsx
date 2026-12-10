// @vitest-environment jsdom
import { cleanup, fireEvent, screen } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { useSession } from "../../shell/session";
import { Composer } from "../conversation/composer";
import { announceSignOut } from "../conversation/verified-key";
import { endAccountOnDevice } from "./end-account-on-device";
import { SessionScoped } from "./session-observer";
import { createFakeAdapter, createTestRuntime, renderScreen, stubMatchMedia, TEST_ACCOUNT } from "./test-runtime.test-utils";

/** A composer for TEST_ACCOUNT inside the shell's real session scope, as every route renders it. */
function renderComposer() {
  const fake = createFakeAdapter({}, { status: "signed-in", account: TEST_ACCOUNT });
  useSession.getState().setSession(TEST_ACCOUNT.user, TEST_ACCOUNT.workspace);
  const { runtime } = createTestRuntime({ demo: false });
  renderScreen(
    runtime,
    <SessionScoped>
      <Composer draftKey="room:s-1" placeholder="Message" onSend={() => {}} />
    </SessionScoped>,
    "/chat/s-1",
    { adapter: fake.adapter },
  );
  return screen.getByRole("textbox", { name: "Message" }) as HTMLTextAreaElement;
}

beforeAll(stubMatchMedia);
afterEach(() => {
  cleanup();
  announceSignOut(TEST_ACCOUNT);
  useSession.getState().setSession(null, null);
});

describe("ending an account's session on this device", () => {
  it("discards the account's unsent drafts and the identity the shell shows", () => {
    fireEvent.change(renderComposer(), { target: { value: "unsent for the previous account" } });
    // The host stops rendering the app, then ends the account.
    cleanup();
    endAccountOnDevice(TEST_ACCOUNT);
    expect(useSession.getState()).toMatchObject({ user: null, workspace: null, workspaces: [] });

    // Even the same account signing in again on this device gets nothing back.
    expect(renderComposer().value).toBe("");
  });

  it("keeps the drafts when the session only ended, for comparison", () => {
    fireEvent.change(renderComposer(), { target: { value: "kept while signed in" } });
    cleanup();
    expect(renderComposer().value).toBe("kept while signed in");
  });
});
