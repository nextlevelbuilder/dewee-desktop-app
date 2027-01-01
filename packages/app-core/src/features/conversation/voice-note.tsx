import { defineMessages, MAX_MEDIA_BYTES } from "@dewee/core";
import { Button, Dialog } from "@dewee/ui";
import { useCallback, useLayoutEffect, useRef, useState } from "react";
import { useConnectionState, useT } from "../../runtime";
import { LocalPlayer } from "./local-player";
import { onSignOut } from "./verified-key";

const copy = defineMessages({
  en: {
    title: "Voice note",
    explain:
      "Record up to 2 minutes on this device. Switching tabs while recording discards the note. Review before uploading. Live calls are unavailable here.",
    start: "Start recording",
    stop: "Stop recording",
    recording: "Recording",
    waiting: "Allow microphone access to record.",
    saving: "Preparing preview…",
    upload: "Upload and attach",
    review: "Add a message after uploading to send this note.",
    cancel: "Cancel",
    discard: "Discard",
    unavailable: "This device can’t record here. Attach an audio file instead.",
    denied: "Microphone unavailable. Check permissions or attach an audio file.",
    lost: "Recording interrupted. Check your microphone and try again.",
  },
  vi: {
    title: "Tin nhắn thoại",
    explain:
      "Ghi âm tối đa 2 phút trên thiết bị này. Chuyển thẻ khi đang ghi sẽ hủy bản ghi. Nghe lại trước khi tải lên. Hiện chưa thể gọi trực tiếp tại đây.",
    start: "Bắt đầu ghi âm",
    stop: "Dừng ghi âm",
    recording: "Đang ghi âm",
    waiting: "Cho phép dùng micrô để ghi âm.",
    saving: "Đang chuẩn bị bản ghi…",
    upload: "Tải lên và đính kèm",
    review: "Sau khi tải lên, hãy nhập thêm lời nhắn để gửi bản ghi.",
    cancel: "Hủy",
    discard: "Bỏ bản ghi",
    unavailable: "Thiết bị này không thể ghi âm tại đây. Hãy đính kèm tệp âm thanh.",
    denied: "Không dùng được micrô. Hãy kiểm tra quyền truy cập hoặc đính kèm tệp âm thanh.",
    lost: "Ghi âm bị gián đoạn. Hãy kiểm tra micrô và thử lại.",
  },
});
const formats = [
  ["audio/webm;codecs=opus", "webm"],
  ["audio/mp4", "m4a"],
  ["audio/ogg;codecs=opus", "ogg"],
] as const;
function supported() {
  if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === "undefined" || !MediaRecorder.isTypeSupported) return;
  return formats.find(([mime]) => MediaRecorder.isTypeSupported(mime));
}

export function VoiceNote({ attach }: { attach: (file: File) => void }) {
  const connected = useConnectionState() === "connected";
  const [open, setOpen] = useState(false);
  const close = useCallback(() => setOpen(false), []);
  const t = useT(copy);
  useLayoutEffect(() => {
    if (!connected) setOpen(false);
  }, [connected]);
  return (
    <>
      <button type="button" className="chip chip-n" aria-haspopup="dialog" disabled={!connected} onClick={() => setOpen(true)}>
        {t("title")}
      </button>
      {connected && open && <Recorder attach={attach} close={close} />}
    </>
  );
}

type Phase = "idle" | "waiting" | "recording" | "saving" | "denied" | "lost" | File;

