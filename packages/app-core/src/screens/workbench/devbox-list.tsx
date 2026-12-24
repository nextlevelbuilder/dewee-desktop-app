import { DEVBOX_TASKS_MAX, type Devbox, type DevboxTask, relayCodeOf } from "@dewee/core";
import { Chip, Skeleton, StateNotice } from "@dewee/ui";
import { type ComponentProps, type ReactNode, useId, useState } from "react";
import { Link, useLocation } from "react-router";
import { LoadError } from "../../features/agents/ui";
import { formatRelative } from "../../features/sharing/format";
import { useAvailability, useLocale, useT } from "../../runtime";
import { ReadRetry } from "../../shared/retry-action";
import { isolatedName } from "../../shell/isolated-name";
import { shellMessages } from "../../shell/messages";
import { devboxControlMessages } from "./devbox-control-messages";
import { DevboxControls, KeepFocus } from "./devbox-controls";
import { devboxMessages } from "./devbox-messages";
import { type DevboxControl, useDevboxControl } from "./use-devbox-control";
import { useDevboxOwner, useDevboxTasks } from "./use-devboxes";

type Tone = ComponentProps<typeof Chip>["tone"];

/** The states this version has words for. A server may add one, which is shown by its own name. */
const BOX_TONE = {
  unprovisioned: "neutral",
  provisioning: "accent",
  ready: "ok",
  sleeping: "neutral",
  stopped: "neutral",
  failed: "bad",
} as const satisfies Record<string, Tone>;
const TASK_TONE = {
  queued: "neutral",
  running: "accent",
  succeeded: "ok",
  failed: "bad",
  cancelled: "neutral",
  interrupted: "warn",
} as const satisfies Record<string, Tone>;
const PRESETS = { small: true, medium: true, large: true, xlarge: true } as const;
const RUNTIMES = { claude: "Claude", codex: "Codex", pi: "Pi" } as const;

/** Whether `value` is one of `known`'s own keys, so a value such as `constructor` is not. */
const isKnown = <T extends object>(known: T, value: string): value is Extract<keyof T, string> => Object.hasOwn(known, value);

function BoxState({ state }: { state: string }) {
  const t = useT(devboxMessages);
  if (!isKnown(BOX_TONE, state)) return <Chip tone="neutral">{t("stateUnknown", { state })}</Chip>;
  return <Chip tone={BOX_TONE[state]}>{t(`state.${state}`)}</Chip>;
}

function TaskState({ state }: { state: string }) {
  const t = useT(devboxMessages);
  if (!isKnown(TASK_TONE, state)) return <Chip tone="neutral">{t("stateUnknown", { state })}</Chip>;
  return <Chip tone={TASK_TONE[state]}>{t(`task.${state}`)}</Chip>;
}

function BoxSize({ preset }: { preset: string }) {
  const t = useT(devboxMessages);
  return <span className="small muted">{t("size", { size: isKnown(PRESETS, preset) ? t(`preset.${preset}`) : preset })}</span>;
}

/** A box's name set apart, so a right-to-left one does not reorder the words beside it. */
function BoxName({ name }: { name: string }) {
  const t = useT(devboxMessages);
  const shown = name.trim();
  return shown ? <bdi>{shown}</bdi> : t("unnamed");
}

/**
 * Why a read shows nothing. A sign-in that does not cover DevBoxes offers to sign in again, and a
 * workspace that is not active says so: the shared notice would call both a missing permission.
 */
function Failed({ error, busy, retry, notFoundBody }: { error: unknown; busy: boolean; retry: () => void; notFoundBody?: string }) {
  const ts = useT(shellMessages);
  const { pathname, search, hash } = useLocation();
  const code = relayCodeOf(error);
  if (code === "workspace_inactive") {
    return (
      <StateNotice
        title={ts("capInactiveTitle")}
        body={ts("capInactiveBody")}
        action={
          <Link className="btn" to="/">
            {ts("backHome")}
          </Link>
        }
      />
    );
  }
  if (code !== "scope_required") return <LoadError error={error} busy={busy} onRetry={retry} notFoundBody={notFoundBody} />;
  return (
    <StateNotice
      title={ts("capScopeTitle")}
      body={ts("capScopeBody")}
      action={
        <Link className="btn-p" to="/login" state={{ from: `${pathname}${search}${hash}` }}>
          {ts("signInAgain")}
        </Link>
      }
    />
  );
}

