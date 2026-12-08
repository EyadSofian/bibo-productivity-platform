import { fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "../i18n";
import type { ScreenshotMeta, Timelapse } from "../api/types";

vi.mock("../api/endpoints", () => ({
  reportScreenshots: vi.fn(),
  reportTimelapses: vi.fn(),
  rebuildTimelapse: vi.fn(),
}));
vi.mock("../api/client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../api/client")>()),
  fetchImageObjectUrl: vi.fn(),
  fetchTimelapseObjectUrl: vi.fn(),
}));

import * as api from "../api/endpoints";
import * as client from "../api/client";
import { fmtClock } from "../lib/format";
import { ScreenshotsPanel } from "./ScreenshotsPanel";
import { TimelapsePlayer } from "./TimelapsePlayer";

const day = new Date();
day.setHours(0, 0, 0, 0);
const DAY = Math.floor(day.getTime() / 1000);
const at = (hh: number, mm = 0) => DAY + hh * 3600 + mm * 60;
const p = (n: number) => String(n).padStart(2, "0");
const ISO_DAY = `${day.getFullYear()}-${p(day.getMonth() + 1)}-${p(day.getDate())}`;

function shot(over: Partial<ScreenshotMeta>): ScreenshotMeta {
  return { client_uuid: "s", ts: at(9), byte_size: 1, width: 1, height: 1, display_id: 1, ...over };
}

function video(over: Partial<Timelapse> = {}): Timelapse {
  return {
    id: "tl-1", day: ISO_DAY, day_start: "", day_end: "", status: "ready", frame_count: 3,
    first_shot_at: null, last_shot_at: null, duration_ms: 3000, byte_size: 1000, error: null,
    built_at: new Date().toISOString(), updated_at: "", ...over,
  };
}

beforeEach(async () => {
  vi.clearAllMocks();
  await i18n.changeLanguage("en");
  URL.revokeObjectURL = vi.fn();
  vi.mocked(client.fetchImageObjectUrl).mockResolvedValue("blob:shot");
  vi.mocked(client.fetchTimelapseObjectUrl).mockResolvedValue("blob:video");
  vi.mocked(api.reportScreenshots).mockResolvedValue({
    screenshots: [
      shot({ client_uuid: "interval", ts: at(9, 5) }),
      shot({ client_uuid: "page", ts: at(9, 10), trigger: "page", page_url: "https://www.github.com/org/repo", page_title: "Repo" }),
    ],
    limit: 24,
    offset: 0,
  });
  vi.mocked(api.reportTimelapses).mockResolvedValue({ timelapses: [], enabled: false, time_zone: "" });
});

const show = () => render(<ScreenshotsPanel employeeId="e1" from={DAY} to={DAY + 86400} today={false} />);

describe("ScreenshotsPanel", () => {
  it("names the page on page shots only, and in the full-size title", async () => {
    show();
    expect(await screen.findByText("github.com")).toBeTruthy();
    expect(screen.getAllByText(fmtClock(at(9, 5)))).toHaveLength(1);

    fireEvent.click(screen.getByRole("button", { name: /github\.com/ }));
    const title = `github.com at ${fmtClock(at(9, 10))}`;
    expect(await screen.findByRole("heading", { name: title })).toBeTruthy();
    expect(screen.getByText("https://www.github.com/org/repo")).toBeTruthy();
  });
});

const showVideo = () => render(<TimelapsePlayer employeeId="e1" from={DAY} to={DAY + 86400} today={false} />);

describe("TimelapsePlayer time index", () => {
  it("shows the clock of the frame on screen and jumps to an hour", async () => {
    vi.mocked(api.reportTimelapses).mockResolvedValue({
      enabled: true,
      time_zone: "",
      timelapses: [video({ timeline: [{ t_ms: 0, ts: at(9, 12) }, { t_ms: 1000, ts: at(10, 5) }, { t_ms: 2000, ts: at(10, 40) }] })],
    });
    const { container } = showVideo();
    const hour10 = await screen.findByRole("button", { name: `Jump to ${fmtClock(at(10))}` });
    expect(screen.getByRole("group", { name: "Jump to an hour" })).toBeTruthy();
    expect(screen.getByText(fmtClock(at(9, 12)))).toBeTruthy();

    fireEvent.click(hour10);
    const el = container.querySelector("video")!;
    expect(el.currentTime).toBe(1);
    expect(screen.getByText(fmtClock(at(10, 5)))).toBeTruthy();
    expect(hour10.getAttribute("aria-current")).toBe("true");

    el.currentTime = 2.5;
    fireEvent.timeUpdate(el);
    expect(screen.getByText(fmtClock(at(10, 40)))).toBeTruthy();
  });

  it("seeks to a requested clock time once the video is loaded, and again on a new request", async () => {
    vi.mocked(api.reportTimelapses).mockResolvedValue({
      enabled: true,
      time_zone: "",
      timelapses: [video({ timeline: [{ t_ms: 0, ts: at(9, 12) }, { t_ms: 1000, ts: at(10, 5) }, { t_ms: 2000, ts: at(10, 40) }] })],
    });
    const props = { employeeId: "e1", from: DAY, to: DAY + 86400, today: false };
    const { container, rerender } = render(<TimelapsePlayer {...props} videoAt={{ ts: at(10, 30), n: 1 }} />);
    await vi.waitFor(() => expect(container.querySelector("video")).toBeTruthy());
    const el = container.querySelector("video")!;
    expect(el.currentTime).toBe(0);
    Object.defineProperty(el, "readyState", { configurable: true, get: () => 1 });
    fireEvent.loadedMetadata(el);
    expect(el.currentTime).toBe(1); // 10:30 shows the 10:05 screenshot
    expect(screen.getByText(fmtClock(at(10, 5)))).toBeTruthy();

    el.currentTime = 0;
    fireEvent.timeUpdate(el);
    rerender(<TimelapsePlayer {...props} videoAt={{ ts: at(10, 30), n: 2 }} />);
    expect(el.currentTime).toBe(1); // the same time asked again seeks again
    rerender(<TimelapsePlayer {...props} videoAt={{ ts: at(11, 0), n: 2 }} />);
    expect(el.currentTime).toBe(2);
  });

  it("adds nothing for videos without an index", async () => {
    vi.mocked(api.reportTimelapses).mockResolvedValue({ enabled: true, time_zone: "", timelapses: [video({ timeline: null })] });
    const { container } = showVideo();
    await vi.waitFor(() => expect(container.querySelector("video")).toBeTruthy());
    expect(screen.queryByRole("group", { name: "Jump to an hour" })).toBeNull();
    expect(container.querySelector(".timelapse-clock")).toBeNull();
  });
});
