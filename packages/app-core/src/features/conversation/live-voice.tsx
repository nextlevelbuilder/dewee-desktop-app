import { defineMessages } from "@dewee/core";
import { Button, Dialog, Icon } from "@dewee/ui";
import { useCallback, useLayoutEffect, useRef, useState } from "react";
import { useConnectionState, useRuntime, useT } from "../../runtime";
import { useCertificateCopy, useCertificateWarning } from "../start/use-certificate-warning";
import { joinLive, type LiveState } from "./live-call";
import { onSignOut, useVerifiedKey } from "./verified-key";

const copy = defineMessages({
  en: {
    title: "Live voice",
    explain:
      "Talk with a separate AI assistant for up to 5 minutes. It has no chat history or tools. Starting shares your microphone audio with LiveKit Cloud and Google Gemini for processing. Leaving this tab ends the call.",
    consent: "Share microphone and start",
    close: "Close",
    checking: "Checking voice availability…",
    unavailable: "Live voice isn’t available here. Continue in chat.",
    joining: "Connecting to the assistant… Allow microphone access when asked.",
    listening: "Microphone on",
    muted: "Microphone muted",
    mute: "Mute",
    unmute: "Unmute",
    stop: "End call",
    play: "Enable sound",
    mine: "You",
    assistant: "AI assistant",
    denied: "Couldn’t use the microphone. Check device permissions before trying again.",
    ending: "Microphone off. Ending the call…",
    unconfirmed: "Your microphone is off. We couldn’t confirm the room closed. Wait up to 5 minutes before starting another call.",
    ended: "Call ended.",
    expired: "Time’s up. Start a new call to continue.",
    failed: "Call interrupted. Your microphone is off. Check your connection before starting another call.",
    interrupted: "Call interrupted. Your microphone is off.",
  },
  vi: {
    title: "Trò chuyện thoại",
    explain:
      "Trò chuyện tối đa 5 phút với trợ lý AI riêng, không có lịch sử trò chuyện hay công cụ. Khi bắt đầu, bạn chia sẻ âm thanh từ micrô với LiveKit Cloud và Google Gemini để xử lý. Rời thẻ này sẽ kết thúc cuộc gọi.",
    consent: "Chia sẻ micrô và bắt đầu",
    close: "Đóng",
    checking: "Đang kiểm tra tính năng thoại…",
    unavailable: "Chưa thể gọi trực tiếp tại đây. Hãy tiếp tục nhắn tin.",
    joining: "Đang kết nối với trợ lý… Hãy cho phép dùng micrô khi được hỏi.",
    listening: "Micrô đang bật",
    muted: "Micrô đã tắt",
    mute: "Tắt micrô",
    unmute: "Bật micrô",
    stop: "Kết thúc cuộc gọi",
    play: "Bật âm thanh",
    mine: "Bạn",
    assistant: "Trợ lý AI",
    denied: "Không dùng được micrô. Hãy kiểm tra quyền truy cập trước khi thử lại.",
    ending: "Micrô đã tắt. Đang kết thúc cuộc gọi…",
    unconfirmed: "Micrô đã tắt. Chưa xác nhận được phòng đã đóng. Hãy đợi tối đa 5 phút trước khi gọi lại.",
    ended: "Cuộc gọi đã kết thúc.",
    expired: "Đã hết giờ. Hãy gọi lại để tiếp tục.",
    failed: "Cuộc gọi bị gián đoạn. Micrô đã tắt. Hãy kiểm tra kết nối trước khi gọi lại.",
    interrupted: "Cuộc gọi bị gián đoạn. Micrô đã tắt.",
  },
});

type Target = { agentId: string; sessionKey: string };
export function LiveVoice({ target, compact }: { target: Target; compact?: boolean }) {
  const { demo, transport } = useRuntime();
  const connected = useConnectionState() === "connected";
  const verified = useVerifiedKey(JSON.stringify(["live", target.agentId, target.sessionKey]));
  if (demo || !verified || !connected || transport.kind === "fixture") return null;
  return <Launcher key={verified} target={target} compact={compact} />;
}

