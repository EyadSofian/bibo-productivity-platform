import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { motion } from "framer-motion";
import type { OsStateReport } from "../api/types";
import { buildAxisTicks, buildStateBand, maxTicksFor, positionIn, type TimelineState } from "../lib/timeline";
import { fmtClock, fmtDuration, intlLocale } from "../lib/format";

function useWidth<T extends HTMLElement>() {
  const ref = useRef<T>(null);
  const [width, setWidth] = useState(0);
  useEffect(() => {
    const el = ref.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver((entries) => setWidth(entries[0]?.contentRect.width ?? 0));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  return [ref, width] as const;
}

const STATE_BG: Record<TimelineState, string> = {
  active: "bg-[#2563EB]",
  idle: "bg-[#F59E0B]",
  suspended: "bg-[#8B5CF6]",
  offline: "bg-[var(--state-offline)]",
};

const SPLIT_COLOR: Record<string, string> = {
  "fill-active": "bg-[#2563EB]",
  "fill-idle": "bg-[#F59E0B]",
  "fill-away": "bg-[#8B5CF6]",
  "fill-offline": "bg-slate-300 dark:bg-slate-700",
};

type Tip = { pct: number; title: string; body: string } | null;

function ChartTip({ tip }: { tip: Tip }) {
  if (!tip) return null;
  const clamped = Math.max(12, Math.min(88, tip.pct));
  return (
    <div
      className="pointer-events-none absolute -top-12 -translate-x-1/2 rtl:translate-x-1/2 z-30 px-3 py-1.5 rounded-xl bg-[var(--surface)] border border-[var(--border-strong)] shadow-lg whitespace-nowrap flex flex-col items-center"
      style={{ insetInlineStart: `${clamped}%` } as CSSProperties}
      role="presentation"
    >
      <strong className="text-xs font-bold text-[var(--ink)]">{tip.title}</strong>
      <span className="text-[11px] font-semibold text-[var(--brand)] num">{tip.body}</span>
    </div>
  );
}

/* ---------- day ribbon ---------- */

export function DayRibbon({
  report,
  from,
  to,
  now,
  compact = false,
}: {
  report: OsStateReport | null | undefined;
  from: number;
  to: number;
  now: number;
  compact?: boolean;
}) {
  const { t } = useTranslation();
  const [ref, width] = useWidth<HTMLDivElement>();
  const [tip, setTip] = useState<Tip>(null);
  const blocks = buildStateBand(report ?? null, from, to, now);
  const ticks = buildAxisTicks(from, to, intlLocale(), maxTicksFor(width || 600));
  const nowPct = now >= from && now <= to ? positionIn(from, to, now) * 100 : null;

  return (
    <figure className="m-0 flex flex-col gap-2">
      <div
        className={`relative w-full ${compact ? "h-4" : "h-9"} rounded-xl bg-[var(--surface-subtle)] border border-[var(--border)] overflow-visible`}
        ref={ref}
        onPointerLeave={() => setTip(null)}
      >
        <div className="absolute inset-0 rounded-xl overflow-hidden">
          {blocks.map((b) => {
            const start = positionIn(from, to, b.start) * 100;
            const w = positionIn(from, to, b.end) * 100 - start;
            return (
              <span
                key={`${b.state}-${b.start}`}
                className={`absolute inset-y-0 transition-opacity hover:opacity-85 cursor-pointer ${STATE_BG[b.state]}`}
                style={{ insetInlineStart: `${start}%`, width: `${w}%` } as CSSProperties}
                onPointerEnter={() =>
                  setTip({
                    pct: start + w / 2,
                    title: t(`state.${b.state}`),
                    body: `${fmtClock(b.start)} – ${fmtClock(b.end)} · ${fmtDuration(b.end - b.start)}`,
                  })
                }
              />
            );
          })}
          {nowPct !== null ? (
            <span
              className="absolute -inset-y-1 w-0.5 bg-rose-500 shadow-[0_0_8px_rgba(244,63,94,0.8)] z-10"
              style={{ insetInlineStart: `${nowPct}%` } as CSSProperties}
            />
          ) : null}
        </div>
        <ChartTip tip={tip} />
      </div>

      {!compact ? (
        <div className="relative h-5 text-[11px] font-semibold text-[var(--ink-3)] num" aria-hidden>
          {ticks.map((tick) => (
            <span
              key={tick.ts}
              className="absolute -translate-x-1/2 rtl:translate-x-1/2"
              style={{ insetInlineStart: `${positionIn(from, to, tick.ts) * 100}%` } as CSSProperties}
            >
              {tick.label}
            </span>
          ))}
        </div>
      ) : null}

      <table className="sr-only">
        <caption>{t("charts.ribbonCaption")}</caption>
        <thead>
          <tr>
            <th>{t("charts.state")}</th>
            <th>{t("charts.from")}</th>
            <th>{t("charts.to")}</th>
            <th>{t("charts.duration")}</th>
          </tr>
        </thead>
        <tbody>
          {blocks.map((b) => (
            <tr key={`${b.state}-${b.start}`}>
              <td>{t(`state.${b.state}`)}</td>
              <td>{fmtClock(b.start)}</td>
              <td>{fmtClock(b.end)}</td>
              <td>{fmtDuration(b.end - b.start)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </figure>
  );
}

/* ---------- hour bars (Image 2 inspired: hatched tracks + solid royal blue capsules) ---------- */

export type HourBar = { key: string | number; label: string; value: number; tip: string };

export function HourBars({
  bars,
  caption,
  valueLabel,
  format,
  color = "#3B5BFF",
  height = 200,
}: {
  bars: HourBar[];
  caption: string;
  valueLabel: string;
  format: (v: number) => string;
  color?: string;
  height?: number;
}) {
  const [tip, setTip] = useState<Tip>(null);
  const max = Math.max(1, ...bars.map((b) => b.value));
  const every = bars.length > 14 ? 3 : bars.length > 10 ? 2 : 1;

  return (
    <figure className="m-0 flex flex-col gap-3">
      <div
        className="relative flex items-end gap-2 sm:gap-3 pt-6 pb-1 px-1"
        style={{ height: height + 24 }}
        onPointerLeave={() => setTip(null)}
      >
        {/* Horizontal subtle guide lines */}
        <div className="pointer-events-none absolute inset-x-0 top-6 bottom-1 flex flex-col justify-between" aria-hidden>
          {[1, 0.5, 0].map((ratio) => (
            <div key={ratio} className="w-full border-b border-dashed border-[var(--border)] flex justify-end">
              {ratio === 1 ? (
                <span className="-mt-4 text-[11px] font-semibold text-[var(--ink-4)] num bg-[var(--surface)] px-1">
                  {format(max)}
                </span>
              ) : null}
            </div>
          ))}
        </div>

        {bars.map((b, i) => {
          const pct = (b.value / max) * 100;
          const barBg = color.startsWith("var(") ? color : color;
          return (
            <div
              key={b.key}
              className="relative flex-1 h-full flex items-end justify-center group cursor-pointer z-10"
              onPointerEnter={() =>
                setTip({
                  pct: ((i + 0.5) / bars.length) * 100,
                  title: b.label,
                  body: b.tip,
                })
              }
            >
              {/* Soft hatched pill track (Image 2 signature visual!) */}
              <div className="w-full max-w-[26px] h-full rounded-full bar-hatched flex items-end overflow-hidden p-0.5">
                {b.value > 0 ? (
                  <motion.span
                    initial={{ height: 0 }}
                    animate={{ height: `${Math.max(pct, 6)}%` }}
                    transition={{ duration: 0.45, delay: Math.min(i * 0.025, 0.35), ease: [0.16, 1, 0.3, 1] }}
                    className="w-full rounded-full transition-all duration-150 group-hover:brightness-110"
                    style={{
                      background:
                        barBg === "var(--chart-2)"
                          ? "linear-gradient(180deg, #FF7A1F 0%, #EA580C 100%)"
                          : "linear-gradient(180deg, #4F6DFF 0%, #2563EB 100%)",
                    }}
                  />
                ) : null}
              </div>
            </div>
          );
        })}

        <ChartTip tip={tip} />
      </div>

      <div className="flex items-center gap-2 sm:gap-3 px-1 text-[11px] font-semibold text-[var(--ink-3)] num" aria-hidden>
        {bars.map((b, i) => (
          <span key={b.key} className="flex-1 text-center truncate">
            {i % every === 0 ? b.label : ""}
          </span>
        ))}
      </div>

      <table className="sr-only">
        <caption>{caption}</caption>
        <thead>
          <tr>
            <th>{caption}</th>
            <th>{valueLabel}</th>
          </tr>
        </thead>
        <tbody>
          {bars.map((b) => (
            <tr key={b.key}>
              <td>{b.label}</td>
              <td>{format(b.value)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </figure>
  );
}

/* ---------- donut chart (Image 2 inspired: rounded arc ring with centered metric) ---------- */

export type DonutSegment = {
  key: string;
  label: string;
  value: number;
  color: string;
  display?: ReactNode;
};

export function DonutChart({
  segments,
  centerValue,
  centerLabel,
  caption,
  size = 168,
}: {
  segments: DonutSegment[];
  centerValue: ReactNode;
  centerLabel: string;
  caption: string;
  size?: number;
}) {
  const total = segments.reduce((s, x) => s + Math.max(0, x.value), 0);
  const stroke = 18;
  const r = (size - stroke) / 2;
  const c = 2 * Math.PI * r;
  let offset = 0;

  return (
    <figure className="m-0 flex flex-col items-center gap-5">
      <div className="relative flex items-center justify-center" style={{ width: size, height: size }}>
        <svg width={size} height={size} viewBox={`0 0 ${size} ${size}`} className="-rotate-90" role="img" aria-label={caption}>
          <circle
            cx={size / 2}
            cy={size / 2}
            r={r}
            fill="none"
            stroke="var(--border)"
            strokeWidth={stroke}
          />
          {total > 0
            ? segments.map((seg) => {
                const frac = Math.max(0, seg.value) / total;
                if (frac <= 0) return null;
                const dash = Math.max(0, frac * c - 4);
                const currentOffset = offset;
                offset += frac * c;
                return (
                  <motion.circle
                    key={seg.key}
                    cx={size / 2}
                    cy={size / 2}
                    r={r}
                    fill="none"
                    stroke={seg.color}
                    strokeWidth={stroke}
                    strokeLinecap="round"
                    strokeDasharray={`${dash} ${c}`}
                    initial={{ strokeDashoffset: c }}
                    animate={{ strokeDashoffset: -currentOffset }}
                    transition={{ duration: 0.7, ease: [0.16, 1, 0.3, 1] }}
                  />
                );
              })
            : null}
        </svg>
        <div className="absolute inset-0 flex flex-col items-center justify-center text-center px-4">
          <span className="text-2xl font-extrabold text-[var(--ink)] num leading-none">{centerValue}</span>
          <span className="text-xs font-semibold text-[var(--ink-3)] mt-1">{centerLabel}</span>
        </div>
      </div>

      <ul className="w-full list-none m-0 p-0 flex flex-col gap-2.5">
        {segments.map((seg) => (
          <li key={seg.key} className="flex items-center justify-between gap-3 text-sm">
            <span className="inline-flex items-center gap-2.5 text-[var(--ink-2)] font-medium">
              <span className="w-2.5 h-2.5 rounded-full shrink-0" style={{ backgroundColor: seg.color }} aria-hidden />
              <span>{seg.label}</span>
            </span>
            <strong className="font-bold text-[var(--ink)] num">{seg.display ?? seg.value}</strong>
          </li>
        ))}
      </ul>
    </figure>
  );
}

/* ---------- split bar ---------- */

export type SplitPart = { key: string; label: string; value: number; className: string; display: ReactNode };

export function SplitBar({ parts, caption }: { parts: SplitPart[]; caption: string }) {
  const total = parts.reduce((s, p) => s + p.value, 0);
  return (
    <figure className="m-0 flex flex-col gap-3.5">
      <div
        className="flex h-3.5 w-full rounded-full overflow-hidden bg-[var(--surface-subtle)] border border-[var(--border)] gap-0.5 p-0.5"
        role="img"
        aria-label={caption}
      >
        {total > 0
          ? parts
              .filter((p) => p.value > 0)
              .map((p) => (
                <span
                  key={p.key}
                  className={`h-full rounded-full transition-all duration-500 ${SPLIT_COLOR[p.className] ?? "bg-[var(--brand)]"}`}
                  style={{ flexGrow: p.value }}
                />
              ))
          : null}
      </div>
      <ul className="list-none m-0 p-0 grid grid-cols-2 sm:grid-cols-4 gap-2.5">
        {parts.map((p) => (
          <li
            key={p.key}
            className="flex items-center justify-between gap-2 px-3 py-2 rounded-xl bg-[var(--surface-subtle)] border border-[var(--border)] text-xs"
          >
            <span className="inline-flex items-center gap-2 min-w-0">
              <span className={`w-2.5 h-2.5 rounded-full shrink-0 ${SPLIT_COLOR[p.className] ?? "bg-[var(--brand)]"}`} aria-hidden />
              <span className="text-[var(--ink-2)] font-semibold truncate">{p.label}</span>
            </span>
            <strong className="font-extrabold text-[var(--ink)] num whitespace-nowrap shrink-0">{p.display}</strong>
          </li>
        ))}
      </ul>
    </figure>
  );
}
