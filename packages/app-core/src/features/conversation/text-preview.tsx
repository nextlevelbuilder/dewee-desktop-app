import { Button, Dialog } from "@dewee/ui";
import { useEffect, useState } from "react";
import { useT } from "../../runtime";
import { mediaMessages } from "./media-messages";
import { convMessages } from "./messages";
import { type PreviewText, parseTable, readPreviewText, tableSeparator } from "./text-preview-files";
import "./media.css";

/**
 * A text file this device holds, read in a modal dialog. Whatever the file is (HTML, SVG, a
 * script), its characters are only ever written as text, never parsed, so nothing in it runs,
 * loads or links anywhere. CSV and TSV files show as a table.
 */
export function TextPreviewDialog({
  blob,
  name,
  details,
  download,
  onClose,
}: {
  blob: Blob;
  name: string;
  details?: string;
  download?: () => void;
  onClose: () => void;
}) {
  const t = useT(mediaMessages);
  const c = useT(convMessages);
  const [read, setRead] = useState<PreviewText | "unreadable" | "failed">();
  useEffect(() => {
    let on = true;
    readPreviewText(blob).then(
      (done) => on && setRead(done ?? "unreadable"),
      () => on && setRead("failed"),
    );
    return () => {
      on = false;
    };
  }, [blob]);
  const separator = tableSeparator(name, blob.type);
  return (
    <Dialog open onClose={onClose} title={name} full>
      <div className="cv-preview cv-text-preview" data-find="off" aria-busy={!read}>
        <div className="row between cv-preview-head">
          <bdi className="cv-msg-file-name" dir="auto">
            <b>{name}</b>
          </bdi>
          <Button onClick={onClose}>{c("previewClose")}</Button>
        </div>
        {!read && <div className="cv-text-loading muted small">{t("loading")}</div>}
        {read === "unreadable" && <p role="alert">{t("textNotReadable")}</p>}
        {read === "failed" && <p role="alert">{t("textFailed")}</p>}
        {typeof read === "object" &&
          (read.text === "" ? (
            <p className="muted">{t("textEmpty")}</p>
          ) : separator ? (
            <Table read={read} separator={separator} name={name} />
          ) : (
            <>
              {/* biome-ignore lint/a11y/noNoninteractiveTabindex: keyboard users scroll a long file here */}
              <section className="cv-text-body" aria-label={name} tabIndex={0}>
                <pre dir="auto">{read.text}</pre>
              </section>
              {read.cut && <p className="small muted">{t("textCut")}</p>}
            </>
          ))}
        <div className="row wrap">
          {details && <span className="muted small grow">{details}</span>}
          {download && (
            <Button
              small
              onClick={() => {
                onClose();
                download();
              }}
            >
              {t("download")}
            </Button>
          )}
        </div>
      </div>
    </Dialog>
  );
}

function Table({ read, separator, name }: { read: PreviewText; separator: string; name: string }) {
  const t = useT(mediaMessages);
  const { rows, cut } = parseTable(read.text, separator);
  return (
    <>
      {/* biome-ignore lint/a11y/noNoninteractiveTabindex: keyboard users scroll a long file here */}
      <section className="cv-text-body" aria-label={name} tabIndex={0}>
        <table>
          <tbody>
            {rows.map((row, r) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: the file's rows never reorder
              <tr key={r}>
                {row.map((cell, i) => (
                  // biome-ignore lint/suspicious/noArrayIndexKey: the file's columns never reorder
                  <td key={i} dir="auto">
                    {cell}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </section>
      {(cut || read.cut) && <p className="small muted">{t("tableCut")}</p>}
    </>
  );
}
