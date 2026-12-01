import { Avatar, Button, Chip } from "@dewee/ui";
import { useEffect, useRef, useState } from "react";
import { formatDayMonth, formatRelative } from "../../features/sharing/format";
import { type AssignableRole, checkMemberChange, distinctLabel, type Member, memberLabel, type Role } from "../../features/sharing/members";
import { useLocale, useT } from "../../runtime";
import { membersMessages } from "./messages";

const STATUS_TONE = { active: "ok", pending: "warn", removed: "neutral" } as const;

function MoreMenu({ label, itemLabel, onSelect }: { label: string; itemLabel: string; onSelect: () => void }) {
  const [open, setOpen] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    menu.current?.querySelector<HTMLElement>("[role=menuitem]")?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setOpen(false);
        button.current?.focus();
      }
    };
    const inside = (target: EventTarget | null) =>
      target instanceof Node && (menu.current?.contains(target) === true || button.current?.contains(target) === true);
    const onDown = (e: MouseEvent) => {
      if (!inside(e.target)) setOpen(false);
    };
    // Tab or any other focus move out of the menu and its button closes it.
    const onFocus = (e: FocusEvent) => {
      if (!inside(e.target)) setOpen(false);
    };
    window.addEventListener("keydown", onKey);
    window.addEventListener("mousedown", onDown);
    window.addEventListener("focusin", onFocus);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("mousedown", onDown);
      window.removeEventListener("focusin", onFocus);
    };
  }, [open]);
  return (
    <div style={{ position: "relative" }}>
      <button
        ref={button}
        type="button"
        className="btn-g btn-sm"
        aria-label={label}
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
      >
        <svg
          width="16"
          height="16"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2.6"
          strokeLinecap="round"
          aria-hidden="true"
        >
          <path d="M5 12h.01M12 12h.01M19 12h.01" />
        </svg>
      </button>
      {open && (
        <div
          ref={menu}
          role="menu"
          aria-label={label}
          className="card float"
          style={{ position: "absolute", right: 0, top: "100%", zIndex: 20, padding: 6, minWidth: 220 }}
        >
          <button
            type="button"
            role="menuitem"
            className="btn-d"
            style={{ width: "100%", textAlign: "left", padding: "6px 10px" }}
            onClick={() => {
              // Return focus to the menu button first, so the dialog that opens next
              // restores focus there on Cancel or Escape instead of losing it.
              button.current?.focus();
              setOpen(false);
              onSelect();
            }}
          >
            {itemLabel}
          </button>
        </div>
      )}
    </div>
  );
}

export interface MemberRowProps {
  member: Member;
  members: Member[];
  actorRole: Role | undefined;
  onRole(member: Member, role: AssignableRole): void;
  onRemove(member: Member): void;
  onResend(member: Member): void;
}

export function MemberRow({ member: m, members, actorRole, onRole, onRemove, onResend }: MemberRowProps) {
  const t = useT(membersMessages);
  const locale = useLocale();
  const label = memberLabel(m);
  const a11yName = distinctLabel(m, members);
  const check = checkMemberChange(members, actorRole, m.id, { kind: "remove" });
  const canManage = actorRole === "owner" || actorRole === "admin";
  const roles: Role[] = m.role === "owner" ? ["owner", "admin", "member"] : ["admin", "member"];
  const sub =
    m.status === "pending" && m.invitedAt
      ? t("invitedAgo", { when: formatRelative(m.invitedAt, new Date(), locale) })
      : m.status === "removed" && m.removedAt
        ? t("removedOn", { date: formatDayMonth(m.removedAt) })
        : m.status === "pending"
          ? undefined
          : m.email;
  return (
    <tr>
      <td>
        <div className="row">
          <Avatar name={label} small />
          <div style={{ minWidth: 0, overflowWrap: "anywhere" }}>
            <b>{m.status === "removed" ? t("former", { name: label }) : label}</b>
            {sub && <div className="small muted">{sub}</div>}
          </div>
        </div>
      </td>
      <td className={m.status === "removed" ? "muted" : undefined}>
        {m.status === "removed" ? (
          "—"
        ) : check.ok ? (
          <select
            className="input"
            aria-label={t("roleFor", { name: a11yName })}
            style={{ width: "auto", padding: "5px 10px" }}
            value={m.role}
            onChange={(e) => {
              const next = roles.find((r) => r === e.target.value);
              if (next && next !== "owner" && next !== m.role) onRole(m, next);
            }}
          >
            {roles.map((r) => (
              <option key={r} value={r}>
                {t(`role_${r}`)}
              </option>
            ))}
          </select>
        ) : (
          <span className="row wrap" style={{ gap: 6 }} title={check.reason === "last-owner" ? t("reason_last-owner") : undefined}>
            {t(`role_${m.role}`)}
            {check.reason === "last-owner" && <Chip tone="neutral">{t("lastOwner")}</Chip>}
          </span>
        )}
      </td>
      <td style={{ whiteSpace: "nowrap" }}>
        <Chip tone={STATUS_TONE[m.status]}>{t(`status_${m.status}`)}</Chip>
      </td>
      <td style={{ width: "1%", whiteSpace: "nowrap" }}>
        {m.status === "active" && check.ok && (
          <MoreMenu label={t("moreFor", { name: a11yName })} itemLabel={t("removeItem")} onSelect={() => onRemove(m)} />
        )}
        {m.status === "pending" && canManage && (
          <Button variant="ghost" small aria-label={t("resendFor", { email: m.email })} onClick={() => onResend(m)}>
            {t("resend")}
          </Button>
        )}
      </td>
    </tr>
  );
}
