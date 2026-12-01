import { useRef } from "react";
import { DarkSurface } from "../../features/agents/workbench-surface";
import { RoomColumn } from "./room-column";
import { TerminalPanel } from "./terminal-panel";

/**
 * Board 14: DevBox terminal beside a room. Dark in this build: the layout is
 * rendered faithfully, but no PTY is attached and nothing can be executed.
 */
export default function WorkbenchScreen() {
  const logRef = useRef<HTMLDivElement>(null);
  return (
    <DarkSurface>
      <main className="main ak-screen" style={{ overflow: "auto" }}>
        <RoomColumn onFocusTerminal={() => logRef.current?.focus()} />
        <TerminalPanel logRef={logRef} />
      </main>
    </DarkSurface>
  );
}
