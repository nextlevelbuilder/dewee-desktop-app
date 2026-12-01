// @vitest-environment jsdom
import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { DEMO_USER, DEMO_WORKSPACE } from "../../features/start/sample-data";
import { createTestRuntime, renderScreen, stubMatchMedia } from "../../features/start/test-runtime";
import { useSession } from "../../shell/session";
import SettingsScreen from "./index";

beforeAll(stubMatchMedia);
afterEach(() => {
  cleanup();
  useSession.getState().setSession(null, null);
});

describe("settings", () => {
  it("switches theme through runtime preferences", () => {
    const { runtime } = createTestRuntime({ demo: false });
    renderScreen(runtime, <SettingsScreen version="1.2.3" />, "/settings");
    fireEvent.click(screen.getByLabelText("Lamplight"));
    expect(runtime.preferences.getState().theme).toBe("dark");
    fireEvent.click(screen.getByLabelText("Paper"));
    expect(runtime.preferences.getState().theme).toBe("light");
  });

  it("switches language and re-renders in Vietnamese", () => {
    const { runtime } = createTestRuntime({ demo: false });
    renderScreen(runtime, <SettingsScreen version="1.2.3" />, "/settings");
    fireEvent.change(screen.getByLabelText("Language"), { target: { value: "vi" } });
    expect(runtime.preferences.getState().locale).toBe("vi");
    expect(screen.getByText("Giao diện")).toBeTruthy();
  });

  it("shows the build version without claiming signing or an update", () => {
    const { runtime, opened } = createTestRuntime({ demo: false });
    renderScreen(runtime, <SettingsScreen version="1.2.3" />, "/settings");
    expect(screen.getByText("Dewee 1.2.3")).toBeTruthy();
    expect(screen.getByText("Updates: not configured in this build")).toBeTruthy();
    expect(screen.queryByText(/signed by/i)).toBeNull();
    expect(screen.queryByText(/restart to update/i)).toBeNull();
    fireEvent.click(screen.getByText("Release notes"));
    expect(opened).toEqual(["https://github.com/nextlevelbuilder/dewee-desktop-app/releases"]);
  });

  it("offers sign-in instead of sign-out when nobody is signed in", () => {
    const { runtime } = createTestRuntime({ demo: false });
    renderScreen(runtime, <SettingsScreen />, "/settings");
    expect(screen.queryByText("Sign out of this account")).toBeNull();
    expect(screen.getByText("You're not signed in")).toBeTruthy();
  });

  it("signs out only after confirmation and clears the session", async () => {
    useSession.getState().setSession(DEMO_USER, DEMO_WORKSPACE);
    const { runtime } = createTestRuntime({ demo: true });
    renderScreen(runtime, <SettingsScreen />, "/settings");
    fireEvent.click(screen.getByText("Sign out of this account"));
    expect(useSession.getState().user).not.toBeNull();
    fireEvent.click(screen.getByText("Cancel"));
    expect(useSession.getState().user).not.toBeNull();
    fireEvent.click(screen.getByText("Sign out of this account"));
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Sign out" }));
    expect(useSession.getState().user).toBeNull();
    await waitFor(() => expect(screen.getByTestId("navigated")).toBeTruthy());
  });
});
