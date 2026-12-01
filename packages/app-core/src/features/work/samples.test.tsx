// @vitest-environment jsdom
import { createCapabilities, createFixtureTransport, createPreferences, memoryStorage } from "@dewee/core";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type Runtime, RuntimeProvider } from "../../runtime";
import { useSampleState } from "./samples";

function Probe({ id, load }: { id: string; load: () => Promise<{ value: string }> | null }) {
  const s = useSampleState(id, load);
  return <p>{s.loading ? "loading" : (s.data?.value ?? "none")}</p>;
}

function renderProbe(id: string, load: () => Promise<{ value: string }> | null, demo: boolean) {
  const runtime: Runtime = {
    platform: "web",
    demo,
    transport: createFixtureTransport({}),
    capabilities: createCapabilities({}),
    preferences: createPreferences(memoryStorage(), "en"),
    openExternal: () => {},
  };
  return render(
    <RuntimeProvider runtime={runtime}>
      <Probe id={id} load={load} />
    </RuntimeProvider>,
  );
}

afterEach(cleanup);

describe("useSampleState", () => {
  it("never loads samples outside a demo runtime", () => {
    const load = vi.fn(() => Promise.resolve({ value: "sample" }));
    renderProbe("off", load, false);
    expect(screen.getByText("none")).toBeTruthy();
    expect(load).not.toHaveBeenCalled();
  });

  it("settles with no data when the build excludes samples", async () => {
    renderProbe("excluded", () => null, true);
    expect(await screen.findByText("none")).toBeTruthy();
  });

  it("settles with no data when the module fails to load", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    renderProbe("broken", () => Promise.reject(new Error("chunk failed")), true);
    expect(await screen.findByText("none")).toBeTruthy();
    expect(error).toHaveBeenCalled();
    error.mockRestore();
  });

  it("returns the module once loaded", async () => {
    renderProbe("ok", () => Promise.resolve({ value: "sample" }), true);
    expect(screen.getByText("loading")).toBeTruthy();
    expect(await screen.findByText("sample")).toBeTruthy();
  });
});
