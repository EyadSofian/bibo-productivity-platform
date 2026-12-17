import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import { reportScreenshots } from "../api/endpoints";
import { fetchImageObjectUrl } from "../api/client";
import type { ScreenshotMeta } from "../api/types";
import { fmtClock } from "../lib/format";
import { domainOf } from "../lib/rollup";
import { useAsync } from "../lib/useAsync";
import { Dialog, Empty, ErrorNote, LoadingRows } from "../ui/kit";
import { Icon } from "../ui/Icon";

const PAGE_SIZE = 24;

export function ScreenshotsPanel({
  employeeId,
  from,
  to,
  today,
}: {
  employeeId: string;
  from: number;
  to: number;
  today: boolean;
}) {
  const { t } = useTranslation("app");
  const [page, setPage] = useState(0);
  const [selected, setSelected] = useState<ScreenshotMeta | null>(null);
  const shots = useAsync(
    () => reportScreenshots(employeeId, from, to, PAGE_SIZE, page * PAGE_SIZE),
    [employeeId, from, to, page],
    today ? 60_000 : undefined,
  );
  const items = shots.data?.screenshots ?? [];

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="text-sm font-medium text-[var(--ink-3)]">{t("screenshots.hint")}</p>
        <button type="button" className="btn btn-sm" onClick={shots.reload}>
          <Icon name="restore" size={14} /> {t("screenshots.refresh")}
        </button>
      </div>

      <ErrorNote error={shots.error} onRetry={shots.reload} />

      {shots.loading && !shots.data ? (
        <LoadingRows rows={3} />
      ) : items.length === 0 && page === 0 ? (
        <Empty icon="monitor" title={t("screenshots.none")}>
          {t("screenshots.noneHint")}
        </Empty>
      ) : (
        <>
          <div className="grid gap-4 sm:grid-cols-2 md:grid-cols-3 xl:grid-cols-4">
            {items.map((shot) => {
              const pageLbl = pageLabel(shot);
              return (
                <button
                  type="button"
                  key={shot.client_uuid}
                  onClick={() => setSelected(shot)}
                  className="group flex flex-col rounded-2xl overflow-hidden bg-[var(--surface-subtle)] border border-[var(--border)] hover:border-[var(--brand)] hover:shadow-md transition-all text-start"
                >
                  <div className="aspect-video w-full bg-slate-950/90 overflow-hidden flex items-center justify-center">
                    <ShotImage id={shot.client_uuid} alt={shotTitle(t, shot)} />
                  </div>
                  <span className="flex items-center justify-between gap-2 px-3 py-2.5 text-xs font-bold text-[var(--ink)] num">
                    <span>{fmtClock(shot.ts)}</span>
                    {pageLbl ? (
                      <span
                        className="inline-flex items-center gap-1 text-[var(--brand)] truncate max-w-[65%]"
                        title={shot.page_title || shot.page_url || undefined}
                      >
                        <Icon name="globe" size={13} />
                        <span className="truncate ltr-auto">{pageLbl}</span>
                      </span>
                    ) : null}
                  </span>
                </button>
              );
            })}
          </div>

          <div className="flex items-center justify-center gap-3 pt-2">
            <button type="button" className="btn btn-sm" disabled={page === 0} onClick={() => setPage((n) => n - 1)}>
              {t("screenshots.previous")}
            </button>
            <span className="text-xs font-bold text-[var(--ink-3)] num">{t("screenshots.page", { count: page + 1 })}</span>
            <button
              type="button"
              className="btn btn-sm"
              disabled={items.length < PAGE_SIZE}
              onClick={() => setPage((n) => n + 1)}
            >
              {t("screenshots.next")}
            </button>
          </div>
        </>
      )}

      <Dialog open={selected !== null} onClose={() => setSelected(null)} title={selected ? shotTitle(t, selected) : ""} wide>
        {selected?.page_url ? (
          <p className="text-xs font-mono text-[var(--ink-3)] bg-[var(--surface-subtle)] px-3 py-2 rounded-xl border border-[var(--border)] break-all ltr mb-3">
            {selected.page_url}
          </p>
        ) : null}
        {selected ? <ShotImage id={selected.client_uuid} alt={shotTitle(t, selected)} full /> : null}
      </Dialog>
    </div>
  );
}

function pageLabel(shot: ScreenshotMeta): string | null {
  if (shot.trigger !== "page") return null;
  const domain = shot.page_url ? domainOf({ url: shot.page_url, domain: null }) : null;
  return domain || shot.page_title || shot.page_url || null;
}

function shotTitle(t: TFunction<"app">, shot: ScreenshotMeta): string {
  const time = fmtClock(shot.ts);
  const page = pageLabel(shot);
  return page ? t("screenshots.pageAt", { page, time }) : t("screenshots.at", { time });
}

/** One stored screenshot, fetched with the session's token. */
export function ShotImage({ id, alt, full = false }: { id: string; alt: string; full?: boolean }) {
  const { t } = useTranslation("app");
  const [url, setUrl] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let disposed = false;
    let objectUrl: string | null = null;
    setUrl(null);
    setFailed(false);
    fetchImageObjectUrl(id)
      .then((value) => {
        if (disposed) URL.revokeObjectURL(value);
        else {
          objectUrl = value;
          setUrl(value);
        }
      })
      .catch(() => {
        if (!disposed) setFailed(true);
      });
    return () => {
      disposed = true;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [id]);

  if (failed) {
    return (
      <span className="flex items-center justify-center w-full h-full min-h-[120px] text-xs font-semibold text-slate-400">
        {t("screenshots.unavailable")}
      </span>
    );
  }
  if (!url) {
    return (
      <span className="flex items-center justify-center w-full h-full min-h-[120px]">
        <span className="spinner" />
      </span>
    );
  }
  return (
    <img
      className={
        full
          ? "w-full h-auto max-h-[70vh] object-contain rounded-xl border border-[var(--border)] bg-black"
          : "w-full h-full object-cover transition-transform duration-300 group-hover:scale-105"
      }
      src={url}
      alt={alt}
    />
  );
}
