import type { BrowserVisit } from "../api/types";

// Reading the AI day report for the layered card. Pure, so the rules (what is
// "higher than usual", which sentence leads, which page has a shot) are tested
// without rendering.

/** Text direction of the AI's prose, from the report's language. */
export function aiTextDir(language: string | null | undefined): "rtl" | "ltr" {
  return /^(ar|fa|he|ur)\b/i.test(language ?? "") ? "rtl" : "ltr";
}

/**
 * The first sentence of the summary: up to the first full stop, question or
 * exclamation mark (Latin or Arabic) that ends a word, or the first line.
 * "3.5 hours" does not end a sentence; the whole text comes back when there is
 * no boundary.
 */
export function firstSentence(text: string | null | undefined): string {
  const s = (text ?? "").trim();
  if (!s) return "";
  const line = s.split(/\n+/)[0].trim();
  const m = /^(.+?[.!?؟۔…])(?=\s|$)/su.exec(line);
  return (m ? m[1] : line).trim();
}

export type Polarity = "higher_better" | "lower_better" | "neutral";
export type Direction = "higher" | "lower" | "similar";
export type Tone = "good" | "bad" | "neutral";

export interface Comparison {
  direction: Direction;
  tone: Tone;
  /** The reference value it was compared against (normalized number). */
  reference: number;
}

/** Clock times (start, end) are similar within this many minutes either way. */
export const CLOCK_TOLERANCE_MIN = 15;

/**
 * Compares a day's value with a reference (the role's norm or the employee's
 * usual). Within ±tolerance of the reference (relative) is "similar"; pass
 * `absolute` for a fixed band instead (clock times, where 10% of the minutes
 * since midnight would be an hour). The tone says whether that is good for
 * this metric; neutral metrics are never colored. Null when either side is
 * missing.
 */
export function compareMetric(
  value: number | null | undefined,
  reference: number | null | undefined,
  polarity: Polarity,
  tolerance = 0.1,
  absolute?: number,
): Comparison | null {
  if (value == null || reference == null || !Number.isFinite(value) || !Number.isFinite(reference)) return null;
  const diff = value - reference;
  const band = absolute ?? Math.abs(reference) * tolerance;
  const direction: Direction = reference === 0 && absolute === undefined
    ? (value === 0 ? "similar" : diff > 0 ? "higher" : "lower")
    : Math.abs(diff) <= band + 1e-9 ? "similar" : diff > 0 ? "higher" : "lower";
  let tone: Tone = "neutral";
  if (direction !== "similar" && polarity !== "neutral") {
    const better = polarity === "higher_better" ? direction === "higher" : direction === "lower";
    tone = better ? "good" : "bad";
  }
  return { direction, tone, reference };
}

/**
 * Minutes after midnight of a clock value: "HH:MM" text, or a number that is
 * either hours (≤ 24, may be fractional) or minutes. Null when unreadable.
 */
export function clockMinutes(value: string | number | null | undefined): number | null {
  if (value == null || value === "") return null;
  if (typeof value === "number") {
    if (!Number.isFinite(value) || value < 0) return null;
    return value <= 24 ? Math.round(value * 60) : Math.round(value);
  }
  const m = /^(\d{1,2}):(\d{2})/.exec(value.trim());
  if (!m) {
    const n = Number(value);
    return Number.isFinite(n) ? clockMinutes(n) : null;
  }
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (h > 24 || min > 59) return null;
  return h * 60 + min;
}

/** A reference metric as a number (clock metrics as minutes after midnight). */
export function referenceNumber(value: string | number | null | undefined, clock = false): number | null {
  if (clock) return clockMinutes(value);
  if (value == null || value === "") return null;
  const n = typeof value === "number" ? value : Number(value);
  return Number.isFinite(n) ? n : null;
}

/** "HH:MM" from minutes after midnight. */
export function minutesToClock(minutes: number): string {
  const m = Math.max(0, Math.round(minutes));
  return `${String(Math.floor(m / 60) % 24).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
}

/**
 * Unix seconds of an "HH:MM" clock on the day that starts at `dayStart` (local
 * midnight, as the rest of the page uses). DST-safe: built from the local date.
 */
export function clockToUnix(dayStart: number, clock: string | null | undefined): number | null {
  const minutes = clockMinutes(clock ?? null);
  if (minutes === null) return null;
  const d = new Date(dayStart * 1000);
  d.setHours(Math.floor(minutes / 60), minutes % 60, 0, 0);
  return Math.floor(d.getTime() / 1000);
}

/** A URL in the form page-shot lookups compare: no fragment, no trailing slash. */
function normalizeUrl(url: string): string {
  return url.trim().replace(/#.*$/, "").replace(/\/+$/, "").toLowerCase();
}

/**
 * url → shot_id for the day's page visits that have a page shot. Keys hold
 * both the exact URL and a normalized form; the latest shot of a page wins.
 */
export function pageShotIndex(visits: readonly BrowserVisit[]): Map<string, string> {
  const index = new Map<string, string>();
  for (const v of [...visits].sort((a, b) => a.ts - b.ts)) {
    if (!v.shot_id || !v.url) continue;
    index.set(v.url, v.shot_id);
    index.set(normalizeUrl(v.url), v.shot_id);
  }
  return index;
}

export function shotForUrl(index: ReadonlyMap<string, string> | null | undefined, url: string | null | undefined): string | null {
  if (!index || !url) return null;
  return index.get(url) ?? index.get(normalizeUrl(url)) ?? null;
}
