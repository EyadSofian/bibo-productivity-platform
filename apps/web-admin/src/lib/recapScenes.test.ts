import type { TFunction } from "i18next";
import { describe, expect, it } from "vitest";
import type { BrowserVisit, DayTaskSession, ScreenshotMeta } from "../api/types";
import { buildRecapScenes } from "./recapScenes";

const t = ((key: string) => key) as TFunction<"app">;
const shot = (id: string, device_id: string, ts: number, page_url?: string): ScreenshotMeta =>
  ({ client_uuid: id, device_id, ts, page_url, byte_size: 50, width: 800, height: 450, display_id: 0 });

const session: DayTaskSession = {
  id: "session", task_id: "task", title: "Review invoices", device_id: "one",
  start: 100, end: 200, end_reason: "completed",
};
const visit: BrowserVisit = {
  device_id: "two", ts: 300, duration_s: 100, url: "https://example.test/deals?private=1",
  domain: "example.test", page_title: "Deals", browser: "Chrome",
};

describe("recap evidence scenes", () => {
  const baseline = {
    name: "Daniel", date: "Thursday", day: { start: 0, end: 1000 }, activity: { samples: [], breakdown: [] },
    visits: [visit], sessions: [session], states: null, recordings: [], t,
  };

  it("ties each capture to the time and device, and requires the matching URL for site shots", () => {
    const scenes = buildRecapScenes({ ...baseline, shots: [
      shot("another-device", "two", 150), shot("task-match", "one", 160),
      shot("wrong-page", "two", 350, "https://example.test/deals"),
      shot("too-late", "two", 400, visit.url), shot("page-match", "two", 380, visit.url),
    ] });
    const evidence = scenes.filter((scene) => scene.kind === "evidence");
    expect(evidence).toMatchObject([
      { title: "Review invoices", sources: [{ id: "task-match" }] },
      { title: "example.test/deals", sources: [{ id: "page-match" }] },
    ]);
    expect(JSON.stringify(scenes)).not.toContain("private=1");
  });

  it("keeps an unmatched page separate from a real day capture", () => {
    const scenes = buildRecapScenes({ ...baseline, sessions: [], shots: [shot("unmatched", "one", 350, visit.url)] });
    expect(scenes.filter((scene) => scene.kind === "evidence")).toMatchObject([
      { title: "example.test/deals", sources: [] },
      { title: "dayRecap.screen", sources: [{ id: "unmatched" }] },
    ]);
  });
});
