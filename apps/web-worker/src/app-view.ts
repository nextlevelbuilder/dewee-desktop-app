/**
 * The mini-app view sandbox origin (`DEWEE_CHAT_APP_VIEW_ORIGIN`). It serves the one view
 * proxy document (`contracts/app-view/`) at `/`, with its own header policy, and nothing
 * else: no app, asset or `/bff` path, no cookies and none of the app's headers.
 */
import { type AppViewSandboxResponse, appViewRefusal, appViewSandboxResponse, fillAppViewProxy } from "@dewee/core/app-view";
import template from "../../../contracts/app-view/proxy.html";

/** The sandbox origin's answer to `request`, for the app page at `appOrigin`. */
export function serveAppView(request: Request, appOrigin: string): Response {
  const { pathname } = new URL(request.url);
  return toResponse(appViewSandboxResponse(request.method, pathname, fillAppViewProxy(template, appOrigin), appOrigin));
}

/** The refusal for a request on the sandbox host name in any form other than the exact origin. */
export function refuseAppView(request: Request): Response {
  return toResponse(appViewRefusal(request.method));
}

const toResponse = (reply: AppViewSandboxResponse) => new Response(reply.body, { status: reply.status, headers: reply.headers });
