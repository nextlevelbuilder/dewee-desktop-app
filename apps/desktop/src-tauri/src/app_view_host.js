// The trusted top document of the mini-app view window (`app_view_window.rs`), served by
// the host on its own origin with a policy that admits only this script. It holds the
// shared sandbox proxy (`contracts/app-view/proxy.html`) in a frame and relays messages
// between that frame and the host, tagged with the mount generation the host gave it.
// Nothing here trusts the frame: a message counts only when it comes from the proxy
// frame's own window with the proxy's exact origin, and the host checks the generation,
// the caller and a rate limit again.
(() => {
  const PROXY_ORIGIN = "http://dewee-app.localhost";
  const QUEUE_LIMIT = 64;
  const invoke = (args) => window.__TAURI_INTERNALS__.invoke("app_view_reply", args);
  let generation = null;
  let frame = null;
  let loads = 0;
  const queue = [];
  let sending = false;

  const drain = async () => {
    if (sending) return;
    sending = true;
    while (queue.length) {
      try {
        await invoke(queue.shift());
      } catch {
        // Refused by the host (stale generation or rate limit): nothing to retry.
      }
    }
    sending = false;
  };
  const reply = (kind, message) => {
    if (queue.length >= QUEUE_LIMIT) return;
    queue.push({ generation, kind, message: message ?? null });
    drain();
  };

  // The isolation check, run once before any view exists. Each channel the view policy
  // cannot govern is aimed at host-owned loopback sinks: STUN at a UDP sink, TURN over TCP
  // at one TCP sink and preconnect at another. The host mounts the proxy only if WebRTC
  // was built and finished gathering, no sink saw anything, and its egress proxy saw the
  // TURN sink's port, so the window's environment is proven to run under the proxy and the
  // WebRTC policy, whatever the runtime or a machine policy did to the arguments.
  const canary = async ({ udp, turn, preconnect }) => {
    const result = { webrtc: "unavailable", gathering: "none", preconnect: "added" };
    for (const scheme of ["http", "https"]) {
      const link = document.createElement("link");
      link.rel = "preconnect";
      link.href = `${scheme}://127.0.0.1:${preconnect}`;
      document.head.append(link);
    }
    try {
      const connection = new RTCPeerConnection({
        iceServers: [
          { urls: [`stun:127.0.0.1:${udp}`] },
          { urls: [`turn:127.0.0.1:${turn}?transport=tcp`], username: "dewee", credential: "dewee" },
        ],
      });
      result.webrtc = "created";
      connection.createDataChannel("canary");
      await connection.setLocalDescription(await connection.createOffer());
      result.gathering = await new Promise((done) => {
        if (connection.iceGatheringState === "complete") return done("complete");
        const timer = setTimeout(() => done("timeout"), 4000);
        connection.addEventListener("icegatheringstatechange", () => {
          if (connection.iceGatheringState === "complete") {
            clearTimeout(timer);
            done("complete");
          }
        });
      });
      connection.close();
    } catch (error) {
      result.webrtc = `threw ${error?.name ?? typeof error}`.slice(0, 64);
    }
    return result;
  };

  const mount = (title) => {
    const proxy = document.createElement("iframe");
    proxy.setAttribute("sandbox", "allow-scripts allow-same-origin");
    proxy.setAttribute("referrerpolicy", "no-referrer");
    if (typeof title === "string") proxy.title = title.slice(0, 200);
    proxy.addEventListener("load", () => {
      loads += 1;
      // A second document in the frame is not the proxy this mount opened.
      if (loads > 1) {
        reply("navigated", null);
        proxy.remove();
        frame = null;
      }
    });
    proxy.src = `${PROXY_ORIGIN}/`;
    frame = proxy;
    document.body.append(proxy);
  };

  const fromHost = (envelope) => {
    if (!envelope || typeof envelope !== "object") return;
    if (envelope.op === "canary" && generation === null && Number.isSafeInteger(envelope.generation)) {
      generation = envelope.generation;
      canary(envelope).then((result) => reply("canary", result));
      return;
    }
    if (envelope.generation !== generation) return;
    if (envelope.op === "mount" && frame === null && loads === 0) mount(envelope.title);
    else if (envelope.op === "deliver" && frame?.contentWindow) frame.contentWindow.postMessage(envelope.message, PROXY_ORIGIN);
  };
  Object.defineProperty(window, "__deweeAppView", { value: fromHost });

  addEventListener("message", (event) => {
    if (!frame || event.source !== frame.contentWindow || event.origin !== PROXY_ORIGIN) return;
    reply("message", event.data);
  });
})();
