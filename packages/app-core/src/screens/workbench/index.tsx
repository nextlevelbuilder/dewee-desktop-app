import { Skeleton } from "@dewee/ui";
import { useRef } from "react";
import { useDemoSamples } from "../../features/agents/samples";
import { DarkSurface } from "../../features/agents/workbench-surface";
import { useAvailability } from "../../runtime";
import { LiveDevboxes } from "./devbox-list";
import { RoomColumn } from "./room-column";
import { TerminalPanel } from "./terminal-panel";

/**
 * Board 14: DevBox terminal beside a room. Dark in this build: the layout is
 * rendered faithfully, but no PTY is attached and nothing can be executed.
 */
function WorkbenchBoard() {
  const logRef = useRef<HTMLDivElement>(null);
  const { samples, pending } = useDemoSamples();
  return (
    <DarkSurface>
      <main className="main ak-screen" style={{ overflow: "auto" }}>
        {pending ? (
          <div style={{ padding: 20, flex: 1 }}>
            <Skeleton lines={6} />
          </div>
        ) : (
          <>
            <RoomColumn room={samples?.demoRoom} onFocusTerminal={() => logRef.current?.focus()} />
            <TerminalPanel samples={samples} logRef={logRef} />
          </>
        )}
      </main>
    </DarkSurface>
  );
}

/** The person's real DevBoxes where the server serves them; the board above in a demo build. */
export default function WorkbenchScreen() {
  return useAvailability("workbench") === "live" ? <LiveDevboxes /> : <WorkbenchBoard />;
}
