import type { Devbox, DevboxAction } from "@dewee/core";
import { Button, Chip } from "@dewee/ui";
import { Component, type ComponentProps, createRef, type ReactNode, useCallback, useId, useRef } from "react";
import { ConfirmDialog } from "../../features/start/confirm-dialog";
import { useAvailability, useT } from "../../runtime";
import { isolatedName } from "../../shell/isolated-name";
import { devboxControlMessages } from "./devbox-control-messages";
import { devboxMessages } from "./devbox-messages";
import { type ControlNote, type DevboxControl, movedOn, type NoteKind } from "./use-devbox-control";

/** A button's words: turning on a stopped box reads "Start", a sleeping one "Wake". */
type Word = DevboxAction | "start";
interface Offer {
  action: DevboxAction;
  word: Word;
}

const OFFERS: ReadonlyMap<string, readonly Offer[]> = new Map([
  ["sleeping", [{ action: "wake", word: "wake" }]],
  ["stopped", [{ action: "wake", word: "start" }]],
  [
    "ready",
    [
      { action: "sleep", word: "sleep" },
      { action: "stop", word: "stop" },
    ],
  ],
] as const);

const TONE: Record<NoteKind, ComponentProps<typeof Chip>["tone"]> = {
  on: "ok",
  asleep: "ok",
  off: "ok",
  taken: "neutral",
  starting: "accent",
  slow: "warn",
  startFailed: "bad",
  kept: "neutral",
  changed: "warn",
  busy: "warn",
  capacity: "warn",
  unavailable: "warn",
  unknown: "warn",
  notRepeated: "warn",
  notDone: "warn",
  notSent: "warn",
  certificate: "bad",
  limited: "warn",
  signedOut: "warn",
  denied: "bad",
  gone: "bad",
  refused: "bad",
};

/**
 * Keeps keyboard focus in the card when the button that had it goes away with a new state: it moves
 * to the card's heading instead of falling back to the page.
 */
export class KeepFocus extends Component<{ labelledBy: string; children: ReactNode }> {
  private readonly root = createRef<HTMLElement>();

  override getSnapshotBeforeUpdate(): boolean {
    return this.root.current?.contains(document.activeElement) ?? false;
  }

  override componentDidUpdate(_props: unknown, _state: unknown, had: boolean) {
    const root = this.root.current;
    if (!had || !root || root.contains(document.activeElement)) return;
    const heading = document.getElementById(this.props.labelledBy);
    if (!heading) return;
    heading.tabIndex = -1;
    heading.focus();
  }

  override render() {
    return (
      <section ref={this.root} className="card pad col" style={{ gap: 8 }} aria-labelledby={this.props.labelledBy}>
        {this.props.children}
      </section>
    );
  }
}

function Note({ note, reread }: { note: ControlNote; reread: "reading" | "failed" | "done" | null }) {
  const t = useT(devboxControlMessages);
  return (
    <>
      <span>
        <Chip tone={TONE[note.kind]}>{t(`note.${note.kind}.title`)}</Chip>
      </span>
      <p className="s13" style={{ margin: 0 }}>
        {t(`note.${note.kind}.body`)}
        {note.checksWaiting && ` ${t("checksWaiting")}`}
        {reread === "reading" && ` ${t("reading")}`}
        {reread === "failed" && ` ${t("readFailed")}`}
        {reread === "done" && (note.kind === "unknown" || note.kind === "changed") && ` ${t("readAgain")}`}
      </p>
    </>
  );
}

/**
 * Waking a box, putting it to sleep and stopping it, for a person whose sign-in and server allow it.
 * A box that is starting, failed or in a state this version does not know gets no button. A button
 * that is waiting stays focusable, so focus is not lost under a keyboard.
 */
export function DevboxControls({ box, control }: { box: Devbox; control: DevboxControl }) {
  const live = useAvailability("devbox-control") === "live";
  const t = useT(devboxControlMessages);
  const tb = useT(devboxMessages);
  const id = useId();
  const { sending, confirm, note } = control.of(box.id);
  const keep = useRef(() => {});
  keep.current = () => control.keep(box.id);
  const onKeep = useCallback(() => keep.current(), []);
  if (!live) return null;

  const allowed = box.canControl === true && box.revision !== undefined;
  // While an answer is out, the buttons stay the ones that were pressed.
  const held = sending ?? confirm;
  const offers = (held || allowed) && OFFERS.get(held?.state ?? box.state);
  const waiting = control.waiting(box.id);
  const inert = Boolean(held) || waiting;
  const sent = sending && OFFERS.get(sending.state)?.find((o) => o.action === sending.action)?.word;
  const shown = note && (waiting || !movedOn(note, box)) ? note : undefined;
  const name = isolatedName(box.name.trim() || tb("unnamed"));
  return (
    <>
      {offers && (
        <section className="col" style={{ gap: 10, marginTop: 6 }} aria-labelledby={`${id}-title`}>
          <h3 id={`${id}-title`} className="eyebrow" style={{ margin: 0 }}>
            {t("controls")}
          </h3>
          {offers.map(({ action, word }) => (
            <div key={word} className="row wrap" style={{ gap: "6px 14px" }}>
              <Button
                variant={action === "wake" ? "primary" : "secondary"}
                aria-disabled={inert || undefined}
                aria-describedby={`${id}-${word}`}
                onClick={() => {
                  if (!inert) control.press(box, action);
                }}
              >
                {t(word)}
              </Button>
              <span id={`${id}-${word}`} className="small muted grow" style={{ flexBasis: "22ch" }}>
                {t(`about.${word}`)}
              </span>
            </div>
          ))}
        </section>
      )}
      {/* Always there, so a screen reader hears what is put into it. */}
      <div role="status" className="col" style={{ gap: 6 }}>
        {sent && (
          <>
            <span>
              <Chip tone="accent">{t(`sending.${sent}`)}</Chip>
            </span>
            <p className="s13" style={{ margin: 0 }}>
              {t("sendingWait")}
            </p>
          </>
        )}
        {shown && <Note note={shown} reread={waiting ? (control.list.stale ? "failed" : "reading") : "done"} />}
      </div>
      {confirm && (
        <ConfirmDialog
          open
          destructive
          title={t(`confirm.${confirm.action}.title`, { name })}
          body={t(`confirm.${confirm.action}.body`)}
          cancelLabel={t("confirm.no")}
          confirmLabel={t(`confirm.${confirm.action}.yes`)}
          onCancel={onKeep}
          onConfirm={() => control.confirm(box.id)}
        />
      )}
    </>
  );
}
