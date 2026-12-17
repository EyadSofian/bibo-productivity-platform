import { useEffect, useId, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { motion, AnimatePresence } from "framer-motion";
import type { PresenceState } from "../api/types";
import { fmtDay, initials } from "../lib/format";
import { addDays, isoDate, isSameDay, parseIsoDate } from "../lib/day";
import { Icon, type IconName } from "./Icon";

/* ---------- tone palette (inspired by Image 2 circular icon badges) ---------- */

export type Tone = "blue" | "emerald" | "orange" | "rose" | "violet" | "slate";

const TONE_CIRCLE: Record<Tone, string> = {
  blue: "bg-[#3B5BFF] text-white shadow-[0_6px_16px_-4px_rgba(59,91,255,0.45)]",
  emerald: "bg-[#10B981] text-white shadow-[0_6px_16px_-4px_rgba(16,185,129,0.4)]",
  orange: "bg-[#FF6500] text-white shadow-[0_6px_16px_-4px_rgba(255,101,0,0.42)]",
  rose: "bg-[#F43F5E] text-white shadow-[0_6px_16px_-4px_rgba(244,63,94,0.4)]",
  violet: "bg-[#7C3AED] text-white shadow-[0_6px_16px_-4px_rgba(124,58,237,0.4)]",
  slate: "bg-slate-600 text-white shadow-[0_6px_16px_-4px_rgba(71,85,105,0.3)]",
};

const TONE_SOFT: Record<Tone, string> = {
  blue: "bg-blue-50 text-blue-700 border-blue-200/80 dark:bg-blue-500/15 dark:text-blue-300 dark:border-blue-500/25",
  emerald: "bg-emerald-50 text-emerald-700 border-emerald-200/80 dark:bg-emerald-500/15 dark:text-emerald-300 dark:border-emerald-500/25",
  orange: "bg-orange-50 text-orange-700 border-orange-200/80 dark:bg-orange-500/15 dark:text-orange-300 dark:border-orange-500/25",
  rose: "bg-rose-50 text-rose-700 border-rose-200/80 dark:bg-rose-500/15 dark:text-rose-300 dark:border-rose-500/25",
  violet: "bg-violet-50 text-violet-700 border-violet-200/80 dark:bg-violet-500/15 dark:text-violet-300 dark:border-violet-500/25",
  slate: "bg-slate-100 text-slate-700 border-slate-200/80 dark:bg-slate-800 dark:text-slate-300 dark:border-slate-700",
};

export function Badge({
  tone = "slate",
  children,
  className = "",
  title,
}: {
  tone?: Tone;
  children: ReactNode;
  className?: string;
  title?: string;
}) {
  return (
    <span
      title={title}
      className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-semibold border whitespace-nowrap ${TONE_SOFT[tone]} ${className}`.trim()}
    >
      {children}
    </span>
  );
}

/* ---------- avatar ---------- */

const AVATAR_PALETTES = [
  "from-blue-500 to-indigo-600",
  "from-emerald-500 to-teal-600",
  "from-orange-500 to-amber-600",
  "from-violet-500 to-purple-600",
  "from-rose-500 to-pink-600",
  "from-cyan-500 to-blue-600",
  "from-indigo-500 to-blue-700",
  "from-fuchsia-500 to-purple-600",
];

function paletteFor(seed: string): string {
  let h = 0;
  for (const ch of seed) h = (h * 31 + ch.codePointAt(0)!) >>> 0;
  return AVATAR_PALETTES[h % AVATAR_PALETTES.length];
}

const AVATAR_SIZE = {
  sm: "w-9 h-9 text-xs rounded-full",
  md: "w-10 h-10 text-sm rounded-full",
  lg: "w-12 h-12 text-base rounded-2xl",
  xl: "w-16 h-16 text-xl rounded-2xl",
};

export function dotClass(state: PresenceState | null | undefined): string {
  switch (state) {
    case "active":
      return "dot-active";
    case "idle":
      return "dot-idle";
    case "online":
      return "dot-online";
    default:
      return "";
  }
}

const STATUS_RING: Record<PresenceState, string> = {
  active: "bg-emerald-500 dot-pulse-ok",
  idle: "bg-amber-400",
  online: "bg-blue-500",
  offline: "bg-slate-400",
};

export function Avatar({
  name,
  size = "md",
  status,
}: {
  name: string;
  size?: "sm" | "md" | "lg" | "xl";
  status?: PresenceState | null;
}) {
  return (
    <span
      className={`relative inline-flex items-center justify-center shrink-0 font-bold text-white bg-gradient-to-br shadow-sm select-none ${paletteFor(name)} ${AVATAR_SIZE[size]}`}
      aria-hidden
    >
      {initials(name)}
      {status ? (
        <span
          className={`absolute -bottom-0.5 -end-0.5 w-3 h-3 rounded-full ring-2 ring-[var(--surface)] ${STATUS_RING[status]}`}
        />
      ) : null}
    </span>
  );
}

/* ---------- presence ---------- */

export function PresenceBadge({ state }: { state: PresenceState | null | undefined }) {
  const { t } = useTranslation();
  const s = state ?? "offline";
  const tone: Tone = s === "active" ? "emerald" : s === "idle" ? "orange" : s === "online" ? "blue" : "slate";
  const dot = s === "active" ? "bg-emerald-500 dot-pulse-ok" : s === "idle" ? "bg-amber-500" : s === "online" ? "bg-blue-500" : "bg-slate-400";
  return (
    <Badge tone={tone}>
      <span className={`w-2 h-2 rounded-full ${dot}`} aria-hidden />
      {t(`presence.${s}`)}
    </Badge>
  );
}

/* ---------- card & KPI ---------- */

export function Card({
  title,
  sub,
  icon,
  iconTone = "blue",
  actions,
  children,
  className = "",
  id,
}: {
  title?: ReactNode;
  sub?: ReactNode;
  icon?: IconName;
  iconTone?: Tone;
  actions?: ReactNode;
  children: ReactNode;
  className?: string;
  id?: string;
}) {
  const headingId = useId();
  return (
    <section
      className={`surface-card p-5 sm:p-6 ${className}`.trim()}
      aria-labelledby={title ? headingId : undefined}
      id={id}
    >
      {title || actions ? (
        <header className="flex flex-wrap items-start justify-between gap-3 mb-5">
          <div className="flex items-center gap-3 min-w-0">
            {icon ? (
              <span className={`w-10 h-10 rounded-xl flex items-center justify-center shrink-0 border ${TONE_SOFT[iconTone]}`}>
                <Icon name={icon} size={19} />
              </span>
            ) : null}
            <div className="min-w-0">
              {title ? (
                <h2 className="text-[1.0625rem] font-bold text-[var(--ink)] leading-snug" id={headingId}>
                  {title}
                </h2>
              ) : null}
              {sub ? <p className="text-xs sm:text-sm text-[var(--ink-3)] mt-0.5 leading-relaxed">{sub}</p> : null}
            </div>
          </div>
          {actions ? <div className="flex flex-wrap items-center gap-2 shrink-0">{actions}</div> : null}
        </header>
      ) : null}
      {children}
    </section>
  );
}

export function Kpi({
  icon,
  label,
  value,
  unit,
  foot,
  accent = false,
  tone,
  badge,
  loading = false,
  onClick,
  controls,
}: {
  icon: IconName;
  label: string;
  value: ReactNode;
  unit?: string;
  foot?: ReactNode;
  accent?: boolean;
  tone?: Tone;
  badge?: { text: string; tone?: Tone };
  loading?: boolean;
  onClick?: () => void;
  controls?: string;
}) {
  const resolvedTone: Tone = tone ?? (accent ? "orange" : "blue");
  const inner = (
    <>
      <span className="flex items-center gap-3">
        <span
          className={`w-11 h-11 rounded-full flex items-center justify-center shrink-0 transition-transform duration-200 group-hover:scale-105 ${TONE_CIRCLE[resolvedTone]}`}
        >
          <Icon name={icon} size={20} />
        </span>
        <span className="text-sm font-semibold text-[var(--ink-2)] leading-snug">{label}</span>
      </span>

      {loading ? (
        <span className="block h-9 w-3/5 rounded-xl skeleton-shimmer" />
      ) : (
        <span className="flex items-baseline justify-between gap-2 flex-wrap">
          <span className="text-[1.75rem] font-extrabold tracking-tight text-[var(--ink)] num leading-none flex items-baseline gap-1.5">
            <span>{value}</span>
            {unit ? <small className="text-sm font-semibold text-[var(--ink-3)]">{unit}</small> : null}
          </span>
          {badge ? (
            <Badge tone={badge.tone ?? "emerald"} className="num text-[11px] px-2 py-0.5">
              {badge.text}
            </Badge>
          ) : null}
        </span>
      )}

      {foot ? <span className="block text-xs font-medium text-[var(--ink-3)] leading-relaxed">{foot}</span> : null}
    </>
  );

  if (onClick) {
    return (
      <button
        type="button"
        onClick={onClick}
        aria-controls={controls}
        className="w-full text-start surface-card surface-card-interactive p-5 flex flex-col justify-between gap-3.5 group hover:-translate-y-0.5 cursor-pointer"
      >
        {inner}
      </button>
    );
  }
  return (
    <div className="surface-card surface-card-interactive p-5 flex flex-col justify-between gap-3.5 group hover:-translate-y-0.5">
      {inner}
    </div>
  );
}

/* ---------- states ---------- */

export function Empty({
  icon = "sparkle",
  title,
  children,
  action,
}: {
  icon?: IconName;
  title: string;
  children?: ReactNode;
  action?: ReactNode;
}) {
  return (
    <div className="flex flex-col items-center justify-center text-center py-12 px-6 rounded-2xl bg-[var(--surface-subtle)] border border-dashed border-[var(--border-strong)]">
      <div className="relative mb-4">
        <span className="w-16 h-16 rounded-2xl bg-gradient-to-br from-blue-50 to-indigo-100 dark:from-blue-500/20 dark:to-indigo-500/20 border border-blue-200/70 dark:border-blue-400/20 flex items-center justify-center text-[var(--brand)] shadow-sm">
          <Icon name={icon} size={28} />
        </span>
      </div>
      <p className="text-base font-bold text-[var(--ink)]">{title}</p>
      {children ? <p className="text-sm text-[var(--ink-3)] mt-1.5 max-w-md leading-relaxed">{children}</p> : null}
      {action ? <div className="mt-5">{action}</div> : null}
    </div>
  );
}

export function ErrorNote({ error, onRetry }: { error: unknown; onRetry?: () => void }) {
  const { t } = useTranslation();
  if (!error) return null;
  const status = typeof error === "object" && error && "status" in error ? (error as { status: number }).status : 0;
  const message =
    status === 403 ? t("errors.forbidden") : status === 0 ? t("errors.network") : t("errors.generic");
  return (
    <div className="alert alert-danger items-center" role="alert">
      <Icon name="alert" size={18} />
      <span className="flex-1 font-medium">{message}</span>
      {onRetry ? (
        <button type="button" className="btn btn-sm" onClick={onRetry}>
          {t("actions.retry")}
        </button>
      ) : null}
    </div>
  );
}

export function Skeleton({ height = 16, width = "100%", radius = 10 }: { height?: number; width?: number | string; radius?: number }) {
  return <span className="block skeleton-shimmer" style={{ height, width, borderRadius: radius }} />;
}

export function LoadingRows({ rows = 5 }: { rows?: number }) {
  return (
    <div className="grid gap-3.5 py-2" aria-busy="true">
      {Array.from({ length: rows }, (_, i) => (
        <div key={i} className="flex items-center gap-3.5">
          <Skeleton height={38} width={38} radius={19} />
          <div className="flex-1 grid gap-2">
            <Skeleton height={13} width={`${62 - (i % 4) * 7}%`} />
            <Skeleton height={9} width={`${38 + (i % 3) * 8}%`} />
          </div>
        </div>
      ))}
    </div>
  );
}

/* ---------- dialog ---------- */

export function Dialog({
  open,
  onClose,
  title,
  children,
  wide = false,
}: {
  open: boolean;
  onClose: () => void;
  title: string;
  children: ReactNode;
  wide?: boolean;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const { t } = useTranslation();
  const titleId = useId();

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (open && !el.open) {
      if (typeof el.showModal === "function") el.showModal();
      else el.setAttribute("open", "");
    } else if (!open && el.open) {
      if (typeof el.close === "function") el.close();
      else el.removeAttribute("open");
    }
  }, [open]);

  return (
    <dialog
      ref={ref}
      className={`wf-dialog${wide ? " wf-dialog-wide" : ""}`}
      aria-labelledby={titleId}
      onClose={onClose}
      onCancel={onClose}
      {...({ closedby: "any" } as Record<string, string>)}
    >
      {open ? (
        <div className="flex flex-col max-h-[calc(100dvh-48px)]">
          <div className="flex items-center justify-between gap-4 px-6 py-4 border-b border-[var(--border)] bg-[var(--surface-subtle)]">
            <h2 className="text-lg font-bold text-[var(--ink)] leading-snug" id={titleId}>
              {title}
            </h2>
            <button
              type="button"
              className="btn btn-ghost btn-icon btn-sm rounded-full"
              onClick={onClose}
              aria-label={t("actions.close")}
            >
              <Icon name="x" size={18} />
            </button>
          </div>
          <div className="p-6 overflow-y-auto">{children}</div>
        </div>
      ) : null}
    </dialog>
  );
}

/* ---------- controls ---------- */

export function Toggle({
  checked,
  onChange,
  label,
  disabled,
}: {
  checked: boolean;
  onChange: (next: boolean) => void;
  label: ReactNode;
  disabled?: boolean;
}) {
  return (
    <label className={`relative inline-flex items-center gap-3 select-none ${disabled ? "opacity-50 cursor-not-allowed" : "cursor-pointer"}`}>
      <input
        type="checkbox"
        role="switch"
        className="sr-only peer"
        checked={checked}
        disabled={disabled}
        onChange={(e) => onChange(e.target.checked)}
      />
      <span
        aria-hidden
        className={`relative w-11 h-6 rounded-full transition-colors duration-200 shrink-0 peer-focus-visible:ring-2 peer-focus-visible:ring-[var(--brand)] peer-focus-visible:ring-offset-2 ${
          checked ? "bg-[var(--brand)]" : "bg-slate-300 dark:bg-slate-700"
        }`}
      >
        <span
          className={`absolute top-0.5 start-0.5 w-5 h-5 rounded-full bg-white shadow-sm transition-transform duration-200 ${
            checked ? "ltr:translate-x-5 rtl:-translate-x-5" : "translate-x-0"
          }`}
        />
      </span>
      <span className="text-sm font-medium text-[var(--ink)]">{label}</span>
    </label>
  );
}

export function Segmented<T extends string>({
  value,
  options,
  onChange,
  label,
}: {
  value: T;
  options: Array<{ value: T; label: string }>;
  onChange: (v: T) => void;
  label: string;
}) {
  const uid = useId();
  return (
    <div
      className="inline-flex items-center gap-1 p-1 rounded-xl bg-[var(--surface-subtle)] border border-[var(--border)]"
      role="group"
      aria-label={label}
    >
      {options.map((o) => {
        const active = o.value === value;
        return (
          <button
            key={o.value}
            type="button"
            aria-pressed={active}
            onClick={() => onChange(o.value)}
            className={`relative px-3.5 py-1.5 rounded-lg text-xs sm:text-sm font-semibold transition-colors ${
              active ? "text-[var(--brand)]" : "text-[var(--ink-3)] hover:text-[var(--ink)]"
            }`}
          >
            {active ? (
              <motion.span
                layoutId={`seg-${uid}`}
                transition={{ type: "spring", stiffness: 500, damping: 36 }}
                className="absolute inset-0 rounded-lg bg-[var(--surface)] shadow-sm border border-[var(--border)]"
              />
            ) : null}
            <span className="relative z-10">{o.label}</span>
          </button>
        );
      })}
    </div>
  );
}

export function Tabs<T extends string>({
  value,
  tabs,
  onChange,
  label,
}: {
  value: T;
  tabs: Array<{ value: T; label: string; icon?: IconName; count?: number }>;
  onChange: (v: T) => void;
  label: string;
}) {
  return (
    <div
      className="flex items-center gap-1.5 p-1.5 rounded-2xl bg-[var(--surface-subtle)] border border-[var(--border)] overflow-x-auto mb-5"
      role="tablist"
      aria-label={label}
    >
      {tabs.map((tab) => {
        const active = tab.value === value;
        return (
          <button
            key={tab.value}
            type="button"
            role="tab"
            aria-selected={active}
            onClick={() => onChange(tab.value)}
            className={`relative inline-flex items-center gap-2 px-4 py-2.5 rounded-xl text-sm font-semibold whitespace-nowrap transition-all duration-200 ${
              active
                ? "bg-gradient-to-r from-[#3B5BFF] to-[#2563EB] text-white shadow-[0_6px_16px_-4px_rgba(37,99,235,0.5)]"
                : "text-[var(--ink-2)] hover:text-[var(--ink)] hover:bg-[var(--surface-hover)]"
            }`}
          >
            {tab.icon ? <Icon name={tab.icon} size={16} /> : null}
            <span>{tab.label}</span>
            {typeof tab.count === "number" ? (
              <span
                className={`px-1.5 py-0.5 rounded-full text-[11px] font-bold num ${
                  active ? "bg-white/20 text-white" : "bg-[var(--surface)] text-[var(--ink-3)] border border-[var(--border)]"
                }`}
              >
                {tab.count}
              </span>
            ) : null}
          </button>
        );
      })}
    </div>
  );
}

/* ---------- day navigator ---------- */

export function DayNav({ value, onChange }: { value: Date; onChange: (d: Date) => void }) {
  const { t } = useTranslation();
  const today = new Date();
  const isToday = isSameDay(value, today);
  return (
    <div
      className="inline-flex items-center gap-1 p-1 rounded-xl bg-[var(--surface-subtle)] border border-[var(--border)]"
      role="group"
      aria-label={t("day.label")}
    >
      <button
        type="button"
        className="w-8 h-8 rounded-lg inline-flex items-center justify-center text-[var(--ink-2)] hover:bg-[var(--surface)] hover:text-[var(--ink)] transition-colors"
        onClick={() => onChange(addDays(value, -1))}
        aria-label={t("day.previous")}
      >
        <Icon name="chevronLeft" size={16} className="flip-rtl" />
      </button>
      <span className="relative inline-flex items-center gap-2 px-3 py-1 rounded-lg bg-[var(--surface)] border border-[var(--border)] text-sm font-bold text-[var(--ink)] shadow-2xs cursor-pointer">
        <Icon name="calendar" size={15} className="text-[var(--brand)]" />
        <span>{isToday ? t("day.today") : fmtDay(value)}</span>
        <input
          type="date"
          aria-label={t("day.pick")}
          value={isoDate(value)}
          max={isoDate(today)}
          onChange={(e) => e.target.value && onChange(parseIsoDate(e.target.value))}
          className="absolute inset-0 opacity-0 cursor-pointer"
        />
      </span>
      <button
        type="button"
        className="w-8 h-8 rounded-lg inline-flex items-center justify-center text-[var(--ink-2)] hover:bg-[var(--surface)] hover:text-[var(--ink)] disabled:opacity-40 transition-colors"
        onClick={() => onChange(addDays(value, 1))}
        disabled={isToday}
        aria-label={t("day.next")}
      >
        <Icon name="chevronRight" size={16} className="flip-rtl" />
      </button>
    </div>
  );
}

/* ---------- usage list (apps & sites) ---------- */

export type UsageItem = {
  key: string;
  name: string;
  seconds: number;
  meta?: string;
  glyph?: IconName;
  detail?: UsageDetail[];
};

export type UsageDetail = {
  key: string;
  primary: string;
  secondary?: string;
  value: string;
  href?: string | null;
  action?: { onClick: () => void; label: string; icon: IconName };
};

function appBadgeStyle(name: string, isSite: boolean): { bg: string; icon?: IconName } {
  const n = name.toLowerCase();
  if (n.includes("chatgpt") || n.includes("claude") || n.includes("gemini") || n.includes("copilot")) {
    return { bg: "bg-violet-100 text-violet-700 dark:bg-violet-500/20 dark:text-violet-300", icon: "sparkle" };
  }
  if (n.includes("code") || n.includes("terminal") || n.includes("cursor") || n.includes("github") || n.includes("gitlab")) {
    return { bg: "bg-blue-100 text-blue-700 dark:bg-blue-500/20 dark:text-blue-300", icon: "laptop" };
  }
  if (n.includes("slack") || n.includes("zoom") || n.includes("teams") || n.includes("meet") || n.includes("whatsapp")) {
    return { bg: "bg-emerald-100 text-emerald-700 dark:bg-emerald-500/20 dark:text-emerald-300", icon: "phone" };
  }
  if (n.includes("figma") || n.includes("photoshop") || n.includes("illustrator")) {
    return { bg: "bg-pink-100 text-pink-700 dark:bg-pink-500/20 dark:text-pink-300", icon: "layers" };
  }
  if (n.includes("excel") || n.includes("sheets") || n.includes("word") || n.includes("notion") || n.includes("linear")) {
    return { bg: "bg-amber-100 text-amber-700 dark:bg-amber-500/20 dark:text-amber-300", icon: "kanban" };
  }
  if (isSite) {
    return { bg: "bg-orange-100 text-orange-700 dark:bg-orange-500/20 dark:text-orange-300", icon: "globe" };
  }
  return { bg: "bg-blue-50 text-blue-700 dark:bg-blue-500/15 dark:text-blue-300" };
}

export function UsageList({
  items,
  total,
  format,
  limit = 8,
  barColor,
  emptyTitle,
  compact = false,
}: {
  items: UsageItem[];
  total: number;
  format: (seconds: number) => string;
  limit?: number;
  barColor?: string;
  emptyTitle: string;
  compact?: boolean;
}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState<string | null>(null);
  const [all, setAll] = useState(false);

  if (items.length === 0) return <Empty icon="app" title={emptyTitle} />;
  const max = Math.max(...items.map((i) => i.seconds), 1);
  const shown = all ? items : items.slice(0, limit);

  return (
    <div className="flex flex-col gap-1.5">
      <ul className="flex flex-col gap-2 list-none p-0 m-0">
        {shown.map((item) => {
          const share = total > 0 ? Math.round((item.seconds / total) * 100) : 0;
          const expandable = Boolean(item.detail && item.detail.length);
          const isOpen = open === item.key;
          const badge = appBadgeStyle(item.name, item.glyph === "globe");

          const rowContent = (
            <div className={`flex items-center ${compact ? "gap-2.5" : "gap-3.5"} w-full text-start`}>
              <span
                className={`${compact ? "w-8 h-8 rounded-lg text-xs" : "w-10 h-10 rounded-xl text-sm"} flex items-center justify-center shrink-0 font-bold ${badge.bg}`}
              >
                {item.glyph ? (
                  <Icon name={badge.icon ?? item.glyph} size={compact ? 15 : 18} />
                ) : badge.icon ? (
                  <Icon name={badge.icon} size={compact ? 15 : 18} />
                ) : (
                  initials(item.name).slice(0, 1)
                )}
              </span>

              <div className="flex-1 min-w-0">
                <div className="flex items-start justify-between gap-2 mb-1.5">
                  <div className="min-w-0 flex-1">
                    <span className="block font-bold text-xs sm:text-sm text-[var(--ink)] truncate leading-snug">
                      <bdi>{item.name}</bdi>
                    </span>
                    {item.meta ? (
                      <span className="block text-[11px] font-medium text-[var(--ink-3)] truncate mt-0.5">{item.meta}</span>
                    ) : null}
                  </div>
                  <div className="flex items-center gap-1.5 shrink-0 pt-0.5">
                    <span className="text-xs font-bold text-[var(--ink)] num whitespace-nowrap">{format(item.seconds)}</span>
                    {!compact ? (
                      <span className="text-[11px] font-semibold text-[var(--ink-3)] bg-[var(--surface-subtle)] border border-[var(--border)] px-1.5 py-0.5 rounded-md num">
                        {share}%
                      </span>
                    ) : null}
                    {expandable ? (
                      <Icon
                        name="chevronDown"
                        size={15}
                        className={`text-[var(--ink-3)] transition-transform duration-200 ${isOpen ? "rotate-180" : ""}`}
                      />
                    ) : null}
                  </div>
                </div>
                <div className="h-2 w-full rounded-full bg-[var(--surface-subtle)] overflow-hidden" aria-hidden>
                  <div
                    className="h-full rounded-full transition-all duration-500"
                    style={{
                      width: `${Math.max(2, (item.seconds / max) * 100)}%`,
                      background: barColor ?? "linear-gradient(90deg, #3B5BFF, #2563EB)",
                    } as CSSProperties}
                  />
                </div>
              </div>
            </div>
          );

          return (
            <li key={item.key} className="rounded-2xl border border-transparent hover:border-[var(--border)] transition-colors">
              {expandable ? (
                <button
                  type="button"
                  aria-expanded={isOpen}
                  onClick={() => setOpen(isOpen ? null : item.key)}
                  className="w-full p-2.5 rounded-2xl hover:bg-[var(--surface-subtle)] transition-colors text-start"
                >
                  {rowContent}
                </button>
              ) : (
                <div className="p-2.5 rounded-2xl hover:bg-[var(--surface-subtle)] transition-colors">{rowContent}</div>
              )}

              <AnimatePresence initial={false}>
                {expandable && isOpen ? (
                  <motion.ul
                    initial={{ opacity: 0, height: 0 }}
                    animate={{ opacity: 1, height: "auto" }}
                    exit={{ opacity: 0, height: 0 }}
                    transition={{ duration: 0.2 }}
                    className="overflow-hidden list-none m-0 px-3 pb-3 pt-1 flex flex-col gap-1.5"
                  >
                    {item.detail!.map((d) =>
                      d.action ? (
                        <li
                          key={d.key}
                          className="flex items-center justify-between gap-3 px-3 py-2 rounded-xl bg-[var(--surface-subtle)] border border-[var(--border)] text-xs sm:text-sm"
                        >
                          <div className="min-w-0 flex-1">
                            <button
                              type="button"
                              onClick={d.action.onClick}
                              title={d.action.label}
                              className="inline-flex items-center gap-2 font-semibold text-[var(--brand)] hover:underline max-w-full"
                            >
                              <Icon name={d.action.icon} size={15} label={d.action.label} />
                              <span className="truncate">{d.primary}</span>
                            </button>
                            {d.secondary ? (
                              <span className="block text-xs text-[var(--ink-3)] truncate ltr mt-0.5">{d.secondary}</span>
                            ) : null}
                          </div>
                          <div className="flex items-center gap-1.5 shrink-0">
                            {d.href ? (
                              <a
                                className="btn btn-ghost btn-icon btn-sm"
                                href={d.href}
                                target="_blank"
                                rel="noreferrer noopener"
                                aria-label={t("actions.openSite", { name: d.primary })}
                                title={t("actions.openSite", { name: d.primary })}
                              >
                                <Icon name="external" size={14} />
                              </a>
                            ) : null}
                            <span className="num text-xs font-semibold text-[var(--ink-3)]">{d.value}</span>
                          </div>
                        </li>
                      ) : (
                        <li
                          key={d.key}
                          className="flex items-center justify-between gap-3 px-3 py-2 rounded-xl bg-[var(--surface-subtle)] border border-[var(--border)] text-xs sm:text-sm"
                        >
                          <div className="min-w-0 flex-1">
                            {d.href ? (
                              <a
                                href={d.href}
                                target="_blank"
                                rel="noreferrer noopener"
                                className="font-semibold text-[var(--brand)] hover:underline block truncate"
                              >
                                {d.primary}
                              </a>
                            ) : (
                              <span className="font-medium text-[var(--ink)] block truncate">{d.primary}</span>
                            )}
                            {d.secondary ? (
                              <span className="block text-xs text-[var(--ink-3)] truncate ltr mt-0.5">{d.secondary}</span>
                            ) : null}
                          </div>
                          <span className="num text-xs font-semibold text-[var(--ink-3)] shrink-0">{d.value}</span>
                        </li>
                      ),
                    )}
                  </motion.ul>
                ) : null}
              </AnimatePresence>
            </li>
          );
        })}
      </ul>

      {items.length > limit ? (
        <button
          type="button"
          className="btn btn-ghost btn-sm self-start mt-1 text-[var(--brand)]"
          onClick={() => setAll(!all)}
        >
          {all ? t("actions.showLess") : t("actions.showAll", { count: items.length })}
        </button>
      ) : null}
    </div>
  );
}
