// @vitest-environment jsdom
import { readWorkspaceListing } from "@dewee/core";
import { act, cleanup, fireEvent, screen, within } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { SignInSession, WorkspaceListSource } from "../features/start/sign-in-adapter";
import {
  createFakeAdapter,
  createTestRuntime,
  renderScreen,
  stubMatchMedia,
  TEST_ACCOUNT,
} from "../features/start/test-runtime.test-utils";
import { CHECK_DELAYS_MS } from "../features/start/workspace-watcher";
import { NoWorkspaceNotice } from "./no-workspace-notice";
import { useSession } from "./session";
import { SystemBanners } from "./system-states";
import { WorkspaceMenu } from "./workspace-menu";

const ws = (id: string, name: string, status: string) => ({ id, name, status });
const CONSOLE = "https://console.example";
const FALLBACK = { title: "Generic title", body: "Generic body" };

/** The notice, menu and banners over a host whose server list a test changes. */
function mount(
  first: unknown[],
  opts: { consoleOrigin?: string; locale?: "en" | "vi"; current?: { id: string; name: string } | null; switcher?: boolean } = {},
) {
  const read = (list: unknown[]) => readWorkspaceListing({ workspaces: list });
  const state = { server: first, listing: read(first) as ReturnType<typeof read> | null, fail: false };
  const listeners = new Set<() => void>();
  const signedIn = (workspace: { id: string; name: string } | null, id = "acc-test"): SignInSession => ({
    status: "signed-in",
    account: { ...TEST_ACCOUNT, id, workspace, origin: "https://api.example", consoleOrigin: opts.consoleOrigin },
  });
  const publish = (listing: ReturnType<typeof read> | null) => {
    if (JSON.stringify(listing) === JSON.stringify(state.listing)) return;
    state.listing = listing;
    for (const l of listeners) l();
  };
  const workspaceList: WorkspaceListSource = {
    get: () => state.listing,
    subscribe: (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    recheck: vi.fn(async () => {
      if (state.fail) throw new Error("offline");
      const next = read(state.server);
      publish(next);
      const now = fake.adapter.getSession();
      if (now.status === "signed-in" && !now.account.workspace && next.open[0]) fake.setSession(signedIn(next.open[0]));
    }),
  };
  const fake = createFakeAdapter({ workspaceList }, signedIn(opts.current ?? null));
  const { runtime, opened } = createTestRuntime({ demo: false, locale: opts.locale });
  const refresh = vi.fn();
  runtime.capabilities = { ...runtime.capabilities, refresh };
  renderScreen(
    runtime,
    <>
      <WorkspaceMenu />
      <SystemBanners />
      <NoWorkspaceNotice fallback={FALLBACK} />
    </>,
    "/",
    { adapter: fake.adapter },
  );
  const switcher = vi.fn(async (id: string) => {
    const target = state.listing?.open.find((w) => w.id === id);
    if (!target) throw new Error("refused");
    fake.setSession(signedIn(target));
    return target;
  });
  if (opts.switcher) act(() => useSession.getState().setWorkspaces([...(state.listing?.open ?? [])], switcher));
  return { ...fake, state, opened, refresh, recheck: vi.mocked(workspaceList.recheck), publish, signedIn, switcher };
}

const pass = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
const press = async (name: string) => {
  fireEvent.click(screen.getByRole("button", { name }));
  await pass(0);
};

beforeAll(stubMatchMedia);
beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  useSession.getState().setSession(null, null);
});

