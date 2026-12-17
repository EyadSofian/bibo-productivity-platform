import { describe, expect, it } from "vitest";
import type { RecordingAsset } from "../api/media";
import { idlePeriods, recordingWithin } from "./idlePeriods";

describe("idle evidence", () => {
  it("merges same-device checkpoints, clips midnight, preserves gaps and does not double-count overlapping devices", () => {
    expect(idlePeriods([
      { state: "idle", device_id: "a", ts: 0, duration_s: 20 },
      { state: "idle", device_id: "a", ts: 20, duration_s: 20 },
      { state: "idle", device_id: "b", ts: 30, duration_s: 20 },
      { state: "suspended", device_id: "a", ts: 40, duration_s: 10 },
      { state: "idle", device_id: "a", ts: 52, duration_s: 10 },
    ], { start: 10, end: 60 })).toEqual({
      seconds: 48,
      periods: [
        { start: 10, end: 40, deviceId: "a" },
        { start: 30, end: 50, deviceId: "b" },
        { start: 52, end: 60, deviceId: "a" },
      ],
    });
  });

  it("requires a playable, same-device overlap within the actual media duration", () => {
    const clip: RecordingAsset = {
      id: "video", business_id: "business", media_session_id: "session", employee_id: "person",
      device_id: "a", status: "ready", format: "mp4", duration_ms: 10_000, byte_size: 1000,
      started_at: new Date(20_000).toISOString(), ended_at: new Date(40_000).toISOString(),
    };
    expect(recordingWithin([clip], { start: 10, end: 20 }, "a")).toBeNull();
    expect(recordingWithin([clip], { start: 30, end: 40 }, "a")).toBeNull();
    expect(recordingWithin([clip], { start: 21, end: 26 }, "b")).toBeNull();
    expect(recordingWithin([{ ...clip, status: "processing" }], { start: 21, end: 26 }, "a")).toBeNull();
    expect(recordingWithin([clip], { start: 23, end: 28 }, "a")).toEqual({ at: 23, recording: clip });
  });
});
