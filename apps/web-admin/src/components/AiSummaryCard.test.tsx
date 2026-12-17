import { fireEvent, render, screen, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "../i18n";
import type { AiDayReport, AiSummaryResponse } from "../api/types";

vi.mock("../api/endpoints", () => ({ reportAiSummary: vi.fn() }));
vi.mock("../api/client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../api/client")>()),
  fetchImageObjectUrl: vi.fn(),
}));

import * as api from "../api/endpoints";
import * as client from "../api/client";
import { AiSummaryCard } from "./AiSummaryCard";

const day = new Date();
day.setHours(0, 0, 0, 0);
const DAY = Math.floor(day.getTime() / 1000);
const at = (hh: number, mm = 0) => DAY + hh * 3600 + mm * 60;

const SUMMARY = "ركّز على إصلاح صفحة الدفع. بعد الضهر راجع التصميم على Figma.";

function report(over: Partial<AiDayReport> = {}): AiDayReport {
  return {
    metrics: { score: 84, verdict: "good" },
    analysis: { summary: SUMMARY, role_fit: "", highlights: ["مراجعة طلبين دمج"], concerns: ["خمول بعد الضهر"] },
    work: {
      tasks: [
        {
          title: "إصلاح صفحة الدفع", detail: "تعديل الكود وتجربته.", minutes: 142, first: "09:12", last: "12:40",
          relation: "core", confidence: "high",
          evidence: [
            { kind: "site", source: "github.com", title: "Pull Request #482", minutes: 38, first: "09:41", last: "10:58", url: "https://github.com/org/web/pull/482" },
            { kind: "site", source: "linear.app", title: "ENG-311", minutes: 17, first: "10:22", last: "10:44", url: "https://linear.app/org/issue/ENG-311" },
            { kind: "app", source: "VS Code", title: "session.ts", minutes: 74, first: "09:12", last: "12:40", url: null },
          ],
        },
        { title: "متابعة Slack", detail: "", minutes: 46, first: "09:30", last: "17:45", relation: "supporting", confidence: "medium", evidence: [] },
      ],
      ai_assistant_use: [],
      expected_work: "",
      match: "matches",
      match_reason: "أغلب الوقت في الكود.",
    },
    hourly: [
      { hour: 9, active_min: 48, idle_min: 6, top_app: "VS Code", top_site: "github.com" },
      { hour: 13, active_min: 18, idle_min: 34, top_app: "Chrome", top_site: "youtube.com" },
    ],
    behavior: {
      pattern: "deep_focus",
      metrics: {
        start: "09:12", end: "17:48", active_min: 370, idle_pct: 20, focus_blocks: 4, longest_focus_min: 74,
        deep_work_min: 196, switches_per_hour: 11, interruptions_per_hour: 2, communication_pct: 18, production_pct: 66, non_work_pct: 4,
        longest_idle_min: 34, peak_hour: 11,
      },
      role_norm: { skill: "Engineering Lead", peers: 6, longest_focus_min: 52, switches_per_hour: 16, interruptions_per_hour: 5, communication_pct: 27, idle_pct: 19, start: "09:30" },
      baseline: { days: 14, longest_focus_min: 70, switches_per_hour: 12, communication_pct: 20, idle_pct: 15 },
      insights: [
        { kind: "strength", title: "تركيز أطول من المتوسط", detail: "ساعة و14 دقيقة متواصلة." },
        { kind: "watch", title: "خمول بعد الضهر", detail: "34 دقيقة." },
      ],
    },
    ...over,
  };
}

function respond(r: AiDayReport, language = "ar") {
  const res: AiSummaryResponse = { summaries: [{ day: "2026-12-08", language, final: true, built_at: "2026-12-08T20:00:00Z", report: r }] };
  vi.mocked(api.reportAiSummary).mockResolvedValue(res);
}

beforeEach(async () => {
  vi.clearAllMocks();
  await i18n.changeLanguage("en");
  URL.revokeObjectURL = vi.fn();
  vi.mocked(client.fetchImageObjectUrl).mockResolvedValue("blob:page-shot");
});

const shots = new Map([["https://github.com/org/web/pull/482", "shot-482"]]);

