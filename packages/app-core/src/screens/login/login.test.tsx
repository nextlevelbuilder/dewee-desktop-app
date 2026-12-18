// @vitest-environment jsdom
import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { DESKTOP_RELEASES_URL } from "../../features/start/build-info";
import { startDemo } from "../../features/start/demo-registry";
import type { OwnServer, SignInAdapter } from "../../features/start/sign-in-adapter";
import { DEWEE_CLOUD_ORIGIN } from "../../features/start/sign-in-flow";
import {
  createFakeAdapter,
  createTestRuntime,
  renderScreen,
  restoreDemoSession,
  stubMatchMedia,
  testServer,
} from "../../features/start/test-runtime.test-utils";
import { useSession } from "../../shell/session";
import LoginScreen from "./index";

beforeAll(stubMatchMedia);
afterEach(async () => {
  cleanup();
  vi.useRealTimers();
  useSession.getState().setSession(null, null);
  await restoreDemoSession();
});

const SELF_HOSTED = "Using a self-hosted server?";
const toggle = () => screen.getByRole("button", { name: SELF_HOSTED });
const openSelfHosted = () => fireEvent.click(toggle());
const primaryLabels = () => Array.from(document.querySelectorAll("main .btn-p"), (b) => b.textContent);
const follows = (a: Element, b: Element) => (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;
/** Every element of the sign-in column before the toggle, with its text, in document order. */
const aboveToggle = () =>
  Array.from(document.querySelectorAll("main *"))
    .filter((el) => follows(el, toggle()) && !el.contains(toggle()))
    .map((el) => [el, el.textContent] as const);
/** Controls in Tab order: nothing on this screen sets a positive tabindex, so it is document order. */
const tabOrder = () =>
  Array.from(document.querySelectorAll<HTMLElement>("main button:not([disabled]), main input:not([disabled]), main a[href]")).filter(
    (el) => el.tabIndex >= 0 && !el.closest("[hidden]"),
  );

describe("one sign-in action", () => {
  for (const platform of ["desktop", "web"] as const) {
    it(`offers Dewee Cloud as the only primary action, with the self-hosted server tucked away (${platform})`, () => {
      const { runtime } = createTestRuntime({ demo: false, platform });
      renderScreen(runtime, <LoginScreen />, "/login");
      expect(screen.getByRole("button", { name: "Continue with Dewee" })).toBeTruthy();
      expect(screen.queryByText("Continue with company SSO")).toBeNull();
      expect(screen.queryByRole("textbox")).toBeNull();
      expect(screen.queryByText("Check")).toBeNull();
      expect(screen.queryAllByRole("radio")).toEqual([]);
      expect(toggle().getAttribute("aria-expanded")).toBe("false");
      expect(toggle().getAttribute("type")).toBe("button");
      expect(document.getElementById(toggle().getAttribute("aria-controls") ?? "")?.hidden).toBe(true);
    });
  }

  it("opens the self-hosted address on request, focuses it, and closes back to Dewee Cloud", () => {
    const { runtime } = createTestRuntime({ demo: false });
    renderScreen(runtime, <LoginScreen />, "/login");
    toggle().focus();
    openSelfHosted();
    expect(toggle().getAttribute("aria-expanded")).toBe("true");
    const region = document.getElementById(toggle().getAttribute("aria-controls") ?? "") as HTMLElement;
    expect(region.hidden).toBe(false);
    const field = screen.getByRole("textbox", { name: "Server address" });
    expect(region.contains(field)).toBe(true);
    expect(document.activeElement).toBe(field);
    expect(screen.getByRole("button", { name: /Check/ })).toBeTruthy();
    expect(screen.getByRole("button", { name: /Continue with company SSO/ })).toBeTruthy();
    // Dewee Cloud stays in place, but the self-hosted server is now the only primary action.
    expect(primaryLabels()).toEqual(["Continue with company SSO"]);
    expect(screen.getByRole("button", { name: "Continue with Dewee" }).className).toBe("btn");
    fireEvent.change(field, { target: { value: "dewee.acme.example" } });

    toggle().focus();
    openSelfHosted();
    expect(toggle().getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(toggle());
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(screen.getByRole("button", { name: /Continue with Dewee/ })).toBeTruthy();

    // The typed address is kept for when the person opens it again.
    openSelfHosted();
    expect((screen.getByRole("textbox", { name: "Server address" }) as HTMLInputElement).value).toBe("dewee.acme.example");
  });

  it("checks the typed self-hosted server, and closing returns to a fresh Dewee Cloud sign-in", async () => {
    const discover = vi.fn<SignInAdapter["discover"]>(async (origin, kind) => testServer(origin, kind));
    const begin = vi.fn<SignInAdapter["begin"]>(() => new Promise(() => {}));
    const { adapter } = createFakeAdapter({ discover, begin });
    const { runtime } = createTestRuntime({ demo: false });
    renderScreen(runtime, <LoginScreen />, "/login", { adapter });
    openSelfHosted();
    const field = screen.getByRole("textbox", { name: "Server address" });
    fireEvent.change(field, { target: { value: "dewee.acme.example" } });
    fireEvent.submit(field.closest("form") as HTMLFormElement);
    expect(await screen.findByText("found")).toBeTruthy();
    expect(discover).toHaveBeenCalledTimes(1);
    expect(discover.mock.calls[0]?.slice(0, 2)).toEqual(["https://dewee.acme.example", "self-hosted"]);

    openSelfHosted();
    expect(screen.queryByText("found")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Continue with Dewee" }));
    await waitFor(() => expect(begin).toHaveBeenCalledTimes(1));
    expect(discover.mock.calls[1]?.slice(0, 2)).toEqual([DEWEE_CLOUD_ORIGIN, "cloud"]);
    expect(begin.mock.calls[0]?.[0]).toMatchObject({ origin: DEWEE_CLOUD_ORIGIN, kind: "cloud" });
  });

  it("puts Continue with Dewee first and keeps everything above the toggle unchanged when it opens", () => {
    const { runtime } = createTestRuntime({ demo: false });
    renderScreen(runtime, <LoginScreen />, "/login");
    const before = toggle();
    const cloud = screen.getByRole("button", { name: "Continue with Dewee" });
    expect(follows(cloud, before)).toBe(true);
    const order = tabOrder();
    expect(order.indexOf(cloud)).toBeGreaterThanOrEqual(0);
    expect(order.indexOf(cloud)).toBeLessThan(order.indexOf(before));
    const above = aboveToggle();
    expect(above.map(([el]) => el)).toContain(cloud);

    openSelfHosted();
    expect(toggle()).toBe(before);
    // The same elements, in the same order, with the same text: nothing above the toggle moves it.
    expect(aboveToggle()).toEqual(above);
    const field = screen.getByRole("textbox", { name: "Server address" });
    const sso = screen.getByRole("button", { name: "Continue with company SSO" });
    expect(follows(before, field)).toBe(true);
    expect(follows(field, sso)).toBe(true);
    const openOrder = tabOrder();
    expect(openOrder.slice(0, openOrder.indexOf(before) + 1)).toEqual(order.slice(0, order.indexOf(before) + 1));
    expect(openOrder.indexOf(before)).toBeLessThan(openOrder.indexOf(field));
    expect(openOrder.indexOf(field)).toBeLessThan(openOrder.indexOf(sso));

    openSelfHosted();
    expect(toggle()).toBe(before);
    expect(aboveToggle()).toEqual(above);
  });

  it("signs in to Dewee Cloud from its button while the self-hosted server is open", async () => {
    const discover = vi.fn<SignInAdapter["discover"]>(async (origin, kind) => testServer(origin, kind));
    const begin = vi.fn<SignInAdapter["begin"]>(() => new Promise(() => {}));
    const { adapter } = createFakeAdapter({ discover, begin });
    const { runtime } = createTestRuntime({ demo: false });
    renderScreen(runtime, <LoginScreen />, "/login", { adapter });
    openSelfHosted();
    fireEvent.change(screen.getByRole("textbox", { name: "Server address" }), { target: { value: "dewee.acme.example" } });
    fireEvent.click(screen.getByRole("button", { name: "Continue with Dewee" }));
    await waitFor(() => expect(begin).toHaveBeenCalledTimes(1));
    expect(discover.mock.calls.map((c) => c.slice(0, 2))).toEqual([[DEWEE_CLOUD_ORIGIN, "cloud"]]);
    expect(toggle().getAttribute("aria-expanded")).toBe("false");
  });

  it("goes back to Dewee Cloud in one step and puts focus on Continue with Dewee", () => {
    const { runtime } = createTestRuntime({ demo: false });
    renderScreen(runtime, <LoginScreen />, "/login");
    expect(screen.queryByRole("button", { name: "Use Dewee Cloud instead" })).toBeNull();
    openSelfHosted();
    fireEvent.change(screen.getByRole("textbox", { name: "Server address" }), { target: { value: "dewee.acme.example" } });
    fireEvent.click(screen.getByRole("button", { name: "Use Dewee Cloud instead" }));
    expect(toggle().getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(screen.queryByRole("button", { name: "Use Dewee Cloud instead" })).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Continue with Dewee" }));
    // The typed address is kept for when the person opens it again.
    openSelfHosted();
    expect((screen.getByRole("textbox", { name: "Server address" }) as HTMLInputElement).value).toBe("dewee.acme.example");
  });

  it("shows an incompatible Dewee Cloud after Continue without opening the self-hosted server", async () => {
    const discover = vi.fn<SignInAdapter["discover"]>(async (origin, kind) =>
      testServer(origin, kind, { version: "3.1", requiredVersion: "4.0", compatible: false }),
    );
    const begin = vi.fn<SignInAdapter["begin"]>(() => new Promise(() => {}));
    const { adapter } = createFakeAdapter({ discover, begin });
    const { runtime } = createTestRuntime({ demo: false });
    renderScreen(runtime, <LoginScreen />, "/login", { adapter });
    fireEvent.click(screen.getByRole("button", { name: "Continue with Dewee" }));
    expect(await screen.findByText("Dewee 3.1 · this app needs Dewee 4.0 or newer")).toBeTruthy();
    expect(discover.mock.calls[0]?.slice(0, 2)).toEqual([DEWEE_CLOUD_ORIGIN, "cloud"]);
    expect(begin).not.toHaveBeenCalled();
    expect(toggle().getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByRole("textbox")).toBeNull();
  });

  it("keeps what a Dewee Cloud attempt found below the toggle, so opening it moves nothing above", async () => {
    const discover = vi.fn<SignInAdapter["discover"]>(async (origin, kind) =>
      testServer(origin, kind, { version: "3.1", requiredVersion: "4.0", compatible: false }),
    );
    const { adapter } = createFakeAdapter({ discover });
    const { runtime } = createTestRuntime({ demo: false });
    renderScreen(runtime, <LoginScreen />, "/login", { adapter });
    const before = toggle();
    const above = aboveToggle();
    fireEvent.click(screen.getByRole("button", { name: "Continue with Dewee" }));
    const found = await screen.findByText("Dewee 3.1 · this app needs Dewee 4.0 or newer");
    expect(toggle()).toBe(before);
    expect(follows(before, found)).toBe(true);
    // The attempt adds nothing above the toggle, and opening it then removes nothing above it.
    expect(aboveToggle()).toEqual(above);
    openSelfHosted();
    expect(toggle()).toBe(before);
    expect(toggle().getAttribute("aria-expanded")).toBe("true");
    expect(screen.queryByText("Dewee 3.1 · this app needs Dewee 4.0 or newer")).toBeNull();
    expect(aboveToggle()).toEqual(above);
  });

  it("lands open on a known self-hosted server without stealing focus", async () => {
    const { runtime } = createTestRuntime({ demo: true });
    renderScreen(runtime, <LoginScreen />, "/login");
    const field = await screen.findByDisplayValue("dewee.nhasachmay.example");
    expect(toggle().getAttribute("aria-expanded")).toBe("true");
    expect(document.activeElement).not.toBe(field);
  });

  it("asks about a self-hosted server in Vietnamese", () => {
    const { runtime } = createTestRuntime({ demo: false, locale: "vi" });
    renderScreen(runtime, <LoginScreen />, "/login");
    expect(screen.getByRole("button", { name: "Bạn dùng máy chủ tự vận hành?" }).getAttribute("aria-expanded")).toBe("false");
    expect(screen.getByRole("button", { name: "Tiếp tục với Dewee" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Bạn dùng máy chủ tự vận hành?" }));
    expect(screen.getByRole("button", { name: "Chuyển sang Dewee Cloud" })).toBeTruthy();
  });
});

describe("a host that signs in only to its own server", () => {
  const OWN_ONLY_EN =
    "Using a self-hosted Dewee server? This web app signs in only to its own server. Open your server's own web address, or use Dewee Desktop.";
  /** The note is one paragraph whose last words link to the desktop download page. */
  const ownOnlyNote = (text: string) => screen.queryByText((_, el) => el?.tagName === "P" && el.textContent === text);

  it("offers no other server and says where a self-hosted server is signed in to", async () => {
    const discover = vi.fn<SignInAdapter["discover"]>(async (origin, kind) => testServer(origin, kind));
    const begin = vi.fn<SignInAdapter["begin"]>(() => new Promise(() => {}));
    const { adapter } = createFakeAdapter({ servers: "own", discover, begin });
    const { runtime } = createTestRuntime({ demo: false, platform: "web" });
    renderScreen(runtime, <LoginScreen />, "/login", { adapter });
    expect(screen.queryByRole("button", { name: SELF_HOSTED })).toBeNull();
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(screen.queryByText("Continue with company SSO")).toBeNull();
    expect(ownOnlyNote(OWN_ONLY_EN)).toBeTruthy();
    expect(screen.getByText("Sign in with your Dewee account.")).toBeTruthy();
    expect(screen.queryByText("Sign in to Dewee Cloud or to your company's own Dewee server.")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Continue with Dewee" }));
    await waitFor(() => expect(begin).toHaveBeenCalledTimes(1));
    expect(discover.mock.calls.map((c) => c[1])).toEqual(["cloud"]);
  });

  it("says so in Vietnamese", () => {
    const { adapter } = createFakeAdapter({ servers: "own" });
    const { runtime } = createTestRuntime({ demo: false, platform: "web", locale: "vi" });
    renderScreen(runtime, <LoginScreen />, "/login", { adapter });
    expect(screen.queryByRole("button", { name: "Bạn dùng máy chủ tự vận hành?" })).toBeNull();
    expect(
      ownOnlyNote(
        "Bạn dùng máy chủ Dewee tự vận hành? Ứng dụng web này chỉ đăng nhập vào máy chủ của chính nó. Hãy mở địa chỉ web của máy chủ đó, hoặc dùng Dewee Desktop.",
      ),
    ).toBeTruthy();
    expect(screen.getByRole("link", { name: "dùng Dewee Desktop" }).getAttribute("href")).toBe(DESKTOP_RELEASES_URL);
    expect(screen.getByText("Đăng nhập bằng tài khoản Dewee của bạn.")).toBeTruthy();
  });

  it("links Dewee Desktop to its download page and opens it outside the app", () => {
    const { adapter } = createFakeAdapter({ servers: "own" });
    const { runtime, opened } = createTestRuntime({ demo: false, platform: "web" });
    renderScreen(runtime, <LoginScreen />, "/login", { adapter });
    const link = screen.getByRole("link", { name: "use Dewee Desktop" });
    expect(link.getAttribute("href")).toBe(DESKTOP_RELEASES_URL);
    fireEvent.click(link);
    expect(opened).toEqual([DESKTOP_RELEASES_URL]);
  });

  it("keeps Continue with Dewee as the first and only sign-in action, above the note", () => {
    const { adapter } = createFakeAdapter({ servers: "own" });
    const { runtime } = createTestRuntime({ demo: false, platform: "web" });
    renderScreen(runtime, <LoginScreen />, "/login", { adapter });
    expect(primaryLabels()).toEqual(["Continue with Dewee"]);
    expect(follows(screen.getByRole("button", { name: "Continue with Dewee" }), ownOnlyNote(OWN_ONLY_EN) as HTMLElement)).toBe(true);
  });

  // The capability comes from the sign-in adapter, never from the platform: each pair crosses them.
  for (const platform of ["web", "desktop"] as const) {
    it(`offers no other server when the adapter signs in only to its own (${platform})`, () => {
      const { adapter } = createFakeAdapter({ servers: "own" });
      const { runtime } = createTestRuntime({ demo: false, platform });
      renderScreen(runtime, <LoginScreen />, "/login", { adapter });
      expect(screen.queryByRole("button", { name: SELF_HOSTED })).toBeNull();
      expect(ownOnlyNote(OWN_ONLY_EN)).toBeTruthy();
    });

    for (const servers of [undefined, "any"] as const) {
      it(`still offers a self-hosted server when the adapter can sign in to any (${servers ?? "unset"}, ${platform})`, () => {
        const { adapter } = createFakeAdapter(servers ? { servers } : {});
        const { runtime } = createTestRuntime({ demo: false, platform });
        renderScreen(runtime, <LoginScreen />, "/login", { adapter });
        expect(toggle().getAttribute("aria-expanded")).toBe("false");
        expect(ownOnlyNote(OWN_ONLY_EN)).toBeNull();
        expect(screen.queryByRole("link", { name: "use Dewee Desktop" })).toBeNull();
        expect(screen.getByText("Sign in to Dewee Cloud or to your company's own Dewee server.")).toBeTruthy();
        openSelfHosted();
        expect(screen.getByRole("textbox", { name: "Server address" })).toBeTruthy();
      });
    }
  }
});

describe("a host that names its own server", () => {
  const SELF: OwnServer = { origin: "https://dewee.acme.example", host: "dewee.acme.example", kind: "self-hosted" };
  const CLOUD: OwnServer = { origin: "https://app.dewee.sh", host: "app.dewee.sh", kind: "cloud" };
  const OWN_ONLY_EN =
    "Using a self-hosted Dewee server? This web app signs in only to its own server. Open your server's own web address, or use Dewee Desktop.";
  const ownOnlyNote = (text: string) => screen.queryByText((_, el) => el?.tagName === "P" && el.textContent === text);

  it("names a self-hosted server and sends the person nowhere else", async () => {
    const begin = vi.fn<SignInAdapter["begin"]>((_server, { onWaiting }) => {
      onWaiting(Date.now() + 60_000);
      return new Promise(() => {});
    });
    const { adapter } = createFakeAdapter({ servers: "own", ownServer: SELF, begin });
    const { runtime } = createTestRuntime({ demo: false, platform: "web" });
    renderScreen(runtime, <LoginScreen />, "/login", { adapter });
    expect(primaryLabels()).toEqual(["Sign in to dewee.acme.example"]);
    expect(screen.getByText("dewee.acme.example · self-hosted Dewee server")).toBeTruthy();
    expect(screen.getByText("Continues on the dewee.acme.example sign-in page. Dewee never sees your password.")).toBeTruthy();
    expect(screen.queryByText(/managed by dewee/)).toBeNull();
    expect(screen.queryByText(/Dewee Cloud/)).toBeNull();
    expect(screen.queryByRole("button", { name: "Continue with Dewee" })).toBeNull();
    expect(ownOnlyNote(OWN_ONLY_EN)).toBeNull();
    expect(screen.queryByRole("link", { name: "use Dewee Desktop" })).toBeNull();
    expect(screen.queryByRole("button", { name: SELF_HOSTED })).toBeNull();
    expect(screen.getByText("Sign in with your Dewee account.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Sign in to dewee.acme.example" }));
    await waitFor(() => expect(begin).toHaveBeenCalledTimes(1));
    expect(await screen.findByText("Approve on the sign-in page for dewee.acme.example. This tab continues on its own.")).toBeTruthy();
  });

  it("says so in Vietnamese", () => {
    const { adapter } = createFakeAdapter({ servers: "own", ownServer: SELF });
    const { runtime } = createTestRuntime({ demo: false, platform: "web", locale: "vi" });
    renderScreen(runtime, <LoginScreen />, "/login", { adapter });
    expect(primaryLabels()).toEqual(["Đăng nhập vào dewee.acme.example"]);
    expect(screen.getByText("dewee.acme.example · máy chủ Dewee tự vận hành")).toBeTruthy();
    expect(screen.getByText("Chuyển sang trang đăng nhập của dewee.acme.example. Dewee không bao giờ thấy mật khẩu của bạn.")).toBeTruthy();
    expect(screen.queryByText(/do dewee quản lý/)).toBeNull();
    expect(screen.queryByText(/Dewee Cloud/)).toBeNull();
    expect(screen.queryByRole("link", { name: "dùng Dewee Desktop" })).toBeNull();
  });

  it("keeps the Dewee Cloud copy, with the host the server reports, when that server is Dewee Cloud", () => {
    const { adapter } = createFakeAdapter({ servers: "own", ownServer: CLOUD });
    const { runtime } = createTestRuntime({ demo: false, platform: "web" });
    renderScreen(runtime, <LoginScreen />, "/login", { adapter });
    expect(primaryLabels()).toEqual(["Continue with Dewee"]);
    expect(screen.getByText("app.dewee.sh · managed by dewee")).toBeTruthy();
    expect(screen.getByText("Continues on the app.dewee.sh sign-in page. Dewee never sees your password.")).toBeTruthy();
    expect(ownOnlyNote(OWN_ONLY_EN)).toBeTruthy();
  });

  it("keeps the Dewee Cloud copy in Vietnamese", () => {
    const { adapter } = createFakeAdapter({ servers: "own", ownServer: CLOUD });
    const { runtime } = createTestRuntime({ demo: false, platform: "web", locale: "vi" });
    renderScreen(runtime, <LoginScreen />, "/login", { adapter });
    expect(primaryLabels()).toEqual(["Tiếp tục với Dewee"]);
    expect(screen.getByText("app.dewee.sh · do dewee quản lý")).toBeTruthy();
    expect(screen.getByRole("link", { name: "dùng Dewee Desktop" })).toBeTruthy();
  });

  // The copy follows the adapter's capability, never the platform.
  for (const platform of ["web", "desktop"] as const) {
    it(`names the self-hosted own server on ${platform} too`, () => {
      const { adapter } = createFakeAdapter({ servers: "own", ownServer: SELF });
      const { runtime } = createTestRuntime({ demo: false, platform });
      renderScreen(runtime, <LoginScreen />, "/login", { adapter });
      expect(screen.getByText("dewee.acme.example · self-hosted Dewee server")).toBeTruthy();
      expect(ownOnlyNote(OWN_ONLY_EN)).toBeNull();
    });

    it(`ignores an own server from an adapter that can sign in to any server (${platform})`, () => {
      const { adapter } = createFakeAdapter({ servers: "any", ownServer: SELF });
      const { runtime } = createTestRuntime({ demo: false, platform });
      renderScreen(runtime, <LoginScreen />, "/login", { adapter });
      expect(primaryLabels()).toEqual(["Continue with Dewee"]);
      expect(screen.queryByText(/dewee\.acme\.example/)).toBeNull();
      expect(toggle()).toBeTruthy();
    });
  }
});

describe("Dewee Cloud in this build", () => {
  it("names the Dewee Cloud the build signs in to", async () => {
    vi.stubEnv("VITE_DEWEE_CLOUD_ISSUER", "https://staging.example");
    vi.resetModules();
    try {
      const utils = await import("../../features/start/test-runtime.test-utils");
      const { default: Login } = await import("./index");
      const { runtime } = utils.createTestRuntime({ demo: false });
      utils.renderScreen(runtime, <Login />, "/login");
      expect(screen.getAllByText("staging.example · managed by dewee").length).toBeGreaterThan(0);
    } finally {
      vi.unstubAllEnvs();
      vi.resetModules();
    }
  });
});

describe("login without a sign-in implementation", () => {
  it("explains that sign-in is unavailable and never fakes a session", () => {
    const { runtime, opened } = createTestRuntime({ demo: false });
    const { router } = renderScreen(runtime, <LoginScreen />, "/login");
    expect(screen.getByText("Sign-in isn't available in this version of the app yet")).toBeTruthy();
    fireEvent.click(screen.getByText("Continue with Dewee"));
    expect(useSession.getState().user).toBeNull();
    expect(router.state.location.pathname).toBe("/login");
    expect(opened).toEqual([]);
    expect(screen.getByText("No accounts yet. Accounts you sign in to appear here.")).toBeTruthy();
  });

  it("points the Dewee Cloud action at the unavailable explanation", () => {
    const { runtime } = createTestRuntime({ demo: false });
    renderScreen(runtime, <LoginScreen />, "/login");
    const control = screen.getByRole("button", { name: "Continue with Dewee" });
    expect(document.getElementById(control.getAttribute("aria-describedby") ?? "")?.textContent).toContain(
      "This version of Dewee Desktop and Dewee Chat can't sign in yet.",
    );
  });

  it("advertises no browser handoff, managed preset or version floor that this build lacks", () => {
    const { runtime } = createTestRuntime({ demo: false });
    renderScreen(runtime, <LoginScreen />, "/login");
    openSelfHosted();
    fireEvent.change(screen.getByLabelText("Server address"), { target: { value: "dewee.acme.example" } });
    for (const claim of [
      /Opens your browser at/,
      /Continues on the .* sign-in page/,
      /config file or MDM/,
      /Admins can preset/,
      /4\.0 or newer/,
    ]) {
      expect(screen.queryByText(claim)).toBeNull();
    }
    expect(screen.queryByText(/Signing out removes that account/)).toBeNull();
    expect(screen.queryByText(/features your server doesn't have/)).toBeNull();
    // Both sign-in controls announce why they cannot sign in, before they are pressed.
    for (const label of ["Continue with company SSO", "Check"]) {
      const control = screen.getByText(label).closest("button") as HTMLButtonElement;
      expect(document.getElementById(control.getAttribute("aria-describedby") ?? "")?.textContent).toContain(
        "This version of Dewee Desktop and Dewee Chat can't sign in yet.",
      );
    }
  });

  it("names the address field without the Check button", () => {
    const { runtime } = createTestRuntime({ demo: false });
    renderScreen(runtime, <LoginScreen />, "/login");
    openSelfHosted();
    expect(screen.getByRole("textbox", { name: "Server address" })).toBeTruthy();
  });

  it("offers one next action that opens only the validated server origin", () => {
    const { runtime, opened } = createTestRuntime({ demo: false });
    renderScreen(runtime, <LoginScreen />, "/login");
    openSelfHosted();
    fireEvent.change(screen.getByLabelText(/Server address/), { target: { value: "dewee.acme.example/sso?next=x" } });
    fireEvent.click(screen.getByText("Open dewee.acme.example in your browser"));
    expect(opened).toEqual(["https://dewee.acme.example"]);
  });
});

describe("login in the demo runtime", () => {
  it("rejects a non-https address before contacting anything", async () => {
    const { runtime } = createTestRuntime({ demo: true });
    renderScreen(runtime, <LoginScreen />, "/login");
    fireEvent.change(screen.getByLabelText(/Server address/), { target: { value: "http://dewee.acme.example" } });
    fireEvent.click(screen.getByText("Check"));
    expect((await screen.findByRole("alert")).textContent).toContain("https://");
  });

  it("shows certificate trust as off, with only that reason", async () => {
    const { runtime } = createTestRuntime({ demo: true });
    renderScreen(runtime, <LoginScreen />, "/login");
    await screen.findByDisplayValue("dewee.nhasachmay.example");
    fireEvent.click(screen.getByText("Check"));
    const trust = (await screen.findByRole("checkbox", { name: /Trust this certificate/ }, { timeout: 2000 })) as HTMLInputElement;
    expect(trust.disabled).toBe(false);
    expect(trust.getAttribute("aria-disabled")).toBe("true");
    expect(document.getElementById(trust.getAttribute("aria-describedby") ?? "")?.textContent).toBe("Off in this build.");
  });

  it("waits for the browser with an expiry and can be cancelled without saving", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const { runtime, opened } = createTestRuntime({ demo: true });
    renderScreen(runtime, <LoginScreen />, "/login");
    await screen.findByDisplayValue("dewee.nhasachmay.example");
    fireEvent.click(screen.getByText("Continue with company SSO"));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1500);
    });
    expect(screen.getByText("Waiting for browser")).toBeTruthy();
    expect(screen.getByText(/Link expires in [45]:\d\d\. Nothing is saved/)).toBeTruthy();
    fireEvent.click(screen.getByText("Cancel"));
    expect(screen.getByText("Sign-in cancelled. Nothing was saved.")).toBeTruthy();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });
    // The sample session the demo started with is untouched: nothing was signed in.
    expect((await startDemo()).signIn.getSession()).toMatchObject({ status: "signed-in", account: { id: "acc-cloud" } });
    expect(opened).toEqual([]);
  });

  it("completes the simulated handoff and lands on Home", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const { runtime } = createTestRuntime({ demo: true });
    const { router } = renderScreen(runtime, <LoginScreen />, "/login");
    await screen.findByDisplayValue("dewee.nhasachmay.example");
    fireEvent.click(screen.getByText("Continue with company SSO"));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(8000);
    });
    expect(useSession.getState().user?.name).toBe("Duy");
    expect(router.state.location.pathname).toBe("/");
  });
});
