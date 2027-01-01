import type { LiveGrant, LiveStart, Transport } from "@dewee/core";
import type { RemoteParticipant, RemoteTrackPublication, Room } from "livekit-client";

export type LiveState = {
  phase: "joining" | "listening" | "ended" | "failed" | "denied" | "expired" | "ending" | "unconfirmed";
  muted?: boolean;
  blocked?: boolean;
  caption?: { mine: boolean; text: string };
};

type Options = { transport: Transport; target: LiveStart; audio: HTMLAudioElement; update: (state: LiveState) => void };

/** One consent, one short-lived grant. No automatic rejoin or replay, even on network loss. */
export function joinLive({ transport, target, audio, update }: Options) {
  let state: LiveState = { phase: "joining" };
  let room: Room | undefined;
  let grant: LiveGrant | undefined;
  let mic: MediaStreamTrack | undefined;
  let done = false;
  let agent: RemoteParticipant | undefined;
  let expiry: ReturnType<typeof setTimeout> | undefined;
  const deadline = setTimeout(() => end("failed"), 45000);
  const send = (patch: Partial<LiveState>) => {
    if (done) return;
    state = { ...state, ...patch };
    update(state);
  };
  let requesting = false;
  const stop = async (session_id: string, report = false) => {
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      const result = await Promise.race([
        transport.request<{ stopped: boolean }>("live.stop", { session_id }),
        new Promise<null>((resolve) => {
          timeout = setTimeout(() => resolve(null), 5000);
        }),
      ]);
      if (report) update({ phase: result?.stopped === true ? "ended" : "unconfirmed" });
    } catch {
      if (report) update({ phase: "unconfirmed" });
    } finally {
      clearTimeout(timeout);
    }
  };
  function end(phase: LiveState["phase"] = "ended") {
    if (done) return;
    done = true;
    clearTimeout(deadline);
    clearTimeout(expiry);
    mic?.stop();
    audio.pause();
    audio.srcObject = null;
    if (room) void room.disconnect().catch(() => {});
    const explicit = phase === "ended";
    update({ phase: explicit && (grant || requesting) ? "ending" : phase });
    if (grant) void stop(grant.session_id, explicit);
    else if (explicit && requesting) update({ phase: "unconfirmed" });
  }
  const fail = () => end("failed");
  const play = () => {
    void audio.play().then(
      () => send({ blocked: false }),
      () => send({ blocked: true }),
    );
  };
  async function start() {
    const lk = await import("livekit-client");
    lk.setLogLevel(lk.LogLevel.silent);
    if (done) return;
    requesting = true;
    grant = await transport.request<LiveGrant>("live.start", target);
    if (done) return stop(grant.session_id, true);
    const until = grant.expires_at * 1000;
    if (until <= Date.now() || grant.join_expires_at * 1000 <= Date.now()) return end("expired");
    expiry = setTimeout(() => end("expired"), until - Date.now());
    const connection = new lk.Room({ reconnectPolicy: { nextRetryDelayInMs: () => null } });
    room = connection;
    let connected = false;
    let opening = false;
    const valid = () => !done && Date.now() < until && !document.hidden && transport.state() === "connected";
    async function publish() {
      if (!connected || !agent || opening || done) return;
      opening = true;
      if (!valid()) return fail();
      const stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true }, video: false }).catch(() => null);
      if (!stream) return end("denied");
      const [input] = stream.getAudioTracks();
      if (!input || !valid() || input.readyState !== "live") {
        for (const track of stream.getTracks()) track.stop();
        return fail();
      }
      mic = input;
      input.addEventListener("ended", fail, { once: true });
      await connection.localParticipant.publishTrack(input, { source: lk.Track.Source.Microphone });
      if (!valid()) return fail();
      clearTimeout(deadline);
      send({ phase: "listening" });
    }
    function subscribe(pub: RemoteTrackPublication, p: RemoteParticipant) {
      if (done) return;
      if (p !== agent || pub.kind !== lk.Track.Kind.Audio) return fail();
      pub.setSubscribed(true);
    }
    function joined(p: RemoteParticipant) {
      if (done) return;
      if (p.kind !== lk.ParticipantKind.AGENT || (agent && agent !== p)) return fail();
      agent = p;
      for (const pub of p.trackPublications.values()) subscribe(pub, p);
      void publish().catch(fail);
    }
    const E = lk.RoomEvent;
    connection
      .on(E.ParticipantConnected, joined)
      .on(E.ParticipantDisconnected, fail)
      .on(E.ParticipantPermissionsChanged, (_, p) => {
        if (p === connection.localParticipant && connected) fail();
      })
      .on(E.TrackPublished, subscribe)
      .on(E.TrackSubscribed, (track, _, p) => {
        if (done) return;
        if (p !== agent || track.kind !== lk.Track.Kind.Audio || audio.srcObject) return fail();
        audio.disableRemotePlayback = true;
        track.attach(audio);
        play();
      })
      .on(E.TrackUnsubscribed, (track) => {
        track.detach(audio);
        fail();
      })
      .on(E.TrackSubscriptionFailed, fail)
      .on(E.LocalTrackUnpublished, fail)
      .on(E.RecordingStatusChanged, (recording) => {
        if (recording) fail();
      })
      .on(E.TranscriptionReceived, (segments, p) => {
        if (!p || (p !== agent && p !== connection.localParticipant)) return;
        const text = segments.at(-1)?.text;
        if (text) send({ caption: { mine: p === connection.localParticipant, text: text.slice(-512) } });
      })
      .on(E.Reconnecting, fail)
      .on(E.SignalReconnecting, fail)
      .on(E.Disconnected, fail);
    await connection.connect(grant.url, grant.token, { autoSubscribe: false, maxRetries: 0 });
    if (done) return connection.disconnect();
    if (
      !valid() ||
      connection.isRecording ||
      connection.localParticipant.identity !== `user-${grant.session_id}` ||
      Date.now() >= grant.join_expires_at * 1000
    )
      return fail();
    for (const p of connection.remoteParticipants.values()) joined(p);
    connected = true;
    await publish();
  }
  void start().catch(fail);
  return {
    end,
    play,
    toggle() {
      if (!mic || done) return;
      mic.enabled = !mic.enabled;
      send({ muted: !mic.enabled });
    },
  };
}
