import type { RecordingAsset } from "../api/media";
import type { OsStateInterval } from "../api/types";
import { isPlayable, recordingSpan, type Span } from "./dayModel";

export type IdlePeriod = Span & { deviceId: string };

function union(spans: Span[]): Span[] {
  const merged: Span[] = [];
  for (const { start, end } of [...spans].sort((a, b) => a.start - b.start || a.end - b.end)) {
    const last = merged[merged.length - 1];
    if (last && start <= last.end) last.end = Math.max(last.end, end);
    else merged.push({ start, end });
  }
  return merged;
}

/** The tracker checkpoints long stretches. Join touching rows on the same
 * device and keep unreported gaps visible. Count simultaneous device time once. */
export function idlePeriods(intervals: OsStateInterval[], day: Span) {
  const byDevice = new Map<string, Span[]>();
  for (const interval of intervals) {
    if (interval.state !== "idle") continue;
    const start = Math.max(day.start, interval.ts);
    const end = Math.min(day.end, interval.ts + interval.duration_s);
    if (end <= start) continue;
    const deviceId = interval.device_id ?? "";
    const spans = byDevice.get(deviceId) ?? [];
    spans.push({ start, end });
    byDevice.set(deviceId, spans);
  }
  const periods = [...byDevice].flatMap(([deviceId, spans]) => union(spans).map((span) => ({ ...span, deviceId })));
  periods.sort((a, b) => a.start - b.start || a.deviceId.localeCompare(b.deviceId));
  return { periods, seconds: union(periods).reduce((sum, span) => sum + span.end - span.start, 0) };
}

/** Return the first playable point inside the period, from the same device. */
export function recordingWithin(recordings: RecordingAsset[], period: Span, deviceId?: string) {
  let match: { recording: RecordingAsset; at: number } | null = null;
  for (const recording of recordings) {
    if (!isPlayable(recording) || (deviceId !== undefined && recording.device_id !== deviceId)) continue;
    const span = recordingSpan(recording);
    const end = Math.min(span.end, span.start + recording.duration_ms / 1000);
    const at = Math.max(span.start, period.start);
    if (at >= Math.min(period.end, end) || (match && at >= match.at)) continue;
    match = { recording, at };
  }
  return match;
}
