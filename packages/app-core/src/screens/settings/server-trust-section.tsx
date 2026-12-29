import { defineMessages } from "@dewee/core";
import { Button, Chip, Skeleton } from "@dewee/ui";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { ReviewCertificate } from "../../features/start/review-certificate";
import { SERVER_TRUST_QUERY, type ServerTrustHost, type TrustedServer } from "../../features/start/server-trust";
import { useSignInSession } from "../../features/start/sign-in-adapter";
import { useRuntime, useT } from "../../runtime";

const messages = defineMessages({
  en: {
    title: "Server certificates",
    empty:
      "No server is limited to one certificate authority. Review a server's certificate to require the authority it uses now; other authorities are then refused for that server.",
    failed: "Couldn't read the pinned servers on this computer.",
    retry: "Try again",
    organization: "Set by your organization",
    person: "Set by you",
    requires: "Requires {subject}",
    requiresSet: "Requires your organization's certificate authority",
    notApplied: "Not applied right now",
    serverOff:
      "This server has certificate pinning turned off, so it can't be limited to one authority. A workspace owner or admin can turn it on.",
    remove: "Remove",
    removeFor: "Remove the certificate requirement for {host}",
    removeFailed: "Couldn't remove it. The requirement is still in place.",
    windowAlready: "Another certificate window is already open.",
  },
  vi: {
    title: "Chứng chỉ máy chủ",
    empty:
      "Chưa máy chủ nào bị giới hạn vào một tổ chức cấp chứng chỉ. Xem chứng chỉ của máy chủ để yêu cầu đúng tổ chức đang dùng; khi đó tổ chức khác sẽ bị từ chối cho máy chủ đó.",
    failed: "Không đọc được danh sách máy chủ đã ghim trên máy này.",
    retry: "Thử lại",
    organization: "Do tổ chức của bạn đặt",
    person: "Do bạn đặt",
    requires: "Yêu cầu {subject}",
    requiresSet: "Yêu cầu tổ chức cấp chứng chỉ của tổ chức bạn",
    notApplied: "Hiện chưa được áp dụng",
    serverOff:
      "Máy chủ này đã tắt tính năng ghim chứng chỉ nên không thể giới hạn vào một tổ chức cấp. Chủ sở hữu hoặc quản trị viên không gian làm việc có thể bật lại.",
    remove: "Gỡ",
    removeFor: "Gỡ yêu cầu chứng chỉ cho {host}",
    removeFailed: "Không gỡ được. Yêu cầu vẫn còn hiệu lực.",
    windowAlready: "Đang có một cửa sổ chứng chỉ khác mở.",
  },
});

/** The servers limited to one certificate authority (desktop only; the host enforces it). */
export function ServerTrustSection() {
  const { serverTrust } = useRuntime();
  return serverTrust ? <ServerTrustCard host={serverTrust} /> : null;
}

function ServerTrustCard({ host }: { host: ServerTrustHost }) {
  const t = useT(messages);
  const { session } = useSignInSession();
  const list = useQuery({ queryKey: SERVER_TRUST_QUERY, queryFn: () => host.list(), retry: false });
  // With nothing pinned and no way to pin, there is nothing to say.
  if (list.data && !list.data.available && list.data.servers.length === 0) return null;
  const account = session.status === "signed-in" ? session.account : null;
  const current = account?.server === "self-hosted" ? account.origin : undefined;
  // The signed-in server: pin it, or see why its pinned authority no longer matches.
  const listed = list.data?.servers.some((s) => s.origin === current);
  const off = current !== undefined && !listed && list.data?.off.includes(current) === true;
  const reviewable = current && !off && (list.data?.available || listed) ? current : null;
  return (
    <section className="card pad col" style={{ gap: 10 }} aria-labelledby="settings-server-trust">
      <b id="settings-server-trust">{t("title")}</b>
      {list.isPending ? (
        <Skeleton lines={2} />
      ) : list.isError ? (
        <div className="col s13" role="alert" style={{ gap: 6, alignItems: "flex-start" }}>
          <span>{t("failed")}</span>
          <Button small onClick={() => void list.refetch()}>
            {t("retry")}
          </Button>
        </div>
      ) : list.data.servers.length === 0 ? (
        <div className="s13 sub">{t("empty")}</div>
      ) : (
        list.data.servers.map((server) => <Row key={`${server.source}:${server.origin}`} server={server} host={host} />)
      )}
      {off && list.data?.available && <div className="s13 sub">{t("serverOff")}</div>}
      {reviewable && <ReviewCertificate origin={reviewable} />}
    </section>
  );
}

function Row({ server, host }: { server: TrustedServer; host: ServerTrustHost }) {
  const t = useT(messages);
  const queries = useQueryClient();
  const [state, setState] = useState<"idle" | "busy" | "already-open" | "failed">("idle");
  const remove = () => {
    setState("busy");
    host.remove(server.origin).then(
      (outcome) => {
        setState(outcome === "already-open" ? outcome : "idle");
        void queries.invalidateQueries({ queryKey: SERVER_TRUST_QUERY });
      },
      () => setState("failed"),
    );
  };
  return (
    <div className="row wrap s13">
      <span className="grow" style={{ minWidth: 0, overflowWrap: "anywhere" }}>
        {server.host}
        <span className="small muted" style={{ display: "block" }}>
          {server.subject ? t("requires", { subject: server.subject }) : t("requiresSet")}
        </span>
        {!server.applied && (
          <span className="small muted" style={{ display: "block" }}>
            {t("notApplied")}
          </span>
        )}
        <span className="small" role="status" style={{ display: "block" }}>
          {state === "failed" && t("removeFailed")}
          {state === "already-open" && t("windowAlready")}
        </span>
      </span>
      <Chip tone="neutral">{t(server.source === "organization" ? "organization" : "person")}</Chip>
      {server.source === "person" && (
        <Button variant="danger" small disabled={state === "busy"} aria-label={t("removeFor", { host: server.host })} onClick={remove}>
          {t("remove")}
        </Button>
      )}
    </div>
  );
}
