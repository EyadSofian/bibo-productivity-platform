import { fireEvent, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { BUSINESS, renderPage } from "../test/render";

vi.mock("../api/endpoints", () => ({
  listMyBusinesses: vi.fn(),
  reportEmployees: vi.fn(),
  reportPresence: vi.fn(),
  reportActivity: vi.fn(),
  reportBrowser: vi.fn(),
  reportKeystrokes: vi.fn(),
  reportStates: vi.fn(),
  reportIdleContext: vi.fn(),
  reportDayTasks: vi.fn(),
  reportAiSummary: vi.fn(),
  reportTimelapses: vi.fn(),
  rebuildTimelapse: vi.fn(),
  reportScreenshots: vi.fn(),
  resetEmployeePassword: vi.fn(),
}));
vi.mock("../api/media", () => ({ listEmployeeRecordings: vi.fn(), mintPlaybackToken: vi.fn() }));
vi.mock("../api/client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../api/client")>()),
  fetchImageObjectUrl: vi.fn(),
  fetchTimelapseObjectUrl: vi.fn(),
}));

import * as api from "../api/endpoints";
import * as client from "../api/client";
import { ApiError } from "../api/types";
import * as media from "../api/media";
import { fmtClock } from "../lib/format";
import EmployeeDay from "./EmployeeDay";

const today = new Date();
today.setHours(0, 0, 0, 0);
const T = Math.floor(today.getTime() / 1000) + 9 * 3600; // 09:00 local

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(api.listMyBusinesses).mockResolvedValue({ businesses: [BUSINESS] });
  vi.mocked(api.reportEmployees).mockResolvedValue({
    employees: [
      {
        id: "e1", email: "sara@engosoft.com", display_name: "Sara Nabil", role: "employee", last_seen: null,
        device_id: "d1", presence_state: "active", current_app: "Microsoft Excel", current_window_title: "Q3.xlsx",
        presence_since: null, presence_seen_at: null, session_started_at: null, active_today_s: 0,
        active_yesterday_s: 0, screenshots_today: 0, screenshots_yesterday: 0, focus_pct_today: null,
      },
    ],
  });
  vi.mocked(api.reportPresence).mockResolvedValue({
    presence: { device_id: "d1", state: "active", app: "Microsoft Excel", window_title: "Q3.xlsx", since: T, seen_at: T, session_started_at: T, resources: null },
  });
  vi.mocked(api.reportActivity).mockResolvedValue({
    samples: [
      { ts: T, app_name: "Microsoft Excel", window_title: "Q3.xlsx", duration_s: 3600 },
      { ts: T + 3600, app_name: "Google Chrome", window_title: "Inbox", duration_s: 1800 },
    ],
    breakdown: [
      { app_name: "Microsoft Excel", duration_s: 3600 },
      { app_name: "Google Chrome", duration_s: 1800 },
    ],
  });
  vi.mocked(api.reportBrowser).mockResolvedValue({
    visits: [
      { ts: T + 3600, url: "https://mail.google.com/mail/u/0", domain: "mail.google.com", page_title: "Inbox", browser: "chrome", duration_s: 900 },
      { ts: T + 4500, url: "javascript:alert(1)", domain: "evil.test", page_title: "Not a link", browser: "chrome", duration_s: 60 },
    ],
  });
  vi.mocked(api.reportKeystrokes).mockResolvedValue({
    buckets: [
      { ts_bucket: T, count: 1200, clicks: 340, scrolls: 50, mouse_px: 96 * 39.37 * 100 },
      { ts_bucket: T + 60, count: 300, clicks: 60, scrolls: 10, mouse_px: 0 },
    ],
  });
  vi.mocked(api.reportStates).mockResolvedValue({
    totals: { active_s: 5400, idle_s: 600, suspended_s: 0, offline_s: 0, covered_s: 6000, elapsed_s: 6000 },
    first_activity: T,
    last_activity: T + 6000,
    intervals: [{ state: "active", ts: T, duration_s: 5400 }, { state: "idle", ts: T + 5400, duration_s: 600 }],
  });
  vi.mocked(media.listEmployeeRecordings).mockResolvedValue({ recordings: [] });
  vi.mocked(api.reportIdleContext).mockResolvedValue({ displays: [], background: [] });
  vi.mocked(api.reportDayTasks).mockResolvedValue({ sessions: [] });
  vi.mocked(api.reportAiSummary).mockResolvedValue({ summaries: [] });
  vi.mocked(client.fetchImageObjectUrl).mockResolvedValue("blob:page-shot");
  vi.mocked(client.fetchTimelapseObjectUrl).mockResolvedValue("blob:video");
  vi.mocked(api.reportTimelapses).mockResolvedValue({ timelapses: [], enabled: false, time_zone: "" });
  URL.revokeObjectURL = vi.fn();
});

