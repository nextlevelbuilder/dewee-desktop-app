import { expect, it } from "vitest";
import { liveBody, parseLiveResponse } from "./live";

const session_id = "7c9e6679-7425-40de-944b-e07fc1f90ae7";
const grant = { session_id, expires_at: 400, join_expires_at: 160, url: "wss://project.livekit.cloud", token: "test.only.fixture" };
it("bounds room lifetime, join and provider destination", () => {
  expect(parseLiveResponse("live.start", { ...grant, extra: true }, 100)).toEqual(grant);
  for (const invalid of [
    { session_id: "bad" },
    { expires_at: 500 },
    { join_expires_at: 100 },
    { join_expires_at: 180 },
    { token: "bad" },
    { url: "wss://project.livekit.cloud.invalid" },
    { url: "https://project.livekit.cloud" },
    { url: `${grant.url}/other` },
    { url: "wss://x@project.livekit.cloud" },
  ]) {
    expect(() => parseLiveResponse("live.start", { ...grant, ...invalid }, 100)).toThrow("Invalid live session response.");
  }
});
it("validates each request shape independently", () => {
  expect(liveBody("live.stop", { session_id })).toEqual({ session_id });
  expect(liveBody("live.stop", { session_id, room: "x" })).toBeNull();
  expect(liveBody("live.status", { session_id })).toBeNull();
  expect(liveBody("live.start", { session_id })).toBeNull();
  expect(parseLiveResponse("live.stop", { stopped: true })).toEqual({ stopped: true });
  expect(() => parseLiveResponse("live.status", { enabled: "false" })).toThrow();
});
