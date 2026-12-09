import { describe, expect, it } from "vitest";
import { clockAtVideoTime, hourTicks, videoOffsetAt } from "./timelapseIndex";

/** Unix seconds for today at hh:mm in the viewer's zone. */
function at(hh: number, mm = 0): number {
  const d = new Date();
  d.setHours(hh, mm, 0, 0);
  return Math.floor(d.getTime() / 1000);
}

const TIMELINE = [
  { t_ms: 0, ts: at(9, 12) },
  { t_ms: 1000, ts: at(9, 40) },
  { t_ms: 2000, ts: at(10, 5) },
  { t_ms: 3000, ts: at(10, 30) },
  // No screenshots between 11:00 and 13:00.
  { t_ms: 4000, ts: at(13, 2) },
];

describe("clockAtVideoTime", () => {
  it("is the screenshot whose slide is on screen", () => {
    expect(clockAtVideoTime(TIMELINE, 0)).toBe(at(9, 12));
    expect(clockAtVideoTime(TIMELINE, 0.999)).toBe(at(9, 12));
    expect(clockAtVideoTime(TIMELINE, 1)).toBe(at(9, 40));
    expect(clockAtVideoTime(TIMELINE, 3.5)).toBe(at(10, 30));
  });

  it("holds the last screenshot past the final slide", () => {
    expect(clockAtVideoTime(TIMELINE, 99)).toBe(at(13, 2));
  });

  it("is null before the first slide and without an index", () => {
    expect(clockAtVideoTime([{ t_ms: 500, ts: at(9) }], 0.2)).toBeNull();
    expect(clockAtVideoTime(null, 3)).toBeNull();
    expect(clockAtVideoTime(undefined, 3)).toBeNull();
    expect(clockAtVideoTime([], 3)).toBeNull();
    expect(clockAtVideoTime(TIMELINE, Number.NaN)).toBeNull();
  });
});

describe("hourTicks", () => {
  it("has one tick per hour with screenshots, seeking to its first one", () => {
    expect(hourTicks(TIMELINE)).toEqual([
      { hourTs: at(9), seekS: 0 },
      { hourTs: at(10), seekS: 2 },
      { hourTs: at(13), seekS: 4 },
    ]);
  });

  it("is empty without an index", () => {
    expect(hourTicks(null)).toEqual([]);
    expect(hourTicks(undefined)).toEqual([]);
    expect(hourTicks([])).toEqual([]);
  });
});

describe("videoOffsetAt", () => {
  it("is the slide of the last screenshot taken at or before the time", () => {
    expect(videoOffsetAt(TIMELINE, at(9, 12))).toBe(0);
    expect(videoOffsetAt(TIMELINE, at(9, 39))).toBe(0);
    expect(videoOffsetAt(TIMELINE, at(10, 5))).toBe(2);
    expect(videoOffsetAt(TIMELINE, at(12, 0))).toBe(3); // the gap holds the last frame before it
    expect(videoOffsetAt(TIMELINE, at(18, 0))).toBe(4);
  });

  it("starts at the first slide before the day's first screenshot, and is null without an index", () => {
    expect(videoOffsetAt(TIMELINE, at(7, 0))).toBe(0);
    expect(videoOffsetAt(null, at(10, 0))).toBeNull();
    expect(videoOffsetAt([], at(10, 0))).toBeNull();
  });
});


describe("videoCadence", () => {
  it("reads the capture interval and seconds per shot from the index", async () => {
    const { videoCadence } = await import("./timelapseIndex");
    const base = 1_800_000_000;
    const timeline = Array.from({ length: 10 }, (_, i) => ({ t_ms: 1800 + i * 1500, ts: base + i * 180 }));
    timeline.splice(5, 0, { t_ms: 9000, ts: base + 4 * 180 + 3600 }); // a lunch gap does not skew it
    expect(videoCadence(timeline.sort((a, b) => a.t_ms - b.t_ms))).toEqual({ intervalMin: 3, secPerShot: 1.5, secPerHour: 30 });
    expect(videoCadence(null)).toBeNull();
    expect(videoCadence(timeline.slice(0, 2))).toBeNull();
  });
});
