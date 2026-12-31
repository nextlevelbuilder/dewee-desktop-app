// @vitest-environment jsdom
import { type ClientMethod, type ComputerPolicy, type FixtureHandler, type GateReason, NoAnswerError, RpcError } from "@dewee/core";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { registerScreenTestEnv, type SetupOptions, setup } from "../sharing/screen-test-utils";
import { ComputerPolicySection } from "./policy-section";

registerScreenTestEnv();

const AGENT = "0190a0d2-0000-7000-8000-000000000001";

function policy(extra: Partial<ComputerPolicy> = {}): ComputerPolicy {
  return {
    preset: "adaptive",
    overrides: {},
    capabilities: {
      screen: "allow",
      input: "allow",
      clipboard_read: "ask",
      clipboard_write: "allow",
      files_read: "allow",
      files_write: "ask",
    },
    rules: [],
    agents: [{ id: AGENT, name: "Bookkeeper" }],
    configured: false,
    unreadable: false,
    ...extra,
  };
}

interface Mount extends SetupOptions {
  saved?: ComputerPolicy;
  set?: FixtureHandler;
}

function mount({ saved = policy(), set, ...options }: Mount = {}) {
  const handlers: Partial<Record<ClientMethod, FixtureHandler>> = {
    "computer.policy.get": () => saved,
    "computer.policy.set": set ?? (() => ({ ...saved, changed: true })),
    "browser.device.list": () => ({ devices: [{ kind: "desktop", id: "install-1", name: "Máy của Duy" }] }),
  };
  return setup(ComputerPolicySection, {
    demo: false,
    platform: "web",
    devices: "live",
    capabilities: { "computer-policy": "live" },
    handlers,
    ...options,
  });
}

const gated = (gateReason: GateReason) => mount({ capabilities: { "computer-policy": "gated" }, gateReason });

/** The change bodies sent so far. */
const sent = (request: { mock: { calls: unknown[][] } }) =>
  request.mock.calls.filter((c) => c[0] === "computer.policy.set").map((c) => (c[1] as { change: unknown }).change);

const save = () => {
  fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
  fireEvent.click(screen.getByRole("button", { name: "Save and end current access" }));
};

const pick = (label: string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });

describe("who sees the workspace policy", () => {
  it("tells a member that only the owner or an admin can, and reads nothing", () => {
    const { request } = gated("forbidden");
    expect(screen.getByText("Only the workspace owner or an admin can see and change these rules.")).toBeTruthy();
    expect(screen.queryByRole("radio")).toBeNull();
    expect(request.mock.calls.filter((c) => String(c[0]).startsWith("computer.policy"))).toEqual([]);
  });

  it("asks an older sign-in to sign in again", () => {
    gated("scope-required");
    expect(screen.getByRole("link", { name: "Sign in again" })).toBeTruthy();
  });

  it("says nothing where the server has no such setting", () => {
    gated("unsupported");
    expect(screen.queryByText("Computer Use rules for this workspace")).toBeNull();
  });
});

describe("reading the policy", () => {
  it("shows what is saved, with what each capability does now", async () => {
    mount({
      saved: policy({
        preset: "strict",
        rules: [
          { id: "r1", effect: "deny", agent_id: AGENT, resource: "app:com.apple.MAIL" },
          { id: "r2", effect: "ask", device_id: "install-1", risk: "high" },
          { id: "r3", effect: "deny", device_id: "someone-else", action: "files.write", resource: "folder:abc" },
        ],
      }),
    });
    const strict = await screen.findByRole("radio", { name: "Before most actions" });
    expect((strict as HTMLInputElement).checked).toBe(true);
    expect(screen.getAllByText("Now: Ask each time").length).toBe(2);
    expect(screen.getByText("Never: agent “Bookkeeper”, anything in Mail")).toBeTruthy();
    expect(await screen.findByText("Ask each time: any agent, Writing files and reading the clipboard on Máy của Duy")).toBeTruthy();
    expect(
      screen.getByText("Never: any agent, files.write in one shared folder on a computer that isn’t in your device list"),
    ).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Save changes" })).toBeNull();
  });

  it("explains a lost read and reads again on request", async () => {
    let lost = true;
    mount({
      handlers: {
        "computer.policy.get": () => {
          if (lost) throw new NoAnswerError();
          return policy();
        },
        "browser.device.list": () => ({ devices: [] }),
      },
    });
    const notice = await screen.findByRole("alert", undefined, { timeout: 4000 });
    expect(notice.textContent).toBe("No answer from the server. Check your connection.");
    lost = false;
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByRole("radio", { name: "Before risky actions" })).toBeTruthy();
  });

  it("offers no retry for a read the server refused", async () => {
    mount({
      handlers: {
        "computer.policy.get": () => {
          throw new RpcError({ code: "INVALID_REQUEST", message: "", details: { relayCode: "invalid_request" } });
        },
        "browser.device.list": () => ({ devices: [] }),
      },
    });
    expect((await screen.findByRole("alert")).textContent).toBe("Couldn’t load the rules.");
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
  });

  it("does not show an answer it cannot read as an empty policy", async () => {
    mount({ handlers: { "computer.policy.get": () => ({ preset: "adaptive" }), "browser.device.list": () => ({ devices: [] }) } });
    expect((await screen.findByRole("alert")).textContent).toContain("can’t read the saved rules");
    expect(screen.queryByRole("radio")).toBeNull();
  });

  it("offers to replace a damaged policy", async () => {
    const { request } = mount({ saved: policy({ preset: "strict", unreadable: true, configured: true }) });
    expect((await screen.findByRole("alert")).textContent).toContain("damaged");
    save();
    await waitFor(() => expect(sent(request)).toEqual([{ preset: "adaptive" }]));
  });
});

