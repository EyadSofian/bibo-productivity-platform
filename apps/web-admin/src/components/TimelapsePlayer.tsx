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

/** The calendar day of `unix` as YYYY-MM-DD in the viewer's zone. */
function localDay(unix: number): string {
  const d = new Date(unix * 1000);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

const toUnix = (iso: string | null) => (iso ? Math.floor(Date.parse(iso) / 1000) : 0);

/**
 * A request to show a clock time of the day in the video. `n` makes a repeat
 * of the same time a new request (the viewer may have moved on since).
 */
export type VideoAt = { ts: number; n?: number };

/**
 * The day's screenshots as one video, built on the server (ADR 0006). Today's
 * video is refreshed by the server about every 30 minutes while new
 * screenshots arrive, so the panel polls while it is open.
 */
export function TimelapsePlayer({ employeeId, from, to, today, videoAt = null }: {
  employeeId: string; from: number; to: number; today: boolean;
  /** Seek to the screenshot taken at (or just before) this unix time once the video is loaded. */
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
    <section className="timelapse" aria-label={t("timelapse.title")}>
      <div className="shots-heading">
        <div>
          <h3 className="timelapse-title"><Icon name="play" /> {t("timelapse.title")}</h3>
          <p className="muted">{today ? t("timelapse.hintToday") : t("timelapse.hint")}</p>
          <HowItWorks item={item} />
        </div>
        {list.data?.enabled ? (
          <button type="button" className="btn btn-sm" onClick={rebuild} disabled={building}>
            <Icon name="refresh" /> {item ? t("timelapse.rebuild") : t("timelapse.build")}
          </button>
        ) : null}
      </div>
      <ErrorNote error={list.error ?? rebuildError} onRetry={list.reload} />
      {item?.status === "ready" || (item?.built_at && item.status !== "failed") ? (
        <ReadyVideo item={item} videoAt={videoAt} />
      ) : building ? (
        <div className="timelapse-empty"><span className="spinner" /> {t("timelapse.building")}</div>
      ) : item?.status === "failed" ? (
        <div className="timelapse-empty">{t("timelapse.failed")}</div>
      ) : list.data ? (
        <div className="timelapse-empty muted">{t("timelapse.none")}</div>
      ) : null}
      {building && item?.built_at ? <p className="muted">{t("timelapse.refreshing")}</p> : null}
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
  // Older videos have no index; they keep the plain player.
  const timeline = item.timeline && item.timeline.length > 0 ? item.timeline : null;
  const ticks = useMemo(() => hourTicks(timeline), [timeline]);
  const clock = clockAtVideoTime(timeline, videoS);
  const clockHour = ticks.reduce<number | null>((hour, tick) => (clock !== null && tick.hourTs <= clock ? tick.hourTs : hour), null);
  const onTime = () => { if (video.current) setVideoS(video.current.currentTime); };
  const seekTo = (seconds: number) => {
    if (!video.current) return;
    video.current.currentTime = seconds;
    setVideoS(seconds);
  };

  // A clock time asked for from elsewhere on the page (the AI card's evidence).
  // Held until the video has its metadata: seeking an empty element is lost.
  const pendingSeek = useRef<number | null>(null);
  const applyPendingSeek = () => {
    const el = video.current;
    if (!el || pendingSeek.current === null || el.readyState < 1) return;
    const seconds = pendingSeek.current;
    pendingSeek.current = null;
    seekTo(seconds);
  };
  // Each request is honoured once, so the list's polling never drags the
  // viewer back to it.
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

  // Reload when the server rebuilt the day (built_at changes).
  useEffect(() => {
    let disposed = false;
    let objectUrl: string | null = null;
    setUrl(null);
    setFailed(false);
    fetchTimelapseObjectUrl(item.id).then((value) => {
      if (disposed) URL.revokeObjectURL(value);
      else { objectUrl = value; setUrl(value); }
    }).catch(() => { if (!disposed) setFailed(true); });
    return () => {
      disposed = true;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [item.id, item.built_at]);

  useEffect(() => {
    if (video.current) video.current.playbackRate = Number(speed);
  }, [speed, url]);

  const span = item.first_shot_at && item.last_shot_at
    ? `${fmtClock(toUnix(item.first_shot_at))} – ${fmtClock(toUnix(item.last_shot_at))}` : "";

  return (
    <div className="timelapse-ready">
      {failed ? (
        <div className="timelapse-empty">{t("timelapse.unavailable")}</div>
      ) : url ? (
        <div className="timelapse-stage">
          <video
            ref={video}
            className="timelapse-video"
            src={url}
            controls
            playsInline
            preload="auto"
            onTimeUpdate={timeline ? onTime : undefined}
            onSeeked={timeline ? onTime : undefined}
            onLoadedMetadata={onMetadata}
          />
          {clock !== null ? (
            <span className="timelapse-clock num" title={t("timelapse.clock")}>
              <Icon name="clock" label={t("timelapse.clock")} /> {fmtClock(clock)}
            </span>
          ) : null}
        </div>
      ) : (
        <div className="timelapse-empty"><span className="spinner" /></div>
      )}
      {url && ticks.length > 0 ? (
        <div className="timelapse-hours" role="group" aria-label={t("timelapse.hours")}>
          {ticks.map((tick) => (
            <button
              type="button"
              key={tick.hourTs}
              className="btn btn-sm btn-ghost num"
              aria-current={tick.hourTs === clockHour ? "true" : undefined}
              aria-label={t("timelapse.jumpTo", { time: fmtClock(tick.hourTs) })}
              onClick={() => seekTo(tick.seekS)}
            >
              {fmtClock(tick.hourTs)}
            </button>
          ))}
        </div>
      ) : null}
      <div className="timelapse-meta">
        <span className="muted">
          {t("timelapse.meta", { count: item.frame_count, span, length: fmtDuration(Math.round(item.duration_ms / 1000)), size: fmtBytes(item.byte_size) })}
          {item.built_at ? ` · ${t("timelapse.updated", { time: fmtClock(toUnix(item.built_at)) })}` : ""}
        </span>
        <div className="timelapse-actions">
          <Segmented<Speed>
            value={speed}
            onChange={setSpeed}
            label={t("timelapse.speed")}
            options={SPEEDS.map((s) => ({ value: s, label: `${s}×` }))}
          />
          {url ? (
            <a className="btn btn-sm" href={url} download={`timelapse-${item.day}.mp4`}>
              <Icon name="download" /> {t("timelapse.download")}
            </a>
          ) : null}
        </div>
      </div>
    </div>
  );
}

/** Plain explanation of what the day video is, so a short video for a long day
 * is not read as missing work. Numbers come from the video's own time index. */
function HowItWorks({ item }: { item?: Timelapse }) {
  const { t } = useTranslation("app");
  const c = videoCadence(item?.timeline);
  return (
    <div className="timelapse-explain" role="note">
      <Icon name="info" />
      <div>
        <strong>{t("timelapse.explainTitle")}</strong>
        <p>
          {c
            ? t("timelapse.explainNumbers", { interval: c.intervalMin, sec: c.secPerShot, perHour: c.secPerHour, total: fmtDuration(8 * c.secPerHour) })
            : t("timelapse.explainGeneric")}
        </p>
        <p>{t("timelapse.explainTip")}</p>
      </div>
    </div>
  );
}
