import { Link, useLocation } from "react-router";
import { useT } from "../../runtime";
import { laneMessages } from "../agents/messages";
import { safeReturnPath } from "../work/return-path";

/** Sign in again, then come back to this page (path, query and hash) when it is a safe app path. */
export function SignInLink({ className = "btn-p btn-sm" }: { className?: string }) {
  const t = useT(laneMessages);
  const location = useLocation();
  const from = safeReturnPath(`${location.pathname}${location.search}${location.hash}`);
  return (
    <Link className={className} to="/login" state={from ? { from } : undefined}>
      {t("signIn")}
    </Link>
  );
}