/** What was read stays after a passing failure, with a note and a retry. */
function Stale({ text, error, busy, retry }: { text: string; error: unknown; busy: boolean; retry: () => void }) {
  return (
    <div className="row wrap small muted" role="status">
      <span className="grow">{text}</span>
      <ReadRetry error={error} busy={busy} onRetry={retry} className="btn btn-sm" />
    </div>
  );
}

function Loading({ label, lines }: { label: string; lines: number }) {
  return (
    <div role="status" aria-label={label}>
      <Skeleton lines={lines} />
    </div>
  );
}

function When({ label, at, now }: { label: string; at: Date; now: Date }) {
  const locale = useLocale();
  return (
    <span>
      {label}{" "}
      <time dateTime={at.toISOString()} title={at.toLocaleString(locale === "vi" ? "vi-VN" : "en-GB")}>
        {formatRelative(at, now, locale)}
      </time>
    </span>
  );
}

function TaskRow({ task, now }: { task: DevboxTask; now: Date }) {
  const t = useT(devboxMessages);
  return (
    <li className="card pad col" style={{ gap: 6 }}>
      <div className="row wrap">
        <b className="grow">{isKnown(RUNTIMES, task.runtime) ? RUNTIMES[task.runtime] : task.runtime}</b>
        <TaskState state={task.state} />
      </div>
      <div className="row wrap small muted" style={{ gap: "2px 14px" }}>
        <When label={t("added")} at={task.createdAt} now={now} />
        {task.startedAt && <When label={t("started")} at={task.startedAt} now={now} />}
        {task.finishedAt && <When label={t("finished")} at={task.finishedAt} now={now} />}
        {!task.startedAt && !task.finishedAt && <span>{t("notStarted")}</span>}
      </div>
    </li>
  );
}

function Tasks({ devboxId }: { devboxId: string }) {
  const t = useT(devboxMessages);
  const headingId = useId();
  const tasks = useDevboxTasks(devboxId);
  let body: ReactNode;
  if (tasks.failed) body = <Failed {...tasks} notFoundBody={t("tasksGone")} />;
  else if (!tasks.data) body = <Loading label={t("loadingTasks")} lines={4} />;
  else {
    body = (
      <>
        {tasks.stale && <Stale text={t("tasksStale")} {...tasks} />}
        {tasks.data.length === 0 ? (
          <StateNotice title={t("tasksEmptyTitle")} body={t("tasksEmptyBody")} />
        ) : (
          <ul aria-labelledby={headingId} className="col" style={{ listStyle: "none", margin: 0, padding: 0, gap: 10 }}>
            {tasks.data.map((task) => (
              <TaskRow key={task.id} task={task} now={tasks.readAt} />
            ))}
          </ul>
        )}
        {tasks.data.length === DEVBOX_TASKS_MAX && <div className="small muted">{t("tasksLimit", { n: DEVBOX_TASKS_MAX })}</div>}
      </>
    );
  }
  return (
    <section className="col" style={{ gap: 10 }} aria-labelledby={headingId}>
      <h3 id={headingId} className="eyebrow" style={{ margin: 0 }}>
        {t("tasks")}
      </h3>
      {body}
    </section>
  );
}

function BoxDetail({ box, control }: { box: Devbox; control: DevboxControl }) {
  const t = useT(devboxMessages);
  return (
    <>
      <KeepFocus key={box.id} labelledBy="devbox-name">
        <div className="row wrap">
          <h2 id="devbox-name" className="h2 grow" style={{ margin: 0, overflowWrap: "anywhere" }}>
            <BoxName name={box.name} />
          </h2>
          <BoxState state={box.state} />
        </div>
        <div>{isKnown(BOX_TONE, box.state) ? t(`about.${box.state}`) : t("aboutUnknown")}</div>
        <BoxSize preset={box.preset} />
        <DevboxControls box={box} control={control} />
      </KeepFocus>
      <Tasks devboxId={box.id} />
    </>
  );
}

