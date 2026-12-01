import { createCapabilities, createSignedOutTransport } from "@dewee/core";

/**
 * Runtime parts for a build without demo data and without a session. Every
 * server feature is gated until a real sign-in negotiates capabilities; screens
 * explain what is unavailable instead of showing fixtures.
 */
export function createSignedOutParts(kind: "desktop" | "web") {
  return {
    transport: createSignedOutTransport(kind),
    capabilities: createCapabilities({}, "gated"),
  };
}

/** Demo data is shown in development and in beta builds only, never in stable. */
export function isDemoBuild(env: { DEV?: boolean; VITE_DEWEE_DEMO?: string }): boolean {
  return env.DEV === true || env.VITE_DEWEE_DEMO === "1";
}