describe("changing the policy", () => {
  it("sends only what changed, after saying that current access ends", async () => {
    const saved = policy({ rules: [{ id: "r1", effect: "deny", resource: "app:com.apple.Passwords" }] });
    const { request } = mount({ saved });
    fireEvent.click(await screen.findByRole("radio", { name: "Before most actions" }));
    pick("See the screen", "ask");
    fireEvent.click(screen.getByRole("button", { name: "Remove: Never: any agent, anything in Passwords" }));
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
    expect(within(screen.getByRole("dialog")).getByText(/current access to members’ computers ends now/)).toBeTruthy();
    expect(sent(request)).toEqual([]);
    fireEvent.click(screen.getByRole("button", { name: "Save and end current access" }));
    await waitFor(() => expect(sent(request)).toEqual([{ preset: "strict", capabilities: { screen: "ask" }, remove_rules: ["r1"] }]));
    expect(await screen.findByText("Saved. Agents ask again before they use a computer.")).toBeTruthy();
  });

  it("drops an edit that goes back to what is saved", async () => {
    mount();
    fireEvent.click(await screen.findByRole("radio", { name: "Before most actions" }));
    fireEvent.click(screen.getByRole("radio", { name: "Before risky actions" }));
    expect(screen.queryByRole("button", { name: "Save changes" })).toBeNull();
  });

  it("never offers to run file writes without asking", async () => {
    mount();
    const select = (await screen.findByLabelText("Change files in shared folders")) as HTMLSelectElement;
    expect([...select.options].map((o) => o.value)).toEqual(["default", "ask", "deny"]);
  });

  it("adds an exception picked by name", async () => {
    const { request } = mount();
    fireEvent.click(await screen.findByRole("button", { name: "Add an exception" }));
    const dialog = within(screen.getByRole("dialog"));
    fireEvent.click(dialog.getByRole("button", { name: "Add" }));
    expect(dialog.getByRole("alert").textContent).toContain("Choose an agent");
    pick("Agent", AGENT);
    await dialog.findByLabelText("Computer");
    pick("Computer", "install-1");
    pick("App", "other");
    pick("App identifier", "has space");
    fireEvent.click(dialog.getByRole("button", { name: "Add" }));
    expect(dialog.getByRole("alert").textContent).toContain("without spaces");
    pick("App identifier", " org.keepassxc.KeePassXC ");
    fireEvent.click(dialog.getByRole("button", { name: "Add" }));
    save();
    await waitFor(() =>
      expect(sent(request)).toEqual([
        {
          add_rules: [{ effect: "deny", agent_id: AGENT, device_id: "install-1", resource: "app:org.keepassxc.KeePassXC" }],
        },
      ]),
    );
  });

  it("offers no condition that could never match inside an app", async () => {
    mount();
    fireEvent.click(await screen.findByRole("button", { name: "Add an exception" }));
    const dialog = screen.getByRole("dialog");
    const offered = () => Array.from(dialog.querySelectorAll("option"), (o) => o.value).filter((v) => /^(risk|capability):/.test(v));
    expect(offered()).toContain("risk:high");
    pick("What", "risk:high");
    pick("App", "other");
    expect(offered()).toEqual(["capability:screen", "capability:input", "risk:low", "risk:medium"]);
  });

  it("checks what is saved before an unconfirmed save can be sent again", async () => {
    let saved = policy();
    const { request } = mount({
      handlers: {
        "computer.policy.get": () => saved,
        "computer.policy.set": () => {
          // Applied, and then the answer is lost.
          saved = policy({ rules: [{ id: "r1", effect: "deny", risk: "high" }] });
          throw new Error("connection lost");
        },
        "browser.device.list": () => ({ devices: [] }),
      },
    });
    fireEvent.click(await screen.findByRole("button", { name: "Add an exception" }));
    pick("What", "risk:high");
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Add" }));
    save();
    expect((await screen.findByRole("alert")).textContent).toContain("couldn’t confirm");
    expect((screen.getByRole("button", { name: "Save changes" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Check what’s saved" }));
    await waitFor(() => expect(screen.queryByRole("button", { name: "Save changes" })).toBeNull());
    expect(sent(request).length).toBe(1);
  });

  it("says who may save when the server refuses", async () => {
    mount({
      set: () => {
        throw new RpcError({ code: "UNAUTHORIZED", message: "", details: { relayCode: "forbidden" } });
      },
    });
    fireEvent.click(await screen.findByRole("radio", { name: "Before most actions" }));
    save();
    expect((await screen.findByRole("alert")).textContent).toBe("Only the workspace owner or an admin can change these rules.");
  });

  it("keeps the change to save again while an agent can act on the computer", async () => {
    const { request } = mount({
      set: () => {
        throw new RpcError({ code: "UNAUTHORIZED", message: "", details: { relayCode: "computer_grant_active" } });
      },
    });
    fireEvent.click(await screen.findByRole("radio", { name: "Before most actions" }));
    save();
    expect((await screen.findByRole("alert")).textContent).toContain("Stop Computer Use on that computer");
    expect((screen.getByRole("button", { name: "Save changes" }) as HTMLButtonElement).disabled).toBe(false);
    expect(sent(request).length).toBe(1);
  });

  it("speaks Vietnamese", async () => {
    mount({ locale: "vi" });
    expect(await screen.findByRole("radio", { name: "Trước thao tác rủi ro" })).toBeTruthy();
    expect(screen.getByText("Quy tắc Computer Use của không gian làm việc")).toBeTruthy();
  });
});