describe("notice while no workspace is open", () => {
  it("names the unfinished workspace, promises nothing, and links to its console page", () => {
    const { opened } = mount([ws("ws/1", "Nhà Sách Mây", "not_ready")], { consoleOrigin: CONSOLE });
    const card = screen.getByRole("region", { name: "Setup isn't finished" });
    expect(card.textContent).toContain("Nhà Sách Mây");
    expect(card.textContent).not.toMatch(/soon|moment|almost|will be ready/i);
    const link = within(card).getByRole("link", { name: "Open in the Dewee console: Nhà Sách Mây" });
    expect(link.getAttribute("href")).toBe(`${CONSOLE}/workspaces/ws%2F1`);
    fireEvent.click(link);
    expect(opened).toEqual([`${CONSOLE}/workspaces/ws%2F1`]);
  });

  it("shows no link without a console the server named, or for one that is not an exact https origin", () => {
    for (const consoleOrigin of [undefined, "http://console.example", `${CONSOLE}/app`, "javascript:alert(1)"]) {
      for (const list of [[ws("ws_1", "Acme", "not_ready")], []]) {
        mount(list, { consoleOrigin });
        expect(screen.queryByRole("link")).toBeNull();
        cleanup();
      }
    }
  });

  it("gives a suspended workspace its own words, and does not check it by itself", async () => {
    const { recheck } = mount([ws("ws_1", "Acme", "suspended")], { consoleOrigin: CONSOLE });
    const card = screen.getByRole("region", { name: "This workspace is inactive" });
    expect(card.textContent).toContain("Acme");
    expect(card.textContent).not.toContain("setup");
    expect(card.textContent).not.toContain("by itself");
    await pass(CHECK_DELAYS_MS.reduce((a, b) => a + b, 0));
    expect(recheck).not.toHaveBeenCalled();
  });

  it("says of each workspace which it is when both kinds are listed", () => {
    mount([ws("a", "Acme", "not_ready"), ws("b", "", "suspended")]);
    const items = screen.getAllByRole("listitem").map((li) => li.textContent);
    expect(items).toEqual(["Acme · Setup isn't finished", "Unnamed workspace · Inactive"]);
  });

  it("offers a person in no workspace to create one", () => {
    const { opened } = mount([], { consoleOrigin: CONSOLE });
    expect(screen.getByRole("region", { name: "No workspace is open yet" }).textContent).toContain("You aren't in any workspace yet");
    fireEvent.click(screen.getByRole("link", { name: "Create a workspace" }));
    expect(opened).toEqual([`${CONSOLE}/workspaces/setup?create=1`]);
  });

  it("keeps the general notice for a status it does not know", () => {
    const { refresh } = mount([ws("a", "Acme", "setting_up")], { consoleOrigin: CONSOLE });
    expect(screen.getByText("Generic title")).toBeTruthy();
    expect(screen.queryByText(/Acme/)).toBeNull();
    expect(screen.queryByRole("link")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it("speaks only about the person's own check", async () => {
    const { state, recheck } = mount([ws("a", "Acme", "not_ready")]);
    const status = screen.getByRole("status");
    await pass(CHECK_DELAYS_MS[0] ?? 0);
    expect(recheck).toHaveBeenCalledTimes(1);
    expect(status.textContent).toBe("");
    await press("Check again");
    expect(status.textContent).toBe("Checked just now. There is still no workspace to open.");
    state.fail = true;
    await press("Check again");
    expect(status.textContent).toContain("Couldn't check just now");
    expect(screen.getByText(/checks again by itself/)).toBeTruthy();
    await pass(CHECK_DELAYS_MS.reduce((a, b) => a + b, 0));
    expect(screen.getByText(/has stopped checking by itself/)).toBeTruthy();
  });

  it("opens the workspace once it is ready, and says so", async () => {
    const { state, adapter } = mount([ws("a", "Acme", "not_ready")]);
    state.server = [ws("a", "Acme", "active")];
    await pass(CHECK_DELAYS_MS[0] ?? 0);
    expect(adapter.getSession()).toMatchObject({ account: { workspace: { id: "a" } } });
    expect(screen.queryByRole("region")).toBeNull();
    expect(screen.getByText("Acme is ready and now open.").getAttribute("aria-live")).toBe("polite");
  });

  it("forgets everything on sign-out and for another account", async () => {
    const { publish, setSession, signedIn, recheck } = mount([ws("a", "Acme", "not_ready")]);
    act(() => {
      publish(null);
      setSession(signedIn(null, "acc-other"));
    });
    expect(screen.queryByText(/Acme/)).toBeNull();
    act(() => setSession({ status: "signed-out" }));
    await pass(CHECK_DELAYS_MS.reduce((a, b) => a + b, 0));
    expect(recheck).not.toHaveBeenCalled();
    expect(screen.queryByText(/Acme/)).toBeNull();
  });

  it("reads in Vietnamese", async () => {
    mount([ws("a", "Nhà Sách Mây", "not_ready")], { consoleOrigin: CONSOLE, locale: "vi" });
    const card = screen.getByRole("region", { name: "Chưa thiết lập xong" });
    expect(card.textContent).toContain("Không gian làm việc này chưa mở được vì chưa thiết lập xong.");
    expect(within(card).getByRole("link").textContent).toBe("Mở trong Dewee console");
    await press("Kiểm tra lại");
    expect(screen.getByRole("status").textContent).toContain("Vẫn chưa có không gian làm việc nào mở được.");
  });
});

describe("unfinished workspaces next to one in use", () => {
  const CURRENT = { id: "a", name: "Acme" };
  const mixed = () => [ws("a", "Acme", "active"), ws("b", "Nhà Sách Mây", "not_ready"), ws("c", "Old", "suspended")];

  it("are named in the workspace menu but cannot be chosen", () => {
    const { switcher } = mount(mixed(), { current: CURRENT, switcher: true });
    fireEvent.click(screen.getByRole("button", { name: "Switch workspace: Acme" }));
    expect(screen.getAllByRole("menuitemradio").map((el) => el.textContent)).toEqual(["✓Acme"]);
    const note = screen.getByText("Nhà Sách Mây").closest(".menu-note");
    expect(note?.textContent).toContain("Setup isn't finished");
    expect(screen.getByText("Old").closest(".menu-note")?.textContent).toContain("Inactive");
    fireEvent.click(note as Element);
    expect(switcher).not.toHaveBeenCalled();
  });

  it("are offered once ready, and open only when the person says so", async () => {
    const { state, adapter, switcher } = mount(mixed(), { current: CURRENT, switcher: true });
    state.server = [ws("a", "Acme", "active"), ws("b", "Nhà Sách Mây", "active")];
    await pass(CHECK_DELAYS_MS[0] ?? 0);
    expect(adapter.getSession()).toMatchObject({ account: { workspace: { id: "a" } } });
    // The banner and the polite live region say it; nothing else moved.
    expect(screen.getAllByText("Nhà Sách Mây is ready to open.")).toHaveLength(2);
    await press("Open");
    expect(switcher).toHaveBeenCalledWith("b");
    expect(adapter.getSession()).toMatchObject({ account: { workspace: { id: "b" } } });
    expect(screen.queryByText("Nhà Sách Mây is ready to open.")).toBeNull();
  });

  it("are not offered again after Close, nor by a host that cannot switch", async () => {
    for (const switcher of [true, false]) {
      const { state } = mount(mixed(), { current: CURRENT, switcher });
      state.server = [ws("a", "Acme", "active"), ws("b", "Nhà Sách Mây", "active")];
      await pass(CHECK_DELAYS_MS[0] ?? 0);
      if (switcher) await press("Close");
      expect(screen.queryByText("Nhà Sách Mây is ready to open.")).toBeNull();
      cleanup();
      useSession.getState().setSession(null, null);
    }
  });
});
