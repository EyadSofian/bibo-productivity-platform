import { request } from "./client";
import { isDemo } from "./demo";
import { ApiError } from "./types";

/**
 * Video media control plane (docs/adr/0002-video-first-media-plane.md).
 *
 * These endpoints carry metadata and short-lived tokens. No media byte passes
 * through them: the video goes agent → SFU → this browser, and the token is the
 * only thing the API hands over.
 */

/** Session lifecycle, mirroring the backend state machine. */
export type MediaSessionState =
  | "requested"
  | "authorizing"
  | "waiting_for_agent"
  | "negotiating"
  | "live"
  | "reconnecting"
  | "ending"
  | "ended"
  | "failed";

/** Why a session ended badly. Every one of these has its own message: a viewer
 *  told "unavailable" learns nothing and asks a human instead. */
export type MediaFailureCode =
  | "DENIED_BY_POLICY"
  | "AGENT_OFFLINE"
  | "TOKEN_EXPIRED"
  | "ICE_FAILED"
  | "CAPTURE_FAILED"
  | "ENCODER_FAILED"
  | "ROOM_FAILED"
  | "TIMEOUT";

export type MediaSession = {
  id: string;
  business_id: string;
  employee_id?: string;
  device_id: string;
  kind: "live" | "recording" | "remote_control";
  state: MediaSessionState;
  provider: string;
  started_at: string;
  ended_at?: string;
  failure_code?: MediaFailureCode | "";
  /** Latest device-side counters, plus typed reasons for a pause or failure. */
  publisher_metrics?: PublisherMetrics | null;
};

/** Why the device's capture last needed recovery. A closed vocabulary. */
export type CaptureIssue =
  | "none"
  | "wgc_unsupported"
  | "no_monitor"
  | "start_failed"
  | "no_first_frame"
  | "capture_closed"
  | "capture_stalled"
  | "resumed_from_sleep"
  | "display_changed"
  | "unsupported_setting"
  | "screen_permission_denied";

export type PublisherMetrics = {
  frames_captured?: number;
  frames_published?: number;
  width?: number;
  height?: number;
  fps?: number;
  capture_restarts?: number;
  first_frame_ms?: number;
  capture_issue?: CaptureIssue;
  /** Screens side by side in the live picture (ticket 169); absent from older
   *  publishers and before capture starts. */
  monitor_count?: number;
  /** Set while a live view is paused on the device. */
  pause_reason?: "locked" | "private_app" | "paused";
  /** Set with a failure: what actually happened on the device. */
  failure_reason?: string;
};

export type MediaToken = {
  url?: string;
  token: string;
  expires_at: string;
  room: string;
  can_publish: boolean;
  can_subscribe: boolean;
  viewer_session_id?: string;
};

/** The typed error envelope the media endpoints return. */
export type MediaErrorCode =
  | "MEDIA_FORBIDDEN"
  | "MEDIA_SESSION_NOT_FOUND"
  | "MEDIA_DEVICE_NOT_FOUND"
  | "MEDIA_AGENT_OFFLINE"
  | "MEDIA_MONITORING_DISABLED"
  | "MEDIA_OUTSIDE_SCHEDULE"
  | "MEDIA_SESSION_ENDED"
  | "MEDIA_INVALID_STATE"
  | "MEDIA_RECORDING_NOT_READY"
  | "MEDIA_RECORDING_EXPIRED"
  | "MEDIA_PROVIDER_UNCONFIGURED"
  | "MEDIA_PROVIDER_ERROR"
  | "MEDIA_INVALID_REQUEST"
  | "MEDIA_INTERNAL_ERROR";

export type MediaErrorDetail = {
  code: MediaErrorCode | string;
  message: string;
  request_id: string;
  /** Whether trying again could plausibly work. Without this a client either
   *  retries a permission denial forever or gives up on a transient fault. */
  retryable: boolean;
};

/**
 * Extracts the typed detail from a failed request, or null when the response
 * was not a media error (an older endpoint, a proxy error page, a network
 * failure). Callers must handle null rather than assuming the envelope.
 */
export function mediaErrorOf(error: unknown): MediaErrorDetail | null {
  if (!(error instanceof ApiError)) return null;
  const body = error.body;
  if (!body || typeof body !== "object") return null;
  const detail = (body as Record<string, unknown>).error;
  if (!detail || typeof detail !== "object") return null;
  const d = detail as Record<string, unknown>;
  if (typeof d.code !== "string" || typeof d.message !== "string") return null;
  return {
    code: d.code,
    message: d.message,
    request_id: typeof d.request_id === "string" ? d.request_id : "",
    retryable: d.retryable === true,
  };
}