function show(props: Partial<Parameters<typeof AiSummaryCard>[0]> = {}) {
  return render(<AiSummaryCard employeeId="e1" from={DAY} to={DAY + 86400} today={false} pageShots={shots} {...props} />);
}

const openTab = async (name: RegExp) => fireEvent.click(await screen.findByRole("tab", { name }));

describe("AiSummaryCard studio", () => {
  it("shows the executive brief immediately: score, badges, summary, insights, and quick tasks", async () => {
    respond(report());
    show();
    expect(await screen.findByText(SUMMARY)).toBeTruthy();
    expect(screen.getByText("Score 84/100")).toBeTruthy();
    expect(screen.getByText("Matches the role")).toBeTruthy();
    expect(screen.getByText("Deep focus")).toBeTruthy();
    expect(screen.getByText("أغلب الوقت في الكود.")).toBeTruthy();
    expect(screen.getByText("تركيز أطول من المتوسط")).toBeTruthy();
    // Insights replace the old highlights and concerns when behavior insights exist.
    expect(screen.queryByText("Highlights")).toBeNull();
    expect(screen.getByText("إصلاح صفحة الدفع")).toBeTruthy();
  });

  it("switches across Tasks & Evidence master-detail inspector, Work Rhythm, and Hourly Pulse", async () => {
    respond(report());
    show();

    await openTab(/^Tasks & Evidence/);
    const tasksRegion = screen.getByRole("region", { name: "What they worked on" });
    expect(within(tasksRegion).getAllByText("09:12–12:40").length).toBeGreaterThan(0);
    // First task's evidence is live in the split inspector immediately.
    const evidence = screen.getByRole("region", { name: "إصلاح صفحة الدفع" });
    expect(within(evidence).getByText("Pull Request #482")).toBeTruthy();
    expect(within(evidence).getByText("09:41–10:58")).toBeTruthy();

    // Selecting the second task updates the live inspector without needing a Back button.
    fireEvent.click(screen.getByRole("button", { name: /متابعة Slack/ }));
    expect(screen.getByRole("region", { name: "متابعة Slack" })).toBeTruthy();
    expect(screen.getByText("No apps or pages were recorded for this task.")).toBeTruthy();

    await openTab(/^Work Rhythm/);
    const rhythm = screen.getByRole("region", { name: "How the day was worked" });
    expect(within(rhythm).getByText("Longest focus")).toBeTruthy();

    await openTab(/^Hourly Pulse/);
    const hourly = screen.getByRole("region", { name: "Hour by hour" });
    expect(within(hourly).getByText("VS Code")).toBeTruthy();
  });

  it("compares each metric with the role and the usual day", async () => {
    respond(report());
    show();
    await openTab(/^Work Rhythm/);
    const chip = (title: RegExp) => screen.getAllByTitle(title);
    // Longest focus 74m vs role 52m → higher and good; vs usual 70m → similar.
    const focusRole = chip(/^Average for the role: 52m/)[0];
    expect(focusRole.dataset.direction).toBe("higher");
    expect(focusRole.dataset.tone).toBe("good");
    expect(focusRole.textContent).toContain("Above role");
    expect(focusRole.getAttribute("title")).toContain("Engineering Lead · peers: 6");
    expect(chip(/^Their usual: 1h 10m/)[0].dataset.direction).toBe("similar");
    // Breaks out of work 2/h vs role 5/h → lower, which is good.
    expect(chip(/^Average for the role: 5\/h/)[0].dataset.tone).toBe("good");
    // Raw switching 11/h vs role 16/h → lower, but moving between work tools is not judged (ticket 167).
    expect(chip(/^Average for the role: 16\/h/)[0].dataset.direction).toBe("lower");
    expect(chip(/^Average for the role: 16\/h/)[0].dataset.tone).toBe("neutral");
    // Communication is never colored.
    const comm = chip(/^Average for the role: 27%/)[0];
    expect(comm.dataset.direction).toBe("lower");
    expect(comm.dataset.tone).toBe("neutral");
    expect(comm.className).not.toMatch(/badge-(ok|warn)/);
    // Idle 20% vs usual 15% → higher, which is bad.
    expect(chip(/^Their usual: 15%/)[0].dataset.tone).toBe("bad");
    // A start time reads earlier/later.
    expect(chip(/^Average for the role: 09:30/)[0].textContent).toContain("Earlier than role");
  });

  it("offers the page screenshot only for evidence whose URL has a shot, and opens it", async () => {
    respond(report());
    show();
    await openTab(/^Tasks & Evidence/);
    const shotButtons = screen.getAllByRole("button", { name: /^Page screenshot/ });
    expect(shotButtons).toHaveLength(1);
    expect(shotButtons[0].getAttribute("aria-label")).toBe("Page screenshot: Pull Request #482");
    fireEvent.click(shotButtons[0]);
    expect(await screen.findByRole("heading", { name: /Pull Request #482/ })).toBeTruthy();
    expect(await screen.findByRole("img", { name: /Pull Request #482/ })).toBeTruthy();
    expect(client.fetchImageObjectUrl).toHaveBeenCalledWith("shot-482");
  });

  it("sends 'in video' at the evidence's clock on the selected day, and opens the activity log", async () => {
    respond(report());
    const onWatchAt = vi.fn();
    const onOpenLog = vi.fn();
    show({ onWatchAt, onOpenLog });
    await openTab(/^Tasks & Evidence/);
    fireEvent.click(screen.getByRole("button", { name: "In video: ENG-311" }));
    expect(onWatchAt).toHaveBeenCalledWith(at(10, 22));
    fireEvent.click(screen.getByRole("button", { name: "Activity log: session.ts" }));
    expect(onOpenLog).toHaveBeenCalled();
  });

  it("still renders an old report without behavior or hourly details", async () => {
    respond(report({ behavior: undefined, hourly: undefined }));
    show();
    expect(await screen.findByText(SUMMARY)).toBeTruthy();
    expect(screen.queryByText("Deep focus")).toBeNull();
    expect(screen.getByText("Highlights")).toBeTruthy();
    expect(screen.getByText("مراجعة طلبين دمج")).toBeTruthy();
    expect(screen.getByText("خمول بعد الضهر")).toBeTruthy();
    expect(screen.queryByRole("tab", { name: /^Work Rhythm/ })).toBeNull();
    expect(screen.queryByRole("tab", { name: /^Hourly Pulse/ })).toBeNull();
  });

  it("keeps old evidence (source and title only) without actions it cannot back", async () => {
    const r = report({ behavior: null });
    r.work!.tasks[0].evidence = [{ source: "Chrome", title: "Chatwoot" }];
    r.work!.tasks[0].first = null;
    respond(r);
    show({ onWatchAt: vi.fn() });
    await openTab(/^Tasks & Evidence/);
    expect(screen.getByText("Chatwoot")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /^Page screenshot/ })).toBeNull();
    expect(screen.queryByRole("button", { name: /^In video/ })).toBeNull();
  });

  it("sets the Arabic report's text right to left under an English UI", async () => {
    respond(report());
    show();
    const summary = await screen.findByText(SUMMARY);
    expect(document.documentElement.getAttribute("dir")).not.toBe("rtl");
    expect(summary.getAttribute("dir")).toBe("rtl");
    expect(screen.getByText("أغلب الوقت في الكود.").getAttribute("dir")).toBe("rtl");
    expect(screen.getByText("تركيز أطول من المتوسط").closest("li")!.getAttribute("dir")).toBe("rtl");
    await openTab(/^Tasks & Evidence/);
    expect(screen.getByRole("button", { name: /إصلاح صفحة الدفع/ }).getAttribute("dir")).toBe("rtl");
    expect(screen.getAllByText("09:12–12:40").every((el) => el.classList.contains("ltr"))).toBe(true);
  });

  it("sets an English report's text left to right under an Arabic UI", async () => {
    await i18n.changeLanguage("ar");
    respond(report({ analysis: { summary: "Fixed the checkout. Then design review.", role_fit: "", highlights: [], concerns: [] } }), "en");
    show();
    const summary = await screen.findByText("Fixed the checkout. Then design review.");
    expect(summary.getAttribute("dir")).toBe("ltr");
    expect(screen.getByRole("tab", { name: /المهام والأدلة/ })).toBeTruthy();
    expect(screen.getByText("تركيز عميق")).toBeTruthy();
  });
});
