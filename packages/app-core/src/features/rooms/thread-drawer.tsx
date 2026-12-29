import { Button, Icon } from "@dewee/ui";
import { useCallback, useEffect, useState } from "react";
import { useT } from "../../runtime";
import { isComposingKey } from "../../shared/composing-key";
import { RoomComposer } from "./composer";
import type { Feed } from "./feed";
import { collab } from "./messages";
import { quoteOf } from "./quote";
import { Timeline } from "./timeline";
import type { Directory } from "./wire";

/** One thread beside the room, with a composer of its own that answers into it. */
export function ThreadDrawer({
  root,
  feed,
  directory,
  name,
  paging,
  request,
  failed,
  online,
  send,
  visible,
  close,
}: {
  root: string;
  feed: Feed;
  directory: Directory;
  name: string;
  paging?: boolean;
  request: (action?: "seen" | "older" | "sync" | "reset") => void;
  failed: boolean;
  online: boolean;
  /** This person may post in the room. */
  send: boolean;
  visible: boolean;
  close: () => void;
}) {
  const t = useT(collab);
  const [reply, setReply] = useState("");
  const [quoted, setQuoted] = useState("");
  const cancel = useCallback(() => setReply(""), []);
  const onQuoted = useCallback(() => setQuoted(""), []);
  const first = feed.messages.find((m) => m.id === root);
  const chosen = feed.messages.find((m) => m.id === reply && m.canReply);
  const parent = chosen ?? (first?.canReply ? first : undefined);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented || isComposingKey(e) || document.querySelector('[aria-modal="true"]')) return;
      close();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [close]);
  return (
    <aside className="cv-panel nr-thread" aria-label={t("thread")}>
      <header className="row cv-head">
        <h2 className="grow nr-truncate">{t("thread")}</h2>
        <Button small variant="ghost" aria-label={t("closeThread")} onClick={close}>
          <Icon name="close" size={14} />
        </Button>
      </header>
      <Timeline
        root={root}
        feed={feed}
        directory={directory}
        label={t("thread")}
        paging={paging}
        request={request}
        failed={failed}
        visible={visible}
        reply={send ? (m) => setReply(m.id) : undefined}
        quote={
          send
            ? (m, words) => {
                setReply(m.id);
                setQuoted(quoteOf(words));
              }
            : undefined
        }
      />
      {send && parent ? (
        <RoomComposer
          key={feed.room.epoch}
          thread={root}
          feed={feed}
          directory={directory}
          name={name}
          offline={!online || failed}
          replyId={chosen?.id ?? root}
          reply={parent}
          restore={setReply}
          quoted={quoted}
          onQuoted={onQuoted}
          cancel={cancel}
          refresh={request}
        />
      ) : (
        <div className="cv-composer small muted">{t(send ? "missingParent" : "readOnly")}</div>
      )}
    </aside>
  );
}
