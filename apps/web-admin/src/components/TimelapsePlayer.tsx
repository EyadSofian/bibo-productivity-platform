import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { rebuildTimelapse, reportTimelapses } from "../api/endpoints";
import { fetchTimelapseObjectUrl } from "../api/client";
import type { Timelapse } from "../api/types";
import { fmtBytes, fmtClock, fmtDuration } from "../lib/format";
import { clockAtVideoTime, hourTicks, videoCadence, videoOffsetAt } from "../lib/timelapseIndex";
import { useAsync } from "../lib/useAsync";
import { ErrorNote, Segmented } from "../ui/kit";
import { Icon } from "../ui/Icon";

const SPEEDS = ["0.5", "1", "2", "4"] as const;
type Speed = (typeof SPEEDS)[number];

function localDay(unix: number): string {
  const d = new Date(unix * 1000);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

const toUnix = (iso: string | null) => (iso ? Math.floor(Date.parse(iso) / 1000) : 0);

export type VideoAt = { ts: number; n?: number };

export function TimelapsePlayer({
  employeeId,
  from,
  to,
  today,
  videoAt = null,
}: {
  employeeId: string;
  from: number;
  to: number;
  today: boolean;
  videoAt?: VideoAt | null;
}) {
  const { t } = useTranslation("app");
  const day = localDay(from);
  const list = useAsync(() => reportTimelapses(employeeId, from, to), [employeeId, from, to], today ? 60_000 : 15_000);
  const item: Timelapse | undefined = list.data?.timelapses.find((x) => x.day === day) ?? list.data?.timelapses[0];
  const [queued, setQueued] = useState(false);
  const [rebuildError, setRebuildError] = useState<unknown>(null);

  const rebuild = async () => {
    setRebuildError(null);
    try {
      await rebuildTimelapse(employeeId, day);
      setQueued(true);
      list.reload();
    } catch (e) {
      setRebuildError(e);
    }
  };
  useEffect(() => setQueued(false), [item?.built_at]);

  if (list.data && !list.data.enabled && !item) return null;

  const building = queued || item?.status === "processing" || item?.status === "pending";

  return (
    <section className="flex flex-col gap-4" aria-label={t("timelapse.title")}>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex flex-col gap-1.5 flex-1 min-w-[240px]">
          <h3 className="text-base font-extrabold text-[var(--ink)] flex items-center gap-2">
            <span className="w-8 h-8 rounded-xl bg-blue-50 dark:bg-blue-500/15 text-[var(--brand)] flex items-center justify-center">
              <Icon name="play" size={15} />
            </span>
            {t("timelapse.title")}
          </h3>
          <p className="text-sm font-medium text-[var(--ink-3)]">{today ? t("timelapse.hintToday") : t("timelapse.hint")}</p>
        </div>

        {list.data?.enabled ? (
          <button type="button" className="btn btn-sm" onClick={rebuild} disabled={building}>
            <Icon name="refresh" size={14} className={building ? "animate-spin" : ""} />
            {item ? t("timelapse.rebuild") : t("timelapse.build")}
          </button>
        ) : null}
      </div>

      <HowItWorks item={item} />

      <ErrorNote error={list.error ?? rebuildError} onRetry={list.reload} />

      {item?.status === "ready" || (item?.built_at && item.status !== "failed") ? (
        <ReadyVideo item={item} videoAt={videoAt} />
      ) : building ? (
        <div className="flex items-center justify-center gap-3 py-10 rounded-2xl bg-[var(--surface-subtle)] border border-dashed border-[var(--border-strong)] text-sm font-semibold text-[var(--ink-2)]">
          <span className="spinner" /> {t("timelapse.building")}
        </div>
      ) : item?.status === "failed" ? (
        <div className="alert alert-danger">{t("timelapse.failed")}</div>
      ) : list.data ? (
        <div className="flex items-center justify-center py-10 rounded-2xl bg-[var(--surface-subtle)] border border-dashed border-[var(--border-strong)] text-sm font-medium text-[var(--ink-3)]">
          {t("timelapse.none")}
        </div>
      ) : null}

      {building && item?.built_at ? <p className="text-xs font-medium text-[var(--ink-3)]">{t("timelapse.refreshing")}</p> : null}
    </section>
  );
}

function ReadyVideo({ item, videoAt }: { item: Timelapse; videoAt: VideoAt | null }) {
  const { t } = useTranslation("app");
  const [url, setUrl] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  const [speed, setSpeed] = useState<Speed>("1");
  const [videoS, setVideoS] = useState(0);
  const video = useRef<HTMLVideoElement>(null);
  const timeline = item.timeline && item.timeline.length > 0 ? item.timeline : null;
  const ticks = useMemo(() => hourTicks(timeline), [timeline]);
  const clock = clockAtVideoTime(timeline, videoS);
  const clockHour = ticks.reduce<number | null>((hour, tick) => (clock !== null && tick.hourTs <= clock ? tick.hourTs : hour), null);
  const onTime = () => {
    if (video.current) setVideoS(video.current.currentTime);
  };
  const seekTo = (seconds: number) => {
    if (!video.current) return;
    video.current.currentTime = seconds;
    setVideoS(seconds);
  };

  const pendingSeek = useRef<number | null>(null);
  const applyPendingSeek = () => {
    const el = video.current;
    if (!el || pendingSeek.current === null || el.readyState < 1) return;
    const seconds = pendingSeek.current;
    pendingSeek.current = null;
    seekTo(seconds);
  };
  const handled = useRef<VideoAt | null>(null);
  useEffect(() => {
    if (videoAt && videoAt !== handled.current) {
      handled.current = videoAt;
      pendingSeek.current = videoOffsetAt(timeline, videoAt.ts);
    }
    applyPendingSeek();
  }, [videoAt, url]); // eslint-disable-line react-hooks/exhaustive-deps
  const onMetadata = () => {
    applyPendingSeek();
    if (timeline) onTime();
  };

  useEffect(() => {
    let disposed = false;
    let objectUrl: string | null = null;
    setUrl(null);
    setFailed(false);
    fetchTimelapseObjectUrl(item.id)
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
  }, [item.id, item.built_at]);

  useEffect(() => {
    if (video.current) video.current.playbackRate = Number(speed);
  }, [speed, url]);

  const span =
    item.first_shot_at && item.last_shot_at ? `${fmtClock(toUnix(item.first_shot_at))} – ${fmtClock(toUnix(item.last_shot_at))}` : "";

  return (
    <div className="flex flex-col gap-3.5">
      {failed ? (
        <div className="alert alert-danger">{t("timelapse.unavailable")}</div>
      ) : url ? (
        <div className="relative rounded-2xl overflow-hidden bg-slate-950 border border-[var(--border)] aspect-video">
          <video
            ref={video}
            className="w-full h-full object-contain"
            src={url}
            controls
            playsInline
            preload="auto"
            onTimeUpdate={timeline ? onTime : undefined}
            onSeeked={timeline ? onTime : undefined}
            onLoadedMetadata={onMetadata}
          />
          {clock !== null ? (
            <span
              className="absolute top-3 inset-inline-start-3 inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-slate-950/80 backdrop-blur-md text-white text-xs font-bold num"
              title={t("timelapse.clock")}
            >
              <Icon name="clock" size={13} label={t("timelapse.clock")} /> {fmtClock(clock)}
            </span>
          ) : null}
        </div>
      ) : (
        <div className="flex items-center justify-center py-12 rounded-2xl bg-[var(--surface-subtle)] border border-[var(--border)]">
          <span className="spinner" />
        </div>
      )}

      {url && ticks.length > 0 ? (
        <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label={t("timelapse.hours")}>
          {ticks.map((tick) => {
            const active = tick.hourTs === clockHour;
            return (
              <button
                type="button"
                key={tick.hourTs}
                className={`px-3 py-1.5 rounded-xl text-xs font-bold num transition-all border ${
                  active
                    ? "bg-[var(--brand)] text-white border-transparent shadow-sm"
                    : "bg-[var(--surface-subtle)] text-[var(--ink-2)] border-[var(--border)] hover:border-[var(--brand-200)]"
                }`}
                aria-current={active ? "true" : undefined}
                aria-label={t("timelapse.jumpTo", { time: fmtClock(tick.hourTs) })}
                onClick={() => seekTo(tick.seekS)}
              >
                {fmtClock(tick.hourTs)}
              </button>
            );
          })}
        </div>
      ) : null}

      <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
        <span className="text-xs sm:text-sm font-medium text-[var(--ink-3)] num">
          {t("timelapse.meta", {
            count: item.frame_count,
            span,
            length: fmtDuration(Math.round(item.duration_ms / 1000)),
            size: fmtBytes(item.byte_size),
          })}
          {item.built_at ? ` · ${t("timelapse.updated", { time: fmtClock(toUnix(item.built_at)) })}` : ""}
        </span>
        <div className="flex flex-wrap items-center gap-2">
          <Segmented<Speed>
            value={speed}
            onChange={setSpeed}
            label={t("timelapse.speed")}
            options={SPEEDS.map((s) => ({ value: s, label: `${s}×` }))}
          />
          {url ? (
            <a className="btn btn-sm" href={url} download={`timelapse-${item.day}.mp4`}>
              <Icon name="download" size={14} /> {t("timelapse.download")}
            </a>
          ) : null}
        </div>
      </div>
    </div>
  );
}

function HowItWorks({ item }: { item?: Timelapse }) {
  const { t } = useTranslation("app");
  const c = videoCadence(item?.timeline);
  return (
    <div
      className="flex items-start gap-3 p-4 rounded-2xl bg-blue-50/70 dark:bg-blue-500/10 border border-blue-200/70 dark:border-blue-500/20 text-xs sm:text-sm"
      role="note"
    >
      <Icon name="info" size={18} className="text-[var(--brand)] shrink-0 mt-0.5" />
      <div className="flex flex-col gap-1 text-[var(--ink-2)] leading-relaxed">
        <strong className="font-bold text-[var(--ink)]">{t("timelapse.explainTitle")}</strong>
        <p className="m-0">
          {c
            ? t("timelapse.explainNumbers", {
                interval: c.intervalMin,
                sec: c.secPerShot,
                perHour: c.secPerHour,
                total: fmtDuration(8 * c.secPerHour),
              })
            : t("timelapse.explainGeneric")}
        </p>
        <p className="m-0 text-[var(--ink-3)]">{t("timelapse.explainTip")}</p>
      </div>
    </div>
  );
}
