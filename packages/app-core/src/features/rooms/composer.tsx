import { Button, Icon } from "@dewee/ui";
import { useEffect, useRef, useState } from "react";
import { useAvailability, useT } from "../../runtime";
import { isComposingKey } from "../../shared/composing-key";
import { writeDraft } from "../conversation/drafts";
import { LeaveGuard } from "../conversation/leave-guard";
import { useConversationScope } from "../conversation/scope";
import type { Feed } from "./feed";
import { collab } from "./messages";
import { Picker } from "./participants";
import { useRoomSend } from "./use-room-send";
import type { Directory, RoomMessage } from "./wire";

interface Props {
  feed: Feed;
  directory: Directory;
  name: string;
  offline: boolean;
  reply?: RoomMessage;
  cancel: () => void;
  refresh: (action?: "sync" | "reset") => void;
}

export function RoomComposer({ feed, directory, name, offline, reply, cancel, refresh }: Props) {
  const t = useT(collab);
  const agentsOn = useAvailability("room-agents") === "live";
  const [text, setText] = useState("");
  const [recipients, pick] = useState<string[]>([]);
  const [restricted, restrict] = useState(false);
  const { busy, conflict, uncertain, failed, wait, clear, submit, setFailed } = useRoomSend(feed, directory.self, setText, cancel, refresh);
  const input = useRef<HTMLTextAreaElement>(null);
  const draft = [useConversationScope(), "native", feed.room.id].join("/");
  useEffect(() => {
    // Register with the shared window-close warning, but never restore text without its intended audience.
    writeDraft(null, draft, text);
    return () => writeDraft(null, draft, "");
  }, [draft, text]);
  useEffect(() => {
    if (reply) input.current?.focus();
  }, [reply]);
  const direct = feed.room.kind === "dm";
  const options = feed.members.flatMap((m) => {
    const label = directory.people.get(m.id);
    return label && m.id !== directory.self ? [{ id: m.id, name: label }] : [];
  });
  const audienceValid =
    !restricted || (recipients.length > 0 && recipients.length <= 100 && recipients.every((id) => options.some((o) => o.id === id)));
  const ready = !offline && !conflict && !busy && !wait && !!text.trim() && audienceValid;
  function send() {
    if (!ready) return;
    void submit(text, restricted ? recipients : [], reply?.id).finally(() => input.current?.focus());
  }
  const locked = busy || !!uncertain;
  const names = recipients
    .map((id) => directory.people.get(id))
    .filter(Boolean)
    .join(", ");
  const hint = restricted ? (names ? t("privateTo", { names }) : t("only")) : t("say", { name });
  return (
    <form
      className="cv-composer nr-compose"
      onSubmit={(e) => {
        e.preventDefault();
        void send();
      }}
    >
      <LeaveGuard count={text ? 1 : 0} onDiscard={clear} />
      <div className="card pad col">
        {reply && (
          <div className="row small">
            <span className="nr-truncate grow">
              {t("responding", {
                name: directory.people.get(reply.user ?? "") ?? feed.agents.find((a) => a.id === reply.agent)?.name ?? t("system"),
              })}{" "}
              · {reply.body}
            </span>
            <Button small variant="ghost" aria-label={t("cancel")} disabled={locked} onClick={cancel}>
              <Icon name="close" size={14} />
            </Button>
          </div>
        )}
        {!direct && (
          <div className="row wrap nr-audience">
            <Button
              small
              variant={restricted ? "primary" : "secondary"}
              aria-expanded={restricted}
              disabled={locked}
              onClick={() => {
                restrict(!restricted);
                pick([]);
              }}
            >
              {t(restricted ? "private" : "public")}
            </Button>
            {!restricted &&
              agentsOn &&
              feed.agents.map((a) => (
                <Button
                  small
                  key={a.id}
                  variant="ghost"
                  disabled={locked}
                  onClick={() => {
                    setText((prev) => `${prev.trimEnd()}${prev.trim() ? " " : ""}@${a.id} `);
                    input.current?.focus();
                  }}
                >
                  @{a.name}
                </Button>
              ))}
          </div>
        )}
        {restricted && (
          <fieldset className="nr-options col" disabled={locked}>
            <Picker options={options} selected={recipients} onChange={pick} label={t("only")} />
            <span className="small muted">{t("privateHint")}</span>
          </fieldset>
        )}
        {restricted && names && <b className="small">{hint}</b>}
        <div className="row cv-write">
          <textarea
            className="input grow"
            ref={input}
            readOnly={locked}
            rows={2}
            maxLength={32768}
            aria-label={hint}
            placeholder={hint}
            value={text}
            onChange={(e) => {
              setText(e.target.value);
              setFailed(false);
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey && !isComposingKey(e.nativeEvent)) {
                e.preventDefault();
                if (!uncertain) void send();
              }
            }}
          />
          <button type="submit" className="btn-p" disabled={!ready}>
            {t(busy ? "sending" : uncertain ? "retry" : "send")}
          </button>
        </div>
        {failed && (
          <div className="small" role="alert">
            {t("messageError")}
          </div>
        )}
        {uncertain && !busy && (
          <div role="alert" className="row wrap small">
            {t(conflict ? "conflict" : "checking")}
            <Button small onClick={clear}>
              {t("dismiss")}
            </Button>
          </div>
        )}
      </div>
    </form>
  );
}
