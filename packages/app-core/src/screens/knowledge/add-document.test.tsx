// @vitest-environment jsdom
import {
  type CapabilityMap,
  createCapabilities,
  createFixtureTransport,
  createPreferences,
  type FixtureHandler,
  memoryStorage,
  RpcError,
} from "@dewee/core";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { createMemoryRouter, RouterProvider } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Gate } from "../../app";
import { ROUTES } from "../../routes";
import { RuntimeProvider } from "../../runtime";
import { useSession } from "../../shell/session";

const route = ROUTES.find((r) => r.id === "knowledge")!;

/** A capability map a test can change, as a server read would. */
function changing(initial: CapabilityMap) {
  let map = initial;
  const listeners = new Set<() => void>();
  const set = (next: CapabilityMap) => {
    map = next;
    for (const l of listeners) l();
  };
  return {
    set,
    get: (id: keyof CapabilityMap) => map[id] ?? "gated",
    reason: () => "scope-required" as const,
    subscribe: (l: () => void) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    // A read that cannot reach the server turns every feature off.
    refresh: vi.fn(() => set({})),
  };
}

function open(features: CapabilityMap, handlers: Record<string, FixtureHandler>, capabilities?: ReturnType<typeof changing>) {
  useSession.getState().setSession({ id: "me", name: "Minh" }, { id: "ws", name: "Studio" });
  const router = createMemoryRouter([{ path: "/knowledge/:documentId?", element: <Gate route={route} /> }], {
    initialEntries: ["/knowledge"],
  });
  render(
    <RuntimeProvider
      runtime={{
        platform: "web",
        transport: createFixtureTransport({ "agents.list": () => [{ id: "support", name: "Support" }], ...handlers }),
        demo: false,
        preferences: createPreferences(memoryStorage(), "en"),
        capabilities: capabilities ?? createCapabilities(features),
        openExternal: () => {},
      }}
    >
      <RouterProvider router={router} />
    </RuntimeProvider>,
  );
}
afterEach(() => {
  cleanup();
  // A scope change drops drafts, so no test reads another's.
  useSession.getState().setSession({ id: "next", name: "Next" }, { id: "ws", name: "Studio" });
});

async function fill() {
  fireEvent.click((await screen.findAllByRole("button", { name: "Add document" }))[0]!);
  await screen.findByRole("option", { name: "Support" });
  fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Refunds" } });
  fireEvent.change(screen.getByLabelText("Text (Markdown)"), { target: { value: "# Refunds" } });
}
const submit = () => fireEvent.click(screen.getAllByRole("button", { name: "Add document" }).at(-1)!);

describe("adding a knowledge document", () => {
  it("lets a member who cannot browse add one, and retries an unknown outcome under the same key", async () => {
    const create = vi.fn((_params: unknown): unknown => {
      if (create.mock.calls.length === 1) throw new RpcError({ code: "UNAVAILABLE", message: "m" });
      return { document: { id: "d1", title: "Refunds" } };
    });
    open({ "knowledge-write": "live" }, { "knowledge.documents.create": create });
    await fill();
    submit();
    expect(await screen.findByText(/won't be added twice/)).toBeTruthy();
    submit();
    expect(await screen.findByText("Added Refunds.")).toBeTruthy();
    const [first, second] = create.mock.calls.map((c) => c[0] as { idempotencyKey: string });
    expect(first).toEqual(second);
    expect(first).toMatchObject({ agentId: "support", title: "Refunds", content: "# Refunds", scope: "personal" });
    expect(screen.queryByRole("link", { name: "Open it" })).toBeNull();
  });

  it("says who may add for every agent", async () => {
    open(
      { "knowledge-write": "live" },
      {
        "knowledge.documents.create": () => {
          throw new RpcError({ code: "PERMISSION_DENIED", message: "m", details: { relayCode: "forbidden" } });
        },
      },
    );
    await fill();
    fireEvent.click(screen.getByRole("radio", { name: "Every agent" }));
    submit();
    expect(await screen.findByText(/Only a workspace owner or admin can add for every agent\. Choose/)).toBeTruthy();
  });

  it("keeps the text and the retry key when the connection is lost", async () => {
    const capabilities = changing({ knowledge: "live", "knowledge-write": "live" });
    const create = vi.fn((_params: unknown): unknown => {
      throw new RpcError({ code: "UNAVAILABLE", message: "m" });
    });
    open({}, { "knowledge.documents.create": create }, capabilities);
    await fill();
    submit();
    expect(await screen.findByText(/without changing anything is safe/)).toBeTruthy();
    expect(capabilities.refresh).not.toHaveBeenCalled();
    expect((screen.getByLabelText("Name") as HTMLInputElement).value).toBe("Refunds");
  });

  it("keeps the dialog and says why when adding is turned off", async () => {
    const capabilities = changing({ knowledge: "live", "knowledge-write": "live" });
    open({}, {}, capabilities);
    await fill();
    act(() => capabilities.set({ knowledge: "live" }));
    expect(screen.getByText("Sign out and sign in again to add documents.")).toBeTruthy();
    expect((screen.getByLabelText("Name") as HTMLInputElement).value).toBe("Refunds");
    expect((screen.getAllByRole("button", { name: "Add document" }).at(-1) as HTMLButtonElement).disabled).toBe(true);
  });

  it("brings the text and its key back after the whole screen was replaced", async () => {
    const capabilities = changing({ "knowledge-write": "live" });
    const create = vi.fn((_params: unknown): unknown => {
      throw new RpcError({ code: "UNAVAILABLE", message: "m" });
    });
    open({}, { "knowledge.documents.create": create }, capabilities);
    await fill();
    submit();
    await screen.findByText(/won't be added twice/);
    act(() => capabilities.set({}));
    expect(screen.queryByLabelText("Name")).toBeNull();
    act(() => capabilities.set({ "knowledge-write": "live" }));
    fireEvent.click((await screen.findAllByRole("button", { name: "Add document" }))[0]!);
    await screen.findByRole("option", { name: "Support" });
    expect((screen.getByLabelText("Name") as HTMLInputElement).value).toBe("Refunds");
    submit();
    await screen.findByText(/won't be added twice/);
    expect(create.mock.calls[1]?.[0]).toEqual(create.mock.calls[0]?.[0]);
  });

  it("stays gated without either capability", () => {
    open({}, {});
    expect(screen.queryByRole("button", { name: "Add document" })).toBeNull();
  });
});
