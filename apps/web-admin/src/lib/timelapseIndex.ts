import type { TimelapseIndexEntry } from "../api/types";

// Reading the day video's time index.
//
// The server builds the day's screenshots into one video and returns, for each
// screenshot, where its slide starts in the video. That lets the player say
// what time of day is on screen and jump to an hour. Pure, so the arithmetic is
// tested without a <video>.

/**
 * Unix seconds of the screenshot on screen at `videoSeconds`: the last entry
 * whose slide started at or before that offset. Null without an index, or
 * before the first slide.
 */
export function clockAtVideoTime(timeline: readonly TimelapseIndexEntry[] | null | undefined, videoSeconds: number): number | null {
  if (!timeline || timeline.length === 0 || !Number.isFinite(videoSeconds)) return null;
  const at = videoSeconds * 1000;
  // Binary search: timeupdate fires several times a second over thousands of entries.
  let lo = 0;
  let hi = timeline.length - 1;
  let found = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (timeline[mid].t_ms <= at) {
      found = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return found === -1 ? null : timeline[found].ts;
}

export interface HourTick {
  /** Unix seconds of the start of the hour, in the viewer's zone. */
  hourTs: number;
  /** Video offset, in seconds, of the first screenshot at or after that hour. */
  seekS: number;
}

/** Start of the local hour containing `unix`, in unix seconds. */
function hourStart(unix: number): number {
  const d = new Date(unix * 1000);
  d.setMinutes(0, 0, 0);
  return Math.floor(d.getTime() / 1000);
}

/**
 * One tick per local hour that has at least one screenshot, ascending. Each
 * seeks to that hour's first screenshot. Hours with no screenshots (a lunch
 * break, the machine asleep) get no tick, as there is nothing to jump to.
 */
export function hourTicks(timeline: readonly TimelapseIndexEntry[] | null | undefined): HourTick[] {
  if (!timeline || timeline.length === 0) return [];
  const ticks: HourTick[] = [];
  for (const entry of timeline) {
    const hour = hourStart(entry.ts);
    const last = ticks[ticks.length - 1];
    if (last && last.hourTs === hour) continue;
    // Entries are ascending in ts, so the first entry seen for an hour is the
    // first at or after it.
    if (last && hour < last.hourTs) continue;
    ticks.push({ hourTs: hour, seekS: entry.t_ms / 1000 });
  }
  return ticks;
}

/**
 * Video offset, in seconds, of the screenshot on screen at clock time `ts`:
 * the last entry taken at or before it (the first entry when `ts` is before
 * the day's first screenshot). Null without an index.
 */
export function videoOffsetAt(timeline: readonly TimelapseIndexEntry[] | null | undefined, ts: number): number | null {
  if (!timeline || timeline.length === 0 || !Number.isFinite(ts)) return null;
  let lo = 0;
  let hi = timeline.length - 1;
  let found = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (timeline[mid].ts <= ts) {
      found = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return timeline[Math.max(0, found)].t_ms / 1000;
}

/**
 * How a day video was made, read from its time index: minutes between
 * screenshots, seconds each one stays on screen, and video seconds per hour of
 * work. Medians, so a lunch gap or a missed shot doesn't skew it. Null without
 * enough entries.
 */
export function videoCadence(timeline: TimelapseIndexEntry[] | null | undefined): { intervalMin: number; secPerShot: number; secPerHour: number } | null {
  if (!timeline || timeline.length < 3) return null;
  const median = (xs: number[]) => {
    const v = [...xs].sort((a, b) => a - b);
    return v[Math.floor(v.length / 2)];
  };
  const gaps: number[] = [];
  const steps: number[] = [];
  for (let i = 1; i < timeline.length; i++) {
    const g = timeline[i].ts - timeline[i - 1].ts;
    if (g > 0) gaps.push(g);
    const s = timeline[i].t_ms - timeline[i - 1].t_ms;
    if (s > 0) steps.push(s);
  }
  if (!gaps.length || !steps.length) return null;
  const intervalMin = Math.max(1, Math.round(median(gaps) / 60));
  const secPerShot = Math.round(median(steps) / 100) / 10;
  return { intervalMin, secPerShot, secPerHour: Math.round((60 / intervalMin) * secPerShot) };
}
