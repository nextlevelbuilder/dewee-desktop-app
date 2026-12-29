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
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { createMemoryRouter, RouterProvider } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Gate } from "../../app";
import { ROUTES } from "../../routes";
import { RuntimeProvider } from "../../runtime";
import { useSession } from "../../shell/session";

const route = ROUTES.find((r) => r.id === "knowledge")!;

function open(features: CapabilityMap, handlers: Record<string, FixtureHandler>) {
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
        capabilities: createCapabilities(features),
        openExternal: () => {},
      }}
    >
      <RouterProvider router={router} />
    </RuntimeProvider>,
  );
}
afterEach(cleanup);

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

  it("stays gated without either capability", () => {
    open({}, {});
    expect(screen.queryByRole("button", { name: "Add document" })).toBeNull();
  });
});
