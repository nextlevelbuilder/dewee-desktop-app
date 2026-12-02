/**
 * The account a request acts for (on state-changing requests) or the account a relay answer
 * belongs to (on relay answers): the session's opaque account id, as `/bff/session` returns it
 * in `session.user.id`, percent-encoded so any id fits in a header. Every tab of a browser
 * shares one session cookie, so this is how a tab still showing an earlier account is told
 * apart from the account now signed in. Shared with the web app, so both sides use one name
 * and one encoding.
 */
export const ACCOUNT_HEADER = "x-dewee-account";

/** The `ACCOUNT_HEADER` value for an account id. */
export const accountHeaderValue = (accountId: string): string => encodeURIComponent(accountId);

/** The error code for a request made for another account than the session's (HTTP 409). */
export const ACCOUNT_CHANGED_CODE = "account_changed";

/**
 * The error code for a state-changing request that names no account (HTTP 409): it comes
 * from a page built before pages named their account, which has to reload to continue.
 */
export const CLIENT_OUTDATED_CODE = "client_outdated";
