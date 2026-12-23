import { Menu, MenuGroup, MenuItem, MenuNote } from "@dewee/ui";
import { useWorkspaceWatch } from "../features/start/workspace-watch";
import { useT } from "../runtime";
import { shellMessages } from "./messages";
import { switchWorkspace, useClearWorkspaceData, useSession } from "./session";

/**
 * Workspace switcher in the top bar. Lists the workspaces the session store knows,
 * marks the current one and switches through the session API. Until the server lists
 * workspaces it shows only the current one and explains where the others will appear.
 */
export function WorkspaceMenu() {
  const t = useT(shellMessages);
  const workspace = useSession((s) => s.workspace);
  const workspaces = useSession((s) => s.workspaces);
  const listed = useSession((s) => s.workspacesListed);
  const waiting = useWorkspaceWatch().listing?.waiting ?? [];
  const clearScopedData = useClearWorkspaceData();
  if (!workspace) return null;
  return (
    <Menu
      label={t("workspaces")}
      triggerClassName="ws"
      triggerLabel={`${t("workspaceMenu")}: ${workspace.name}`}
      // The name truncates in a narrow top bar; hovering shows it in full.
      triggerTitle={workspace.name}
      trigger={
        <>
          <span className="ws-name">{workspace.name}</span>
          {workspace.region && <span className="mono small muted">{workspace.region}</span>}
          <span aria-hidden="true">▾</span>
        </>
      }
    >
      <MenuGroup label={t("workspaces")}>
        {workspaces.map((w) => (
          <MenuItem
            key={w.id}
            checked={w.id === workspace.id}
            hint={w.region}
            keepFocus={w.id !== workspace.id}
            onSelect={() => void switchWorkspace(w, clearScopedData)}
          >
            {w.name}
          </MenuItem>
        ))}
      </MenuGroup>
      {/* Named so nobody wonders where they went, but never selectable. */}
      {waiting.length > 0 && (
        <MenuGroup label={t("workspacesWaiting")}>
          {waiting.map((w) => (
            <MenuNote key={w.id}>
              <b style={{ overflowWrap: "anywhere" }}>
                <bdi>{w.name || t("workspaceUnnamed")}</bdi>
              </b>
              <span>{t(w.status === "not_ready" ? "setupStatus" : "inactiveStatus")}</span>
            </MenuNote>
          ))}
        </MenuGroup>
      )}
      {!listed && <MenuNote>{t("workspacesSoon")}</MenuNote>}
    </Menu>
  );
}
