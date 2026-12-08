import { describe, expect, it } from "vitest";
import {
  aiTextDir,
  clockMinutes,
  clockToUnix,
  compareMetric,
  firstSentence,
  minutesToClock,
  pageShotIndex,
  referenceNumber,
  shotForUrl,
} from "./aiReport";
import type { BrowserVisit } from "../api/types";

describe("aiTextDir", () => {
  it("is right to left for Arabic reports only", () => {
    expect(aiTextDir("ar")).toBe("rtl");
    expect(aiTextDir("ar-EG")).toBe("rtl");
    expect(aiTextDir("en")).toBe("ltr");
    expect(aiTextDir(undefined)).toBe("ltr");
    expect(aiTextDir("arn")).toBe("ltr");
  });
});

describe("firstSentence", () => {
  it("cuts at the first sentence end, Latin or Arabic", () => {
    expect(firstSentence("Worked on Chatwoot. Then Odoo.")).toBe("Worked on Chatwoot.");
    expect(firstSentence("تركّز اليوم على Chatwoot. بعد كده Odoo.")).toBe("تركّز اليوم على Chatwoot.");
    expect(firstSentence("هل خلّص المهمة؟ أيوه.")).toBe("هل خلّص المهمة؟");
  });

  it("does not cut inside a number, and keeps a single sentence whole", () => {
    expect(firstSentence("Spent 3.5 hours on code. Then review.")).toBe("Spent 3.5 hours on code.");
    expect(firstSentence("One long sentence without an end")).toBe("One long sentence without an end");
    expect(firstSentence("First line\nSecond line")).toBe("First line");
    expect(firstSentence("")).toBe("");
    expect(firstSentence(null)).toBe("");
  });
});

describe("compareMetric", () => {
  it("is similar within ±10% of the reference, relative", () => {
    expect(compareMetric(55, 50, "higher_better")?.direction).toBe("similar");
    expect(compareMetric(45, 50, "higher_better")?.direction).toBe("similar");
    expect(compareMetric(56, 50, "higher_better")?.direction).toBe("higher");
    expect(compareMetric(44, 50, "higher_better")?.direction).toBe("lower");
  });

  it("colors by the metric's polarity", () => {
    expect(compareMetric(80, 50, "higher_better")?.tone).toBe("good"); // more focus
    expect(compareMetric(20, 50, "higher_better")?.tone).toBe("bad");
    expect(compareMetric(30, 20, "lower_better")?.tone).toBe("bad"); // more idle
    expect(compareMetric(8, 16, "lower_better")?.tone).toBe("good"); // fewer switches
    expect(compareMetric(52, 50, "lower_better")?.tone).toBe("neutral"); // similar is never colored
  });

  it("never calls communication good or bad", () => {
    expect(compareMetric(40, 20, "neutral")).toEqual({ direction: "higher", tone: "neutral", reference: 20 });
    expect(compareMetric(10, 20, "neutral")).toEqual({ direction: "lower", tone: "neutral", reference: 20 });
  });

  it("handles a zero reference and missing values", () => {
    expect(compareMetric(0, 0, "lower_better")?.direction).toBe("similar");
    expect(compareMetric(3, 0, "lower_better")).toMatchObject({ direction: "higher", tone: "bad" });
    expect(compareMetric(null, 10, "higher_better")).toBeNull();
    expect(compareMetric(10, undefined, "higher_better")).toBeNull();
    expect(compareMetric(Number.NaN, 10, "higher_better")).toBeNull();
  });

  it("honours a custom tolerance, and a fixed band for clock times", () => {
    expect(compareMetric(60, 50, "higher_better", 0.25)?.direction).toBe("similar");
    // 09:12 vs 09:30: 18 minutes earlier is earlier, though within 10% of 570.
    expect(compareMetric(552, 570, "neutral", 0.1, 15)).toEqual({ direction: "lower", tone: "neutral", reference: 570 });
    expect(compareMetric(560, 570, "neutral", 0.1, 15)?.direction).toBe("similar");
  });
});

describe("clock values", () => {
  it("reads HH:MM text and numeric hours or minutes", () => {
    expect(clockMinutes("09:30")).toBe(570);
    expect(clockMinutes("9:05")).toBe(545);
    expect(clockMinutes(9.5)).toBe(570);
    expect(clockMinutes(570)).toBe(570);
    expect(clockMinutes("nonsense")).toBeNull();
    expect(clockMinutes(null)).toBeNull();
    expect(referenceNumber("09:30", true)).toBe(570);
    expect(referenceNumber("12", false)).toBe(12);
    expect(minutesToClock(545)).toBe("09:05");
  });

  it("puts an HH:MM clock on the selected local day", () => {
    const day = new Date(2026, 11, 8);
    const start = Math.floor(day.getTime() / 1000);
    expect(clockToUnix(start, "10:41")).toBe(Math.floor(new Date(2026, 11, 8, 10, 41).getTime() / 1000));
    expect(clockToUnix(start, null)).toBeNull();
  });
});

describe("page shots by URL", () => {
  const visit = (url: string, shot_id: string | null | undefined, ts = 0): BrowserVisit =>
    ({ ts, url, domain: null, page_title: "", browser: "chrome", duration_s: 60, shot_id });

  it("maps a page's URL to its latest shot, tolerating a trailing slash or fragment", () => {
    const index = pageShotIndex([
      visit("https://github.com/org/repo/pull/1", "old", 1),
      visit("https://github.com/org/repo/pull/1", "new", 2),
      visit("https://mail.google.com/", null, 3),
      visit("https://linear.app/issue/ENG-1/", "lin", 4),
    ]);
    expect(shotForUrl(index, "https://github.com/org/repo/pull/1")).toBe("new");
    expect(shotForUrl(index, "https://linear.app/issue/ENG-1#c3")).toBe("lin");
    expect(shotForUrl(index, "https://mail.google.com/")).toBeNull();
    expect(shotForUrl(index, null)).toBeNull();
    expect(shotForUrl(undefined, "https://github.com")).toBeNull();
  });
});
