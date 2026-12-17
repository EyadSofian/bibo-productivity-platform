import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { reportDayTasks, reportScreenshots } from "../api/endpoints";
import type { RecordingAsset } from "../api/media";
import type { ActivityResponse, BrowserVisit, OsStateReport } from "../api/types";
import type { Span } from "../lib/dayModel";
import { fmtLongDay } from "../lib/format";
import { buildRecapScenes } from "../lib/recapScenes";
import { Icon } from "../ui/Icon";

export function DayRecapPanel({ employeeId, businessId, name, day, activity, visits, states, recordings, active }: {
  employeeId: string;
  businessId: string | null;
  name: string;
  day: Span;
  activity: ActivityResponse;
  visits: BrowserVisit[];
  states: OsStateReport | null;
  recordings: RecordingAsset[];
  active: boolean;
}) {
  const { t, i18n } = useTranslation("app");
  const [pending, setPending] = useState(false);
  const videoRef = useRef<HTMLVideoElement>(null);
  const [failed, setFailed] = useState(false);
  const [result, setResult] = useState<{ url: string; extension: string } | null>(null);
  const job = useRef<AbortController | null>(null);
  useEffect(() => () => job.current?.abort(), []);
  useEffect(() => () => { if (result) URL.revokeObjectURL(result.url); }, [result]);

  useEffect(() => { if (!active) videoRef.current?.pause(); }, [active]);

  const generate = async () => {
    if (job.current) return;
    const controller = new AbortController();
    job.current = controller;
    setPending(true);
    setFailed(false);
    const { signal } = controller;
    try {
      const [sessions, latest, renderer] = await Promise.all([
        businessId ? reportDayTasks(employeeId, businessId, day.start, day.end).then((r) => r.sessions).catch(() => null) : null,
        reportScreenshots(employeeId, day.start, day.end, 200).then((r) => r.screenshots).catch(() => []),
        import("../lib/recapVideo"),
      ]);
      if (signal.aborted) return;
      // A busy afternoon can fill the listing. Read the earlier half separately
      // so the highlight selection can still use captures from the morning.
      const earlier = latest.length === 200 ? await reportScreenshots(
        employeeId, day.start, Math.floor((day.start + day.end) / 2), 200,
      ).then((r) => r.screenshots).catch(() => []) : [];
      if (signal.aborted) return;
      const shots = [...new Map([...earlier, ...latest].map((shot) => [shot.client_uuid, shot])).values()];
      const date = fmtLongDay(new Date(day.start * 1000));
      const scenes = buildRecapScenes({ name, date, day, activity, visits, states, sessions, shots, recordings, t });
      const { blob, extension } = await renderer.renderRecapVideo(scenes, {
        date,
        rtl: i18n.dir() === "rtl",
        noFrame: t("dayRecap.noMatch"),
        noEntries: t("dayRecap.noEntries"),
        dayNumbers: t("dayRecap.dayNumbers"),
      }, signal);
      if (!signal.aborted) setResult({ url: URL.createObjectURL(blob), extension });
    } catch {
      if (!signal.aborted) setFailed(true);
    } finally {
      if (!signal.aborted) {
        job.current = null;
        setPending(false);
      }
    }
  };

  return (
    <div className="day-feature">
      <div className="day-feature-head">
        <div>
          <h3>{t("dayRecap.title")}</h3>
          <p className="muted">{t("dayRecap.hint")}</p>
        </div>
        <button type="button" className="btn btn-primary" disabled={pending} onClick={() => void generate()}>
          {pending ? <span className="spinner" /> : <Icon name="play" />}
          {t(pending ? "dayRecap.generating" : "dayRecap.generate")}
        </button>
      </div>
      {pending ? <p role="status" className="muted">{t("dayRecap.wait")}</p> : null}
      {failed ? <p role="alert" className="alert alert-warn">{t("dayRecap.failed")}</p> : null}
      {result ? (
        <div className="day-recap-result">
          <video width={720} height={1280} ref={videoRef} src={result.url} controls playsInline aria-label={t("dayRecap.title")} />
          <a className="btn btn-sm" href={result.url} download={`bibo-day-${day.start}.${result.extension}`}>
            <Icon name="download" />{t("dayRecap.download")}
          </a>
        </div>
      ) : null}
    </div>
  );
}
