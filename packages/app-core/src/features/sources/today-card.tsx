import { useState } from "react";
import { useT } from "../../runtime";
import { HomeCard } from "../../screens/home/home-card";
import { refetchPressed } from "../../shared/read-retry";
import { useBindings, useEvents, useSourceSteps, useSourcesLive } from "./hooks";
import { sourcesMessages } from "./messages";
import { bindingFor, dayRange } from "./model";
import { EventsList, SourceProblemNotice } from "./source-views";

/**
 * Home "Today" from the person's connected calendar (design board 03, row A22), in its own
 * grid row. It renders only while connected sources are live and this person has a calendar
 * bound: otherwise Home shows nothing in its place (no empty grid), never sample events.
 */
export function SourceTodayCard() {
  const live = useSourcesLive();
  const bindings = useBindings();
  const binding = live && bindings.data ? bindingFor({ kind: "calendar" }, bindings.data) : undefined;
  if (!binding) return null;
  return (
    <div className="st-grid">
      <TodayEvents bindingId={binding.id} />
    </div>
  );
}

function TodayEvents({ bindingId }: { bindingId: string }) {
  const t = useT(sourcesMessages);
  const [range] = useState(() => dayRange(new Date()));
  const events = useEvents(bindingId, range);
  const steps = useSourceSteps();
  return (
    <HomeCard
      title={t("today")}
      link={{ to: "/apps/business/lich", label: t("openCalendar") }}
      load={events.isPending ? { status: "pending" } : { status: "success" }}
    >
      {events.isError ? (
        <SourceProblemNotice
          error={events.error}
          need={{ kind: "calendar" }}
          onRetry={() => void refetchPressed(events)}
          onReconnect={() => steps.startConnect("calendar")}
        />
      ) : events.data ? (
        <EventsList page={events.data} />
      ) : null}
    </HomeCard>
  );
}
