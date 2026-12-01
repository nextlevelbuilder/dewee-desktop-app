import { Dialog, Icon } from "@dewee/ui";
import { type ReactNode, useId } from "react";
import { ActionsOff } from "../../features/agents/ui";
import { useT } from "../../runtime";
import { knowledgeMessages } from "./messages";

function DialogFrame({ title, onClose, children }: { title: string; onClose: () => void; children: ReactNode }) {
  const t = useT(knowledgeMessages);
  return (
    <div className="col pad" style={{ gap: 14 }}>
      <div className="row">
        <b className="grow">{title}</b>
        <button type="button" className="btn-g" aria-label={t("close")} onClick={onClose}>
          <Icon name="close" size={16} />
        </button>
      </div>
      {children}
    </div>
  );
}

/** Shows the add-document flow; the upload step is unavailable in this build, so nothing is created. */
export function AddDocumentDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const t = useT(knowledgeMessages);
  const nameId = useId();
  const visId = useId();
  const fileId = useId();
  return (
    <Dialog open={open} onClose={onClose} title={t("addDocument")}>
      <DialogFrame title={t("addDocument")} onClose={onClose}>
        <label className="field" htmlFor={nameId}>
          {t("docName")}
          <input id={nameId} className="input" autoComplete="off" />
        </label>
        <label className="field" htmlFor={visId}>
          {t("docVisible")}
          <select id={visId} className="input" defaultValue="workspace">
            <option value="workspace">{t("workspace")}</option>
            <option value="only-you">{t("onlyYou")}</option>
          </select>
        </label>
        <ActionsOff reason={t("uploadOff")}>
          {(describedBy) => (
            <>
              <label className="field" htmlFor={fileId} style={{ flexBasis: "100%" }}>
                {t("docFile")}
                <input id={fileId} className="input" type="file" disabled aria-describedby={describedBy} />
              </label>
              <button type="button" className="btn" onClick={onClose}>
                {t("cancel")}
              </button>
              <button type="button" className="btn-p" disabled aria-describedby={describedBy}>
                {t("addDocument")}
              </button>
            </>
          )}
        </ActionsOff>
      </DialogFrame>
    </Dialog>
  );
}

/** Explains the trusted browser handoff for Drive; the connector itself is off in this build. */
export function ConnectDriveDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const t = useT(knowledgeMessages);
  return (
    <Dialog open={open} onClose={onClose} title={t("driveTitle")}>
      <DialogFrame title={t("driveTitle")} onClose={onClose}>
        <p className="s13 sub" style={{ margin: 0 }}>
          {t("driveBody")}
        </p>
        <ActionsOff reason={t("driveOff")}>
          {(describedBy) => (
            <>
              <button type="button" className="btn" onClick={onClose}>
                {t("cancel")}
              </button>
              <button type="button" className="btn-p" disabled aria-describedby={describedBy}>
                {t("driveContinue")}
              </button>
            </>
          )}
        </ActionsOff>
      </DialogFrame>
    </Dialog>
  );
}