interface PickerProps {
  boxes: Devbox[];
  chosen: string | null;
  /** The boxes that wait for the person's decision while another one is shown. */
  undecided: readonly Devbox[];
  onChoose: (id: string) => void;
}

function BoxPicker({ boxes, chosen, undecided, onChoose }: PickerProps) {
  const t = useT(devboxMessages);
  const tc = useT(devboxControlMessages);
  return (
    <nav className="side ak-side ak-w280" aria-label={t("choose")}>
      <ul style={{ listStyle: "none", margin: 0, padding: 0 }}>
        {boxes.map((box) => {
          const on = box.id === chosen;
          return (
            <li key={box.id}>
              <button
                type="button"
                className={on ? "list-i ak-pick on" : "list-i ak-pick"}
                aria-current={on || undefined}
                onClick={() => onChoose(box.id)}
              >
                <span className="grow" style={{ minWidth: "9ch", overflowWrap: "anywhere" }}>
                  <BoxName name={box.name} />
                </span>{" "}
                <BoxState state={box.state} />
                {undecided.includes(box) && (
                  <>
                    {" "}
                    <Chip tone="warn">{tc("decide")}</Chip>
                  </>
                )}
              </button>
            </li>
          );
        })}
      </ul>
    </nav>
  );
}

function DevboxList() {
  const t = useT(devboxMessages);
  const tc = useT(devboxControlMessages);
  const controllable = useAvailability("devbox-control") === "live";
  const control = useDevboxControl();
  const { list } = control;
  const boxes = list.data?.devboxes ?? [];
  // The first box is kept as the choice once shown, so a refresh that reorders the list or drops
  // the box never swaps another one in without a word.
  const [chosen, setChosen] = useState<string | null>(null);
  if (chosen === null && boxes[0]) setChosen(boxes[0].id);
  const box = boxes.find((b) => b.id === chosen);
  // Asked only on the box itself, never over another one, so the list says where a decision waits.
  const undecided = controllable ? boxes.filter((b) => b.id !== chosen && control.of(b.id).confirm) : [];
  let body: ReactNode;
  if (list.failed) body = <Failed {...list} />;
  else if (!list.data) body = <Loading label={t("loading")} lines={5} />;
  else {
    body = (
      <>
        {list.stale && <Stale text={t("stale")} {...list} />}
        {list.data.truncated && (
          <div className="small muted" role="status">
            {boxes.length > 0 ? t("truncated", { n: boxes.length }) : t("truncatedEmpty")}
          </div>
        )}
        {box ? (
          <BoxDetail box={box} control={control} />
        ) : boxes.length > 0 ? (
          <StateNotice title={t("goneTitle")} body={t("goneBody")} />
        ) : (
          !list.data.truncated && <StateNotice title={t("emptyTitle")} body={t("emptyBody")} />
        )}
      </>
    );
  }
  return (
    <main className="main ak-screen">
      {(boxes.length > 1 || (boxes.length === 1 && !box)) && (
        <BoxPicker boxes={boxes} chosen={chosen} undecided={undecided} onChoose={setChosen} />
      )}
      {/* Always there, so a screen reader hears what is put into it. */}
      <div role="status" className="sr">
        {undecided.map((b) => tc("decideAbout", { name: isolatedName(b.name.trim() || t("unnamed")) })).join(" ")}
      </div>
      <div className="ak-page">
        <div>
          <div className="eyebrow">{t("eyebrow")}</div>
          <h1 className="h1" style={{ marginTop: 6 }}>
            {t("title")}
          </h1>
          <div className="sub">{t("intro")}</div>
        </div>
        <div className="tile-band thin" aria-hidden="true" />
        {body}
      </div>
    </main>
  );
}

/**
 * The Workbench on a server that serves DevBoxes: the boxes this person may read, one of them with
 * its state and recent tasks. Waking, putting to sleep and stopping one are offered where the server
 * and the sign-in cover them; there is no terminal. The choice and any action belong to one
 * workspace and account and start over when either changes.
 */
export function LiveDevboxes() {
  return <DevboxList key={useDevboxOwner().join(" ")} />;
}
