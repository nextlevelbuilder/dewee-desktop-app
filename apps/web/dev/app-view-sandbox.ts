import { readFileSync } from "node:fs";
import { type AppViewSandboxResponse, appViewRefusal, appViewSandboxResponse, fillAppViewProxy } from "@dewee/core/app-view";
import type { Plugin } from "vite";

/** The host name the development sandbox origin answers on, beside the app's own `localhost`. */
export const DEV_APP_VIEW_HOST = "dewee-app-view.localhost";

/** The parts of a Node request and response the sandbox reads and writes. */
export interface SandboxRequest {
  method?: string;
  url?: string;
  headers: { host?: string };
}
export interface SandboxResponse {
  statusCode: number;
  setHeader(name: string, value: string): unknown;
  end(body?: string): unknown;
}

/**
 * Connect middleware that answers every request for `sandboxHost` (`host:port`) with the
 * sandbox origin's one response, refuses its host name in any other form (another port, a
 * trailing dot), and hands any other request on. A request for the sandbox host name never
 * reaches the rest of the dev server, so it serves no app code.
 */
export function appViewSandboxMiddleware(sandboxHost: string, proxyDocument: string, hostOrigin: string) {
  return (req: SandboxRequest, res: SandboxResponse, next: () => void): void => {
    const host = req.headers.host?.toLowerCase();
    const method = req.method ?? "GET";
    if (host !== sandboxHost) {
      if (host !== undefined && hostName(host) === hostName(sandboxHost)) send(res, appViewRefusal(method));
      else next();
      return;
    }
    // The raw path, not a parsed URL: "//other/" must not turn into "/".
    const pathname = (req.url ?? "/").split("?")[0] ?? "";
    send(res, appViewSandboxResponse(method, pathname, proxyDocument, hostOrigin));
  };
}

/** A Host header's name as DNS compares it: without its port or a trailing dot. */
const hostName = (host: string) => host.replace(/:\d*$/, "").replace(/\.$/, "");

function send(res: SandboxResponse, reply: AppViewSandboxResponse): void {
  res.statusCode = reply.status;
  for (const [name, value] of Object.entries(reply.headers)) res.setHeader(name, value);
  res.end(reply.body ?? undefined);
}

/**
 * Development only: serves the MCP Apps view proxy (`contracts/app-view/proxy.html`) from
 * `http://dewee-app-view.localhost:<port>`, a separate origin on the same dev server, and
 * gives the app that origin as `VITE_DEWEE_APP_VIEW_ORIGIN`, so demo views render through
 * the same proxy and header policy a deployment serves. The proxy accepts only
 * `http://localhost:<port>`; open the app there, not at 127.0.0.1.
 */
export function appViewSandbox(): Plugin {
  return {
    name: "dewee-app-view-sandbox",
    apply: "serve",
    config(config) {
      const port = config.server?.port ?? 5173;
      return { define: { "import.meta.env.VITE_DEWEE_APP_VIEW_ORIGIN": JSON.stringify(`http://${DEV_APP_VIEW_HOST}:${port}`) } };
    },
    configureServer(server) {
      const port = server.config.server.port ?? 5173;
      const hostOrigin = `http://localhost:${port}`;
      const template = readFileSync(new URL("../../../contracts/app-view/proxy.html", import.meta.url), "utf8");
      // Registered here, ahead of Vite's own middleware, so the sandbox host sees nothing else.
      server.middlewares.use(appViewSandboxMiddleware(`${DEV_APP_VIEW_HOST}:${port}`, fillAppViewProxy(template, hostOrigin), hostOrigin));
    },
  };
}
