import { describe, expect, it, vi } from "vitest";
import { formatBytes } from "./build-info";
import { formatCountdown, secondsLeft } from "./countdown";
import {
  cloudOriginFor,
  DEWEE_CLOUD_ORIGIN,
  initialSignInState,
  PRODUCTION_CLOUD_ORIGIN,
  parseServerAddress,
  resolveServer,
  type ServerInfo,
  type SignInState,
  signInReducer,
} from "./sign-in-flow";

const server: ServerInfo = {
  origin: "https://dewee.acme.example",
  host: "dewee.acme.example",
  kind: "self-hosted",
  version: "4.2",
  requiredVersion: "4.0",
  compatible: true,
  signInMethod: "Company SSO",
  privateCa: false,
};
const account = { id: "a", user: { id: "u", name: "U" }, workspace: null, server: "self-hosted" as const, where: "dewee.acme.example" };

describe("Dewee Cloud target", () => {
  it("is production in a build that names no target, and the named target otherwise", () => {
    expect(PRODUCTION_CLOUD_ORIGIN).toBe("https://dewee.sh");
    expect(cloudOriginFor(undefined)).toBe("https://dewee.sh");
    expect(cloudOriginFor("")).toBe("https://dewee.sh");
    expect(cloudOriginFor("https://staging.example")).toBe("https://staging.example");
    // These tests are built with no target, as stable is.
    expect(DEWEE_CLOUD_ORIGIN).toBe("https://dewee.sh");
  });

  it("is the target the build was given", async () => {
    vi.stubEnv("VITE_DEWEE_CLOUD_ISSUER", "https://staging.example");
    vi.resetModules();
    try {
      const built = await import("./sign-in-flow");
      expect(built.DEWEE_CLOUD_ORIGIN).toBe("https://staging.example");
      expect(built.resolveServer({ kind: "cloud" })).toMatchObject({ ok: true, origin: "https://staging.example" });
    } finally {
      vi.unstubAllEnvs();
      vi.resetModules();
    }
  });

  it("cannot be changed while the app runs", () => {
    vi.stubEnv("VITE_DEWEE_CLOUD_ISSUER", "https://elsewhere.example");
    try {
      expect(resolveServer({ kind: "cloud" })).toMatchObject({ ok: true, origin: "https://dewee.sh", host: "dewee.sh" });
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe("parseServerAddress", () => {
  it("defaults to https and keeps only the origin", () => {
    expect(parseServerAddress("  dewee.acme.example/path?q=1#x ")).toEqual({
      ok: true,
      origin: "https://dewee.acme.example",
      host: "dewee.acme.example",
    });
    expect(parseServerAddress("dewee.acme.example:8443")).toEqual({
      ok: true,
      origin: "https://dewee.acme.example:8443",
      host: "dewee.acme.example:8443",
    });
  });
  it("refuses plain http, scripts, credentials and garbage", () => {
    expect(parseServerAddress("")).toEqual({ ok: false, reason: "empty" });
    expect(parseServerAddress("http://dewee.acme.example")).toEqual({ ok: false, reason: "not-https" });
    expect(parseServerAddress("javascript:alert(1)")).toEqual({ ok: false, reason: "not-https" });
    expect(parseServerAddress("ftp://dewee.acme.example")).toEqual({ ok: false, reason: "not-https" });
    expect(parseServerAddress("https://user:pw@dewee.acme.example")).toEqual({ ok: false, reason: "invalid" });
    expect(parseServerAddress("https://")).toEqual({ ok: false, reason: "invalid" });
  });
});

describe("signInReducer", () => {
  const run = (events: Parameters<typeof signInReducer>[1][], from: SignInState = initialSignInState(true)) =>
    events.reduce(signInReducer, from);

  it("never leaves unavailable", () => {
    const s = run([{ type: "check" }, { type: "found", server }, { type: "start" }], initialSignInState(false));
    expect(s.status).toBe("unavailable");
  });
  it("walks check, start, waiting and done", () => {
    const s = run([{ type: "check" }, { type: "found", server }, { type: "start" }, { type: "waiting", expiresAt: 10 }]);
    expect(s).toMatchObject({ status: "waiting-browser", expiresAt: 10 });
    expect(signInReducer(s, { type: "done", account })).toMatchObject({ status: "done", account, expiresAt: null });
  });
  it("reports an incompatible server as an error", () => {
    expect(run([{ type: "check" }, { type: "found", server: { ...server, compatible: false } }])).toMatchObject({
      status: "error",
      error: "unsupported-version",
    });
  });
  it("cancel returns to the checked server and records that nothing was saved", () => {
    const s = run([
      { type: "check" },
      { type: "found", server },
      { type: "start" },
      { type: "waiting", expiresAt: 10 },
      { type: "cancel" },
    ]);
    expect(s).toMatchObject({ status: "ready", cancelled: true, expiresAt: null });
  });
  it("expires only while waiting for the browser", () => {
    expect(run([{ type: "expire" }]).status).toBe("idle");
    const s = run([
      { type: "check" },
      { type: "found", server },
      { type: "start" },
      { type: "waiting", expiresAt: 10 },
      { type: "expire" },
    ]);
    expect(s).toMatchObject({ status: "error", error: "expired" });
  });
  it("ignores a late waiting signal after cancel", () => {
    const s = run([{ type: "start" }, { type: "cancel" }, { type: "waiting", expiresAt: 10 }]);
    expect(s.status).toBe("idle");
  });
  it("keeps a hint only while waiting for the browser", () => {
    const waiting = run([{ type: "check" }, { type: "found", server }, { type: "start" }, { type: "waiting", expiresAt: 10 }]);
    expect(waiting.hint).toBeNull();
    const hinted = signInReducer(waiting, { type: "hint", hint: "other-account" });
    expect(hinted).toMatchObject({ status: "waiting-browser", hint: "other-account" });
    expect(signInReducer(hinted, { type: "hint", hint: null }).hint).toBeNull();
    for (const event of [
      { type: "done", account },
      { type: "fail", error: "failed" },
      { type: "cancel" },
      { type: "expire" },
      { type: "start" },
    ] as const) {
      expect(signInReducer(hinted, event).hint).toBeNull();
    }
    // Before the browser step, or after it ended, a hint changes nothing.
    expect(run([{ type: "start" }, { type: "hint", hint: "other-account" }]).hint).toBeNull();
    expect(run([{ type: "start" }, { type: "cancel" }, { type: "hint", hint: "other-account" }]).hint).toBeNull();
  });
});

describe("formatting helpers", () => {
  it("formats countdowns as m:ss", () => {
    expect(formatCountdown(292)).toBe("4:52");
    expect(formatCountdown(7)).toBe("0:07");
    expect(formatCountdown(-3)).toBe("0:00");
    expect(secondsLeft(10_500, 10_000)).toBe(1);
    expect(secondsLeft(9_000, 10_000)).toBe(0);
  });
  it("formats storage sizes per locale", () => {
    expect(formatBytes(0, "en")).toBe("0 KB");
    expect(formatBytes(182 * 1024 * 1024, "en")).toBe("182 MB");
    expect(formatBytes(1.5 * 1024 * 1024, "vi")).toBe("1,5 MB");
  });
});
