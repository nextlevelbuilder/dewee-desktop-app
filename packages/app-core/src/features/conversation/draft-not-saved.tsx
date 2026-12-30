import { useT } from "../../runtime";
import { draftsKeptOnDevice } from "./draft-persistence";
import { convMessages } from "./messages";
import { draftHoldsSecret } from "./secret-text";

/** Says why this draft alone will not survive a restart, where drafts are otherwise saved. */
export function DraftNotSaved({ draftKey, text }: { draftKey: string | null; text: string }) {
  const t = useT(convMessages);
  if (!text || !draftsKeptOnDevice(draftKey) || !draftHoldsSecret(text)) return null;
  return <div className="small muted">{t("draftNotSaved")}</div>;
}