const open = () => renderPage(<EmployeeDay />, { path: "/employees/e1", route: "/employees/:id" });

describe("EmployeeDay cockpit", () => {
  it("shows worked time from the device timeline and the input totals in the cockpit hero", async () => {
    await open();
    expect((await screen.findAllByText("1h 30m")).length).toBeGreaterThan(0);
    expect(screen.getAllByText("10m").length).toBeGreaterThan(0);
    expect(screen.getByText("1.5K")).toBeTruthy();
    expect(screen.getByText("400")).toBeTruthy();
  });

  it("opens idle evidence from the headline tile and shows only matching screenshots and links", async () => {
    const start = T + 5400;
    const end = start + 600;
    const state = await api.reportStates("e1", T, end);
    vi.mocked(api.reportStates).mockResolvedValue({
      ...state, intervals: state.intervals.map((row) => ({ ...row, device_id: "d1" })),
    });
    const visit = { url: "https://example.com/evidence", page_title: "Evidence page", domain: "example.com", browser: "chrome", duration_s: 40 };
    vi.mocked(api.reportBrowser).mockResolvedValue({ visits: [
      { ...visit, device_id: "d1", ts: start + 4 },
      { ...visit, device_id: "d2", ts: start + 5, page_title: "Another device" },
      { ...visit, device_id: "d1", ts: end, page_title: "After the interval" },
      { ...visit, url: "javascript:alert(1)", device_id: "d1", ts: start + 6, page_title: "Unsafe link" },
    ] });
    const shot = { ts: start + 15, byte_size: 1000, width: 800, height: 600, display_id: 0 };
    vi.mocked(api.reportScreenshots).mockResolvedValue({ limit: 7, offset: 0, screenshots: [
      { ...shot, client_uuid: "matching-shot", device_id: "d1" },
      { ...shot, client_uuid: "another-device-shot", device_id: "d2" },
      { ...shot, client_uuid: "after-interval-shot", device_id: "d1", ts: end },
    ] });

    await open();
    fireEvent.click(await screen.findByRole("button", { name: /^Idle.*10m/ }));
    expect(screen.getByRole("tab", { name: /^Idle periods/ }).getAttribute("aria-selected")).toBe("true");
    expect(screen.getByRole("link", { name: "Evidence page" }).getAttribute("href")).toBe(visit.url);
    expect(screen.queryByText(/Another device|After the interval|Unsafe link/)).toBeNull();
    const capture = await screen.findByRole("button", { name: /Screenshot at/ });
    expect(api.reportScreenshots).toHaveBeenCalledWith("e1", start, end, 7, 0, "d1");
    expect(client.fetchImageObjectUrl).not.toHaveBeenCalledWith("another-device-shot");
    expect(client.fetchImageObjectUrl).not.toHaveBeenCalledWith("after-interval-shot");
    fireEvent.click(capture);
    expect(screen.getByRole("dialog")).toBeTruthy();
  });

  it("shows apps and websites side-by-side in Apps & Websites mode, expanding windows and safe links", async () => {
    await open();
    fireEvent.click(await screen.findByRole("tab", { name: /^Apps & Websites/ }));

    const excel = await screen.findByRole("button", { name: /Microsoft Excel/ });
    fireEvent.click(excel);
    expect(screen.getAllByText("Q3.xlsx").length).toBeGreaterThan(0);

    fireEvent.click(await screen.findByRole("button", { name: /mail\.google\.com/ }));
    const link = screen.getByRole("link", { name: "Inbox" });
    expect(link.getAttribute("href")).toBe("https://mail.google.com/mail/u/0");

    fireEvent.click(screen.getByRole("button", { name: /evil\.test/ }));
    expect(screen.queryByRole("link", { name: "Not a link" })).toBeNull();
    expect(screen.getByText("Not a link")).toBeTruthy();
  });

  it("opens a page's screenshot from the sites pane, keeping the site one click away", async () => {
    vi.mocked(api.reportBrowser).mockResolvedValue({
      visits: [
        { ts: T + 3600, url: "https://mail.google.com/mail/u/0", domain: "mail.google.com", page_title: "Inbox", browser: "chrome", duration_s: 60, shot_id: null },
        { ts: T + 3660, url: "https://mail.google.com/mail/u/0", domain: "mail.google.com", page_title: "Inbox", browser: "chrome", duration_s: 60, shot_id: "shot-1" },
        { ts: T + 3720, url: "https://mail.google.com/mail/u/1", domain: "mail.google.com", page_title: "Sent", browser: "chrome", duration_s: 60 },
      ],
    });
    await open();
    fireEvent.click(await screen.findByRole("tab", { name: /^Apps & Websites/ }));
    fireEvent.click(await screen.findByRole("button", { name: /mail\.google\.com/ }));

    expect(screen.queryByRole("link", { name: "Inbox" })).toBeNull();
    const site = screen.getByRole("link", { name: "Open Inbox in a new tab" });
    expect(site.getAttribute("href")).toBe("https://mail.google.com/mail/u/0");
    expect(screen.getByRole("link", { name: "Sent" }).getAttribute("href")).toBe("https://mail.google.com/mail/u/1");

    fireEvent.click(screen.getByRole("button", { name: /View the page's screenshot.*Inbox/ }));
    const title = `Inbox · ${fmtClock(T + 3660)}`;
    expect(await screen.findByRole("heading", { name: title })).toBeTruthy();
    expect(await screen.findByRole("img", { name: title })).toBeTruthy();
    expect(client.fetchImageObjectUrl).toHaveBeenCalledWith("shot-1");
    expect(screen.getAllByText("https://mail.google.com/mail/u/0").length).toBeGreaterThan(1);
  });

  it("says when the device's app is too old to count the mouse", async () => {
    vi.mocked(api.reportKeystrokes).mockResolvedValue({ buckets: [{ ts_bucket: T, count: 50 }] });
    await open();
    expect(await screen.findByText("not reported by this app version")).toBeTruthy();
    fireEvent.click(screen.getByRole("tab", { name: "Activity & Input" }));
    expect(screen.getByText(/predates mouse counting/)).toBeTruthy();
  });

  it("renders in Arabic, right to left", async () => {
    await renderPage(<EmployeeDay />, { path: "/employees/e1", route: "/employees/:id", lang: "ar" });
    expect(await screen.findByText("مدة العمل")).toBeTruthy();
    expect(document.documentElement.getAttribute("dir")).toBe("rtl");
  });

  it("features the AI Intelligence Studio on Overview & AI mode alongside quick side snapshots", async () => {
    vi.mocked(api.reportAiSummary).mockResolvedValue(AI);
    await open();
    expect(await screen.findByText("Followed up customers on Chatwoot all day.")).toBeTruthy();
    expect(screen.getByText("Score 86/100")).toBeTruthy();
    expect(screen.getByText("Matches the role")).toBeTruthy();
    expect(screen.getByText("Chatwoot follow-up")).toBeTruthy();
    expect(screen.getByText("Top apps today")).toBeTruthy();
    expect(screen.getByText("Top websites today")).toBeTruthy();
  });

  it("opens a task's evidence in the Video & Screenshots studio at its timestamp, and jumps to Activity & Input", async () => {
    vi.mocked(api.reportAiSummary).mockResolvedValue(AI);
    vi.mocked(api.reportTimelapses).mockResolvedValue({
      enabled: true,
      time_zone: "",
      timelapses: [{
        id: "tl-1", day: ISO_DAY, day_start: "", day_end: "", status: "ready", frame_count: 3,
        first_shot_at: null, last_shot_at: null, duration_ms: 3000, byte_size: 1000, error: null,
        built_at: new Date().toISOString(), updated_at: "",
        timeline: [{ t_ms: 0, ts: at(9, 0) }, { t_ms: 1000, ts: at(10, 30) }, { t_ms: 2000, ts: at(10, 50) }],
      }],
    });
    await open();
    fireEvent.click(await screen.findByRole("tab", { name: /^Tasks & Evidence/ }));

    // 10:41 → the last screenshot at or before it, 10:30, one second into the video.
    fireEvent.click(screen.getByRole("button", { name: "In video: Conversations" }));
    expect(screen.getByRole("tab", { name: "Video & Screenshots" }).getAttribute("aria-selected")).toBe("true");
    await vi.waitFor(() => expect(document.querySelector("video")).toBeTruthy());
    const video = document.querySelector("video")!;
    expect(video.currentTime).toBe(0);
    Object.defineProperty(video, "readyState", { configurable: true, get: () => 1 });
    fireEvent.loadedMetadata(video);
    expect(video.currentTime).toBe(1);

    fireEvent.click(screen.getByRole("tab", { name: "Overview & AI" }));
    fireEvent.click(await screen.findByRole("tab", { name: /^Tasks & Evidence/ }));
    fireEvent.click(screen.getByRole("button", { name: "Activity log: Conversations" }));
    expect(screen.getByRole("tab", { name: "Activity & Input" }).getAttribute("aria-selected")).toBe("true");
  });

  it("resets the password only after confirming, and shows it once", async () => {
    vi.mocked(api.resetEmployeePassword).mockResolvedValue({ password: "abcd-efgh-2345" });
    await open();
    fireEvent.click(await screen.findByRole("button", { name: "Reset password" }));
    expect(api.resetEmployeePassword).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Create new password" }));
    expect(await screen.findByText("abcd-efgh-2345")).toBeTruthy();
    expect(api.resetEmployeePassword).toHaveBeenCalledWith("biz-1", "e1");

    fireEvent.click(screen.getByRole("button", { name: "Done" }));
    expect(screen.queryByText("abcd-efgh-2345")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Reset password" }));
    expect(screen.queryByText("abcd-efgh-2345")).toBeNull();
  });

  it("explains why a company-directory password cannot be reset here", async () => {
    vi.mocked(api.resetEmployeePassword).mockRejectedValue(new ApiError(409, "raw", { code: "DIRECTORY_ACCOUNT" }));
    await open();
    fireEvent.click(await screen.findByRole("button", { name: "Reset password" }));
    fireEvent.click(screen.getByRole("button", { name: "Create new password" }));
    expect((await screen.findByRole("alert")).textContent).toContain("company directory");
  });
});

const p2 = (n: number) => String(n).padStart(2, "0");
const ISO_DAY = `${today.getFullYear()}-${p2(today.getMonth() + 1)}-${p2(today.getDate())}`;
const at = (hh: number, mm = 0) => Math.floor(today.getTime() / 1000) + hh * 3600 + mm * 60;

const AI = {
  summaries: [{
    day: ISO_DAY, language: "ar", final: true, built_at: "2026-12-08T20:00:00Z",
    report: {
      metrics: { score: 86, verdict: "good" },
      analysis: { summary: "Followed up customers on Chatwoot all day.", role_fit: "", highlights: [], concerns: [] },
      work: {
        tasks: [{
          title: "Chatwoot follow-up", detail: "", minutes: 139, first: "09:37", last: "18:59", relation: "core" as const, confidence: "high" as const,
          evidence: [{ kind: "site" as const, source: "app.chatwoot.com", title: "Conversations", minutes: 90, first: "10:41", last: "18:59", url: "https://app.chatwoot.com/app/accounts/1/conversations" }],
        }],
        ai_assistant_use: [], expected_work: "", match: "matches" as const, match_reason: "",
      },
    },
  }],
};
