/**
 * The one-time reasons the BFF may send on its redirect to `/login?sign_in=<reason>`
 * when a browser sign-in does not finish. Shared with the web app (`@dewee/web-worker/sign-in-reasons`),
 * which shows human copy for each and ignores anything else, so the two cannot drift.
 * Plain data only: no Workers or DOM APIs.
 */
export const SIGN_IN_QUERY = "sign_in";

export const SIGN_IN_FAILURES = ["denied", "failed", "expired", "unavailable", "rate_limited"] as const;

export type SignInFailure = (typeof SIGN_IN_FAILURES)[number];