/** Opens or joins the live session for a device. */
export function startLiveSession(deviceId: string) {
  if (isDemo()) {
    return Promise.reject(new ApiError(503, "Video is unavailable in demo mode.", {
      error: { code: "MEDIA_PROVIDER_UNCONFIGURED", message: "Video is unavailable in demo mode.", retryable: false },
    }));
  }
  return request<{ session: MediaSession }>(`/v1/devices/${deviceId}/media/live`, {
    method: "POST",
  });
}

export function getMediaSession(sessionId: string) {
  return request<{ session: MediaSession }>(`/v1/media/sessions/${sessionId}`);
}

export function heartbeatMediaSession(sessionId: string, viewerSessionId?: string) {
  const query = viewerSessionId ? `?viewer_session_id=${encodeURIComponent(viewerSessionId)}` : "";
  return request<{ session: MediaSession }>(`/v1/media/sessions/${sessionId}/heartbeat${query}`, { method: "POST" });
}

/** Mints a subscribe-only token. Short-lived by design, so it is fetched when
 *  the player connects and never stored. */
export function mintViewerToken(sessionId: string) {
  return request<MediaToken>(`/v1/media/sessions/${sessionId}/viewer-token`, {
    method: "POST",
  });
}

/** Detaches this viewer. The session only ends when the last one leaves, so
 *  this is safe to call on unmount. */
export function stopMediaSession(sessionId: string, viewerSessionId?: string) {
  const query = viewerSessionId ? `?viewer_session_id=${encodeURIComponent(viewerSessionId)}` : "";
  return request<{ session: MediaSession }>(`/v1/media/sessions/${sessionId}/stop${query}`, {
    method: "POST",
  });
}

export type RecordingAsset = {
  id: string;
  business_id: string;
  media_session_id: string;
  employee_id: string;
  device_id: string;
  status: "pending" | "recording" | "processing" | "ready" | "failed";
  format: "mp4" | "hls" | "fmp4" | "webm";
  duration_ms: number;
  byte_size: number;
  started_at: string;
  ended_at?: string;
  retention_until?: string;
};

export type RecordingSummaryItem = {
  id: string;
  employee_id: string;
  employee_name: string;
  status: RecordingAsset["status"];
  failure_code: string;
  /** Typed device or provider reason, e.g. "recording_quota". */
  failure_reason?: string;
  byte_size: number;
  started_at: string;
  ended_at?: string;
  retention_until?: string;
};

export type RecordingSummary = {
  ready: number;
  recording: number;
  processing: number;
  failed: number;
  stale: number;
  last_ready_at?: string;
  recent: RecordingSummaryItem[];
};

export function getRecordingSummary(businessId: string) {
  if (isDemo()) {
    return Promise.resolve({ window_days: 30, summary: { ready: 0, recording: 0, processing: 0, failed: 0, stale: 0, recent: [] } as RecordingSummary });
  }
  return request<{ window_days: number; summary: RecordingSummary }>(`/v1/businesses/${businessId}/recordings/summary`);
}

export type PlaybackToken = {
  recording_id: string;
  url: string;
  expires_at: string;
  started_at: string;
  ended_at?: string;
  duration_ms: number;
};

/** Dev-only demo clips: 30-minute chunks across a morning and an afternoon. */
function demoRecordings(employeeId: string, from: number, to: number): RecordingAsset[] {
  const clips: RecordingAsset[] = [];
  const blocks: Array<[number, number]> = [[9, 12], [13, 15.5]];
  for (const [startHour, endHour] of blocks) {
    for (let h = startHour; h < endHour; h += 0.5) {
      const start = from + Math.round(h * 3600);
      if (start >= to) continue;
      clips.push({
        id: `demo-${employeeId}-${start}`, business_id: "demo", media_session_id: `demo-${start}`,
        employee_id: employeeId, device_id: "demo", status: h === 10.5 ? "failed" : "ready", format: "mp4",
        duration_ms: 1_800_000, byte_size: 42_000_000,
        started_at: new Date(start * 1000).toISOString(), ended_at: new Date((start + 1800) * 1000).toISOString(),
      });
    }
  }
  return clips;
}

export function listEmployeeRecordings(employeeId: string, from: number, to: number) {
  if (isDemo()) return Promise.resolve({ recordings: demoRecordings(employeeId, from, to) });
  return request<{ recordings: RecordingAsset[] }>(`/v1/employees/${employeeId}/recordings`, {
    query: { from, to },
  });
}

export function mintPlaybackToken(recordingId: string) {
  if (isDemo()) {
    // A short public-domain clip; each demo chunk ends quickly, which also
    // exercises continuous playback into the next recording.
    return Promise.resolve({
      recording_id: recordingId, url: "https://interactive-examples.mdn.mozilla.net/media/cc0-videos/flower.mp4",
      expires_at: new Date(Date.now() + 600_000).toISOString(), started_at: "", duration_ms: 0,
    } as PlaybackToken);
  }
  return request<PlaybackToken>(`/v1/recordings/${recordingId}/playback-token`, { method: "POST" });
}
