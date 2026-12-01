import { Skeleton } from "@dewee/ui";
import { Link } from "react-router";
import { type Board, type BoardCard, COLUMNS } from "../../features/work/board";
import { formatWhen } from "../../features/work/format";
import { StatusChip } from "../../features/work/parts";
import { useLocale, useT } from "../../runtime";
import { tasksMessages } from "./messages";
import { useCardContext, useCardLink } from "./task-card";

/** All cards as one table, in board column order. */
export function ListView({ board, loading }: { board: Board; loading: boolean }) {
  const t = useT(tasksMessages);
  if (loading) return <Skeleton lines={4} />;
  const cards = COLUMNS.flatMap((c) => board[c]);
  return (
    <div className="card" style={{ overflowX: "auto" }}>
      <table className="tbl" style={{ minWidth: 560 }}>
        <thead>
          <tr>
            <th scope="col">{t("thTask")}</th>
            <th scope="col">{t("thStatus")}</th>
            <th scope="col">{t("thAgent")}</th>
            <th scope="col">{t("thUpdated")}</th>
          </tr>
        </thead>
        <tbody>
          {cards.map((card) => (
            <ListRow key={card.key} card={card} />
          ))}
        </tbody>
      </table>
    </div>
  );
}

function ListRow({ card }: { card: BoardCard }) {
  const locale = useLocale();
  const ctx = useCardContext(card);
  const link = useCardLink(card);
  return (
    <tr>
      <td>
        {ctx.ref && <span className="mono small muted">{ctx.ref} </span>}
        <Link to={link.to} state={link.state}>
          {card.title}
        </Link>
      </td>
      <td>
        <StatusChip status={card.status} />
      </td>
      <td>{ctx.who ?? "—"}</td>
      <td className="small">{card.updatedAt ? formatWhen(card.updatedAt, locale) : "—"}</td>
    </tr>
  );
}
