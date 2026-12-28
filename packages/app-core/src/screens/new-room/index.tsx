import { Avatar, DemoBadge, Icon, StateNotice } from "@dewee/ui";
import { type FormEvent, useEffect, useId, useRef, useState } from "react";
import { Link, useNavigate } from "react-router";
import { useDemoRooms } from "../../features/conversation/demo-store";
import { ListFailure } from "../../features/conversation/room-sidebar";
import { useConversationSamples } from "../../features/conversation/samples";
import { goBack, SamplesNotice } from "../../features/conversation/ui-helpers";
import { useAgents } from "../../features/conversation/use-directory";
import { NativeRoomForm } from "../../features/rooms/new-room";
import { useAvailability, useRuntime, useT } from "../../runtime";
import { isComposingKey } from "../../shared/composing-key";
import { useRetryInPlace } from "../../shared/retry-action";
import { shellMessages } from "../../shell/messages";
import { useDock } from "../../shell/mini-app-dock";
import { newRoomMessages } from "./messages";
import { PeoplePicker } from "./people-picker";
import { type AgentMode, defaultAgent, normalizeRoomName, type RoomNameError, setAgentMode, validateRoomName } from "./room-form";

export default function NewRoomScreen() {
  const { demo } = useRuntime();
  const rooms = useAvailability("rooms");
  return !demo && rooms === "live" ? <NativeRoomForm /> : <PreviewRoom />;
}

