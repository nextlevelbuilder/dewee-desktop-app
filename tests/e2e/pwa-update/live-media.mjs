// #214 L0. Run against the local Worker only. Both peers stay in one page. No provider,
// microphone hardware, signaling service, STUN or TURN. Never print candidates or SDP.
import assert from "node:assert/strict";
import { chromium } from "playwright-core";

const browser = await chromium.launch({
  executablePath: process.env.CHROMIUM_PATH,
  args: ["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream", "--autoplay-policy=no-user-gesture-required"],
});
try {
  const page = await browser.newPage({ serviceWorkers: "block" });
  const response = await page.goto("http://localhost:8787/");
  assert.equal(response?.status(), 200);
  assert.match(response.headers()["permissions-policy"], /camera=\(\), microphone=\(self\)/);
  assert.match(response.headers()["content-security-policy"], /media-src blob:;/);
  page.on("console", (m) => {
    if (m.text() === "Local capture, mute and resume passed") console.log(m.text());
  });
  const result = await page.evaluate(async () => {
    const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    const mic = await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
    const track = mic.getAudioTracks()[0];
    const audio = new AudioContext();
    const a = new RTCPeerConnection({ iceServers: [] });
    const b = new RTCPeerConnection({ iceServers: [] });
    const until = async (test) => {
      const start = performance.now();
      while (!(await test())) {
        if (performance.now() - start > 8000)
          throw new Error(
            "WebRTC loopback timed out " +
              [
                a.connectionState,
                b.connectionState,
                a.localDescription?.sdp.includes("a=candidate:"),
                b.localDescription?.sdp.includes("a=candidate:"),
              ],
          );
        await wait(20);
      }
    };
    const signal = async (from, to, description) => {
      await from.setLocalDescription(description);
      await until(() => from.iceGatheringState === "complete");
      if (!from.localDescription.sdp.includes("a=candidate:")) throw new Error("WebRTC unavailable. No local ICE candidate.");
      await to.setRemoteDescription(from.localDescription);
    };
    try {
      await audio.resume();
      const analyser = audio.createAnalyser();
      audio.createMediaStreamSource(mic).connect(analyser);
      const samples = new Float32Array(analyser.fftSize);
      const audible = () => {
        analyser.getFloatTimeDomainData(samples);
        return samples.some((x) => Math.abs(x) > 0.001);
      };
      await until(audible);
      track.enabled = false;
      await wait(200);
      for (let i = 0; i < 12; i++) {
        if (audible()) throw new Error("Local mute failed");
        await wait(50);
      }
      track.enabled = true;
      await until(audible);
      console.log("Local capture, mute and resume passed");
      const sender = a.addTrack(track, mic);
      await signal(a, b, await a.createOffer());
      await signal(b, a, await b.createAnswer());
      const receiver = b.getReceivers()[0];
      const monitor = new Audio();
      monitor.srcObject = new MediaStream([receiver.track]);
      monitor.volume = 0;
      await until(() => b.connectionState === "connected");
      await monitor.play();
      const inbound = async () => {
        const stats = await receiver.getStats();
        return [...stats.values()].find((row) => row.type === "inbound-rtp" && row.kind === "audio");
      };
      await until(async () => (await inbound())?.totalAudioEnergy > 0);
      track.enabled = false;
      await wait(500);
      const muted = await inbound();
      await wait(300);
      const quiet = await inbound();
      if (quiet.totalAudioEnergy !== muted.totalAudioEnergy) throw new Error("Audio still audible after mute");
      track.enabled = true;
      await until(async () => (await inbound()).totalAudioEnergy > quiet.totalAudioEnergy);
      await sender.replaceTrack(null);
      track.stop();
      return {
        stopped: track.readyState,
        detached: sender.track === null,
        codec: (await receiver.getStats()).get(quiet.codecId)?.mimeType,
      };
    } finally {
      for (const t of mic.getTracks()) t.stop();
      a.close();
      b.close();
      await audio.close();
    }
  });
  assert.equal(result.stopped, "ended");
  assert.equal(result.detached, true);
  console.log("Chromium", browser.version(), "local loopback, mute, resume, detach and stop passed", result.codec);
} finally {
  await browser.close();
}