function Recorder({ attach, close }: { attach: (file: File) => void; close: () => void }) {
  const t = useT(copy);
  const format = supported();
  const [phase, setPhase] = useState<Phase>("idle");
  const [seconds, setSeconds] = useState(0);
  const current = useRef<AbortController | null>(null);
  const stop = useRef<() => void>(() => {});
  const cancel = () => {
    current.current?.abort();
    close();
  };
  useLayoutEffect(() => {
    const leave = () => {
      current.current?.abort();
      close();
    };
    const hide = () => {
      if (document.hidden && !current.current?.signal.aborted) leave();
    };
    const unsubscribe = onSignOut(leave);
    document.addEventListener("visibilitychange", hide);
    window.addEventListener("pagehide", leave);
    window.addEventListener("offline", leave);
    return () => {
      unsubscribe();
      document.removeEventListener("visibilitychange", hide);
      window.removeEventListener("pagehide", leave);
      window.removeEventListener("offline", leave);
      current.current?.abort();
    };
  }, [close]);
  async function start() {
    if (!format || document.hidden || current.current) return;
    const [mime, ext] = format;
    const attempt = new AbortController();
    current.current = attempt;
    const { signal } = attempt;
    const fail = (error: "denied" | "lost") => {
      if (signal.aborted) return;
      attempt.abort();
      current.current = null;
      setPhase(error);
    };
    setPhase("waiting");
    const timeout = setTimeout(() => fail("denied"), 30000);
    signal.addEventListener("abort", () => clearTimeout(timeout));
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
      clearTimeout(timeout);
      const release = () => {
        for (const track of stream.getTracks()) track.stop();
      };
      if (signal.aborted) {
        release();
        return;
      }
      signal.addEventListener("abort", release);
      const recorder = new MediaRecorder(stream, { mimeType: mime, audioBitsPerSecond: 64000 });
      const chunks: Blob[] = [];
      let size = 0;
      let finishing = false;
      const started = Date.now();
      const tick = setInterval(() => setSeconds(Math.floor((Date.now() - started) / 1000)), 1000);
      const limit = setTimeout(() => finish(), 120000);
      const clear = () => {
        clearInterval(tick);
        clearTimeout(limit);
      };
      signal.addEventListener("abort", () => {
        clear();
        chunks.length = 0;
        if (recorder.state !== "inactive") recorder.stop();
      });
      function finish() {
        if (signal.aborted || finishing) return;
        finishing = true;
        clear();
        setPhase("saving");
        try {
          recorder.stop();
          release();
          const deadline = setTimeout(() => fail("lost"), 5000);
          signal.addEventListener("abort", () => clearTimeout(deadline));
        } catch {
          fail("lost");
        }
      }
      stop.current = finish;
      for (const track of stream.getTracks())
        track.addEventListener("ended", () => {
          if (!finishing) fail("lost");
        });
      recorder.onerror = () => fail("lost");
      recorder.ondataavailable = ({ data }) => {
        if (signal.aborted) return;
        size += data.size;
        if (size > MAX_MEDIA_BYTES) fail("lost");
        else if (data.size) chunks.push(data);
      };
      recorder.onstop = () => {
        if (signal.aborted) return;
        if (!finishing || !size) return fail("lost");
        const note = new File(chunks, `voice-${started}.${ext}`, { type: mime.split(";")[0] });
        attempt.abort();
        setPhase(note);
      };
      recorder.start(1000);
      setSeconds(0);
      setPhase("recording");
    } catch {
      fail("denied");
    }
  }
  const note = typeof phase === "object" ? phase : null;
  return (
    <Dialog open title={t("title")} onClose={cancel}>
      <h2>{t("title")}</h2>
      <p>{!format ? t("unavailable") : note ? t("review") : t("explain")}</p>
      <div role="status">
        {phase === "recording" ? (
          <strong>
            {t("recording")} ·{" "}
            <span role="timer">
              {Math.floor(seconds / 60)}:{String(seconds % 60).padStart(2, "0")}
            </span>
          </strong>
        ) : typeof phase === "string" && phase !== "idle" ? (
          t(phase)
        ) : null}
      </div>
      {note && <LocalPlayer blob={note} name={note.name} />}
      <div className="row wrap" style={{ gap: 8, marginTop: 12 }}>
        <Button onClick={cancel}>{t(note ? "discard" : "cancel")}</Button>
        {format && (phase === "idle" || phase === "denied" || phase === "lost") && <Button onClick={start}>{t("start")}</Button>}
        {phase === "recording" && <Button onClick={() => stop.current()}>{t("stop")}</Button>}
        {note && (
          <Button
            onClick={() => {
              attach(note);
              cancel();
            }}
          >
            {t("upload")}
          </Button>
        )}
      </div>
    </Dialog>
  );
}