function PreviewRoom() {
  const t = useT(newRoomMessages);
  const ts = useT(shellMessages);
  const { demo } = useRuntime();
  const navigate = useNavigate();
  const rooms = useDemoRooms();
  const { samples, status: samplesStatus } = useConversationSamples();
  const agentsQ = useAgents();
  // Try again keeps the notice and its button in place while the retry runs.
  const agentsShown = useRetryInPlace(agentsQ);
  const dockApps = useDock((s) => s.apps);
  const apps = dockApps.filter((a) => a.trust === "official").slice(0, 2);
  const [name, setName] = useState("");
  const [visibility, setVisibility] = useState<"private" | "workspace">("private");
  const [people, setPeople] = useState<string[]>([]);
  const [modes, setModes] = useState<Record<string, AgentMode>>({});
  const [error, setError] = useState<RoomNameError | null>(null);
  const [noAgent, setNoAgent] = useState(false);
  const nameRef = useRef<HTMLInputElement>(null);
  const ids = { name: useId(), err: useId(), hint: useId(), bridge: useId() };
  const close = () => goBack(navigate, "/chat");

  const ready = samplesStatus === "ready";
  useEffect(() => {
    if (ready) nameRef.current?.focus();
  }, [ready]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !e.defaultPrevented && !isComposingKey(e)) goBack(navigate, "/chat");
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [navigate]);

  if (!demo) {
    return (
      <main className="main" style={{ padding: 28 }}>
        <StateNotice
          title={t("unavailableTitle")}
          body={t("unavailableBody")}
          action={
            <Link className="btn" to="/chat">
              {t("openChat")}
            </Link>
          }
        />
      </main>
    );
  }

  if (!samples) {
    return (
      <main className="main cv-room">
        <SamplesNotice status={samplesStatus === "pending" ? "pending" : "error"} />
      </main>
    );
  }

  const agents = agentsQ.data ?? [];
  const submit = (e: FormEvent) => {
    e.preventDefault();
    const slug = normalizeRoomName(name);
    const err = validateRoomName(
      slug,
      rooms.rooms.map((r) => r.name),
    );
    setError(err);
    if (err) return nameRef.current?.focus();
    const order = agents.map((a) => a.id);
    const active = order.filter((id) => (modes[id] ?? "mention") !== "off");
    // A room needs one agent that answers; never pick one the user did not see or enable.
    const agentId = defaultAgent(order, modes);
    const agent = agents.find((a) => a.id === agentId);
    setNoAgent(!agent);
    if (!agent) return;
    rooms.add({
      id: slug,
      name: slug,
      sessionKey: `room:${slug}`,
      agentId: agent.id,
      agentName: agent.name,
      people: people.length + 1,
      agents: active.length,
      visibility,
    });
    navigate(`/chat/${encodeURIComponent(slug)}`, { replace: true });
  };
  const radio = (value: "private" | "workspace", label: string, hint: string) => (
    <label className="card pad grow row" style={visibility === value ? { border: "1.5px solid var(--accent)" } : undefined}>
      <input type="radio" name="visibility" checked={visibility === value} onChange={() => setVisibility(value)} />
      <span>
        <b>{label}</b>
        <span className="small muted" style={{ display: "block" }}>
          {hint}
        </span>
      </span>
    </label>
  );

  return (
    <main
      className="main"
      style={{ display: "flex", justifyContent: "center", alignItems: "flex-start", padding: "clamp(12px, 5vh, 48px) 16px" }}
    >
      <form
        className="card float"
        style={{ width: "100%", maxWidth: 640, overflow: "hidden" }}
        onSubmit={submit}
        noValidate
        aria-labelledby={`${ids.name}-title`}
      >
        <div className="row" style={{ padding: "18px 22px", borderBottom: "1px solid var(--rule)" }}>
          <h1 id={`${ids.name}-title`} className="h2 grow" style={{ margin: 0 }}>
            {t("title")}
          </h1>
          <DemoBadge label={ts("demo")} title={ts("demoTitle")} />
          <button type="button" className="btn-g" aria-label={t("close")} title={t("close")} onClick={close}>
            <Icon name="close" size={16} />
          </button>
        </div>
        <div className="col" style={{ padding: "20px 22px", gap: 16 }}>
          <label className="field" htmlFor={ids.name}>
            {t("name")}
            <input
              id={ids.name}
              ref={nameRef}
              className="input"
              value={name}
              placeholder={t("namePlaceholder")}
              aria-invalid={!!error}
              aria-describedby={error ? ids.err : ids.hint}
              onChange={(e) => {
                setName(e.target.value);
                if (error) setError(null);
              }}
            />
            {error ? (
              <span id={ids.err} className="small" role="alert" style={{ color: "var(--danger)" }}>
                {t(error)}
              </span>
            ) : (
              <span id={ids.hint} className="small muted">
                {t("nameHint")}
              </span>
            )}
          </label>
          <fieldset className="row wrap" style={{ border: 0, padding: 0, margin: 0, minWidth: 0 }}>
            <legend className="sr">{t("visibility")}</legend>
            {radio("private", t("private"), t("privateHint"))}
            {radio("workspace", t("workspace"), t("workspaceHint"))}
          </fieldset>
          <PeoplePicker options={samples.DEMO_PEOPLE} value={people} onChange={setPeople} />
          <div className="card pad col">
            <b className="s13">{t("agents")}</b>
            {agentsQ.status === "pending" && !agentsShown.failed && <div className="small muted">{t("agentsLoading")}</div>}
            {agentsShown.failed && (
              <ListFailure error={agentsShown.error} generic={t("agentsError")} onRetry={agentsShown.retry} busy={agentsShown.busy} />
            )}
            {noAgent && (
              <div className="small" role="alert" style={{ color: "var(--danger)" }}>
                {t("noAgent")}
              </div>
            )}
            {agents.map((a) => (
              <div key={a.id} className="row s13">
                <Avatar name={a.name} kind="agent" small />
                <span className="grow">{a.name}</span>
                <select
                  className="input"
                  aria-label={t("modeLabel", { name: a.name })}
                  style={{ width: "auto", padding: "5px 10px" }}
                  value={modes[a.id] ?? "mention"}
                  onChange={(e) => setModes((m) => setAgentMode(m, a.id, e.target.value as AgentMode))}
                >
                  <option value="mention">{t("modeMention")}</option>
                  <option value="coordinator">{t("modeCoordinator")}</option>
                  <option value="off">{t("modeOff")}</option>
                </select>
              </div>
            ))}
            <div className="small muted">{t("agentsNote")}</div>
          </div>
          <div className="card pad col">
            <b className="s13">{t("miniApps")}</b>
            <div className="row wrap">
              {apps.map((a) => (
                <span key={a.id} className="app-ic" title={a.name} style={{ color: a.color, width: 32, height: 32, fontSize: 10 }}>
                  <span aria-hidden="true">{a.mono}</span>
                  <span className="sr">{a.name}</span>
                </span>
              ))}
              <Link to="/apps" className="btn btn-sm">
                <Icon name="plus" size={14} />
                {t("add")}
              </Link>
            </div>
            <div className="small muted">{t("miniAppsNote")}</div>
          </div>
          <div className="col" style={{ gap: 4 }}>
            <label className="row s13 sub cv-off" htmlFor={ids.bridge}>
              {/* Focusable but inert: keyboard users reach the reason it is off. */}
              <input
                id={ids.bridge}
                type="checkbox"
                checked={false}
                aria-disabled="true"
                aria-describedby={`${ids.bridge}-why`}
                onChange={() => {}}
                onClick={(e) => e.preventDefault()}
              />
              {t("bridge")}
            </label>
            <span id={`${ids.bridge}-why`} className="small muted" style={{ paddingLeft: 24 }}>
              {t("bridgeOff")}
            </span>
          </div>
        </div>
        <div className="row wrap" style={{ padding: "14px 22px", borderTop: "1px solid var(--rule)", justifyContent: "flex-end" }}>
          <span className="small muted grow">{t("demoNote")}</span>
          <button type="button" className="btn-g" onClick={close}>
            {t("cancel")}
          </button>
          <button type="submit" className="btn-p">
            {t("create")}
          </button>
        </div>
      </form>
    </main>
  );
}