function Launcher({ target, compact }: { target: Target; compact?: boolean }) {
  const t = useT(copy);
  const [open, setOpen] = useState(false);
  const close = useCallback(() => setOpen(false), []);
  return (
    <>
      <button
        type="button"
        className={compact ? "btn-g" : "btn btn-sm"}
        title={t("title")}
        aria-label={t("title")}
        aria-haspopup="dialog"
        onClick={() => setOpen(true)}
      >
        <Icon name="audio" size={16} />
        {!compact && t("title")}
      </button>
      {open && <CallDialog target={target} close={close} />}
    </>
  );
}

function CallDialog({ target, close }: { target: Target; close: () => void }) {
  const t = useT(copy);
  const { transport } = useRuntime();
  const certificate = useCertificateCopy();
  const refused = useCertificateWarning() !== null;
  const [ready, setReady] = useState<boolean>();
  const [state, setState] = useState<LiveState>();
  const audio = useRef<HTMLAudioElement>(null);
  const call = useRef<ReturnType<typeof joinLive> | null>(null);
  useLayoutEffect(() => {
    let active = true;
    const deadline = setTimeout(() => {
      if (active) setReady(false);
      active = false;
    }, 10000);
    const leave = () => {
      call.current?.end();
      close();
    };
    const visibility = () => {
      if (document.hidden) leave();
    };
    const off = onSignOut(leave);
    document.addEventListener("visibilitychange", visibility);
    window.addEventListener("pagehide", leave);
    window.addEventListener("offline", leave);
    const capable =
      window.isSecureContext && typeof navigator.mediaDevices?.getUserMedia === "function" && typeof RTCPeerConnection !== "undefined";
    if (capable)
      void transport.request<{ enabled: boolean }>("live.status", {}).then(
        (result) => {
          clearTimeout(deadline);
          if (active) setReady(result.enabled === true);
        },
        () => {
          clearTimeout(deadline);
          if (active) setReady(false);
        },
      );
    else setReady(false);
    return () => {
      active = false;
      clearTimeout(deadline);
      off();
      document.removeEventListener("visibilitychange", visibility);
      window.removeEventListener("pagehide", leave);
      window.removeEventListener("offline", leave);
      call.current?.end();
    };
  }, [transport, close]);
  function start() {
    if (!ready || document.hidden || !audio.current || call.current || transport.state() !== "connected") return;
    setState({ phase: "joining" });
    call.current = joinLive({
      transport,
      audio: audio.current,
      update: setState,
      target: { consent: true, processor: "gemini-live", agent_id: target.agentId, session_key: target.sessionKey },
    });
  }
  const active = state?.phase === "listening" || state?.phase === "joining";
  const status = () => {
    if (!state) return t(ready === undefined ? "checking" : ready ? "explain" : "unavailable");
    if (state.muted) return t("muted");
    // The microphone is still said to be off: only the advice about the connection gives way.
    if (state.phase === "failed" && refused) return `${t("interrupted")} ${certificate.body(t("failed"))}`;
    return t(state.phase);
  };
  const end = () => {
    if (active) call.current?.end();
    else close();
  };
  return (
    <Dialog open title={t("title")} onClose={end}>
      <h2 className="h2">{t("title")}</h2>
      {/* biome-ignore lint/a11y/useMediaCaption: live captions are rendered from transcription events below */}
      <audio ref={audio} hidden />
      <p role="status">{status()}</p>
      {state?.caption && (
        <p dir="auto" style={{ overflowWrap: "anywhere" }}>
          <strong>{t(state.caption.mine ? "mine" : "assistant")} </strong>
          {state.caption.text}
        </p>
      )}
      <div className="row wrap" style={{ gap: 8 }}>
        {ready && !state && <Button onClick={start}>{t("consent")}</Button>}
        {state?.phase === "listening" && <Button onClick={() => call.current?.toggle()}>{t(state.muted ? "unmute" : "mute")}</Button>}
        {state?.blocked && <Button onClick={() => call.current?.play()}>{t("play")}</Button>}
        <Button onClick={end}>{t(active ? "stop" : "close")}</Button>
      </div>
    </Dialog>
  );
}
