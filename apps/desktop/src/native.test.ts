import { beforeEach, describe, expect, it, vi } from "vitest";

const tauri = vi.hoisted(() => ({
  invoke: vi.fn(async (_command: string, _body?: unknown, _options?: unknown): Promise<unknown> => ({ raw: true })),
}));

vi.mock("@tauri-apps/api/core", () => ({
  invoke: tauri.invoke,
  Channel: class {
    onmessage: (value: unknown) => void = () => {};
    toJSON() {
      return "__CHANNEL__:7";
    }
  },
}));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn() }));

/** A fresh module: the probe's answer lasts for the page. */
async function bridge() {
  vi.resetModules();
  return (await import("./native")).hostBridge;
}

const file = new Uint8Array([104, 105]);
const meta = { workspace: "ws_1", name: "a.txt", request: "upload-1" };

beforeEach(() => tauri.invoke.mockClear());

describe("file uploads to the host", () => {
  it("check once that raw bodies reach the host, then send the bytes as the body", async () => {
    const host = await bridge();
    tauri.invoke.mockImplementation(async (_c, body) =>
      body instanceof Uint8Array && body.length === 0 ? { raw: true } : { path: "/u/a.txt" },
    );
    await expect(host.invokeBytes("client_upload", file, meta, () => {})).resolves.toEqual({ path: "/u/a.txt" });
    await host.invokeBytes("client_upload", file, meta, () => {});
    const calls = tauri.invoke.mock.calls.filter(([command]) => command === "client_upload");
    expect(calls).toHaveLength(3);
    expect(calls[0]).toEqual(["client_upload", new Uint8Array(0), { headers: { "x-dewee-upload": "probe" } }]);
    expect(calls[1]?.[1]).toBe(file);
    const options = calls[1]?.[2] as { headers: Record<string, string> } | undefined;
    const header = new URLSearchParams(options?.headers["x-dewee-upload"]);
    expect(Object.fromEntries(header)).toEqual({ ...meta, progress: "__CHANNEL__:7" });
  });

  it("never send a file where raw bodies do not reach the host, and say uploads are not available", async () => {
    const host = await bridge();
    // As a postMessage fallback ends: the host gets JSON, not raw bytes, and refuses it.
    tauri.invoke.mockImplementation((_c, body) =>
      body instanceof Uint8Array ? Promise.reject({ code: "INVALID_REQUEST", message: "not a raw body" }) : Promise.resolve(undefined),
    );
    await expect(host.invokeBytes("client_upload", file, meta, () => {})).rejects.toMatchObject({ code: "NOT_IMPLEMENTED" });
    await expect(host.invokeBytes("client_upload", file, meta, () => {})).rejects.toMatchObject({ code: "NOT_IMPLEMENTED" });
    // Only empty probes went, one for each file: a no is not kept.
    const calls = tauri.invoke.mock.calls.filter(([command]) => command === "client_upload");
    expect(calls).toHaveLength(2);
    for (const call of calls) expect(call[1]).toEqual(new Uint8Array(0));
  });

  it("ask again after a no, and keep a yes once the host answers", async () => {
    const host = await bridge();
    let raw = false;
    tauri.invoke.mockImplementation((_c, body) =>
      !(body instanceof Uint8Array)
        ? Promise.resolve(undefined)
        : body.length === 0
          ? raw
            ? Promise.resolve({ raw: true })
            : Promise.reject({ code: "INTERNAL", message: "busy" })
          : Promise.resolve({ path: "/u/a.txt" }),
    );
    await expect(host.invokeBytes("client_upload", file, meta, () => {})).rejects.toMatchObject({ code: "NOT_IMPLEMENTED" });
    raw = true;
    await expect(host.invokeBytes("client_upload", file, meta, () => {})).resolves.toEqual({ path: "/u/a.txt" });
    await expect(host.invokeBytes("client_upload", file, meta, () => {})).resolves.toEqual({ path: "/u/a.txt" });
    const probes = tauri.invoke.mock.calls.filter(([c, b]) => c === "client_upload" && (b as Uint8Array).length === 0);
    expect(probes).toHaveLength(2);
  });
});
