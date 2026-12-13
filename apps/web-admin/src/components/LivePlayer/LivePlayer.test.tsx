import { act, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "../../i18n";
import { ApiError } from "../../api/types";
import { LivePlayer, stageAspect } from "./LivePlayer";
import type { MediaTransport, TransportEvents } from "../../media/transport";

const mediaMocks = vi.hoisted(() => ({
  startLiveSession: vi.fn(),
  mintViewerToken: vi.fn(),
  stopMediaSession: vi.fn(),
  heartbeatMediaSession: vi.fn(),
  mediaErrorOf: vi.fn(),
}));

// mediaErrorOf is the real implementation: the point of several tests below is
// that the typed envelope is decoded correctly, and mocking it would test the
// mock instead.
vi.mock("../../api/media", async () => {
  const actual = await vi.importActual<typeof import("../../api/media")>("../../api/media");
  return { ...actual, ...mediaMocks, mediaErrorOf: actual.mediaErrorOf };
});

const session = {
  id: "session-1",
  business_id: "business-1",
  device_id: "device-1",
  kind: "live" as const,
  state: "waiting_for_agent" as const,
  provider: "fake",
  started_at: "2026-09-01T12:00:00Z",
};

/** A transport whose stream and state changes the test drives by hand. */
class ControlledTransport implements MediaTransport {
  readonly name = "controlled";
  events: TransportEvents | null = null;
  stopped = false;
  connectCalls = 0;

  async connect(_o: unknown, events: TransportEvents) {
    this.connectCalls += 1;
    this.events = events;
    events.onState("connecting");
    return () => {
      this.stopped = true;
    };
  }
}

/** A MediaStream stand-in: jsdom has no real one, and the player only needs
 *  something with stoppable tracks that it can assign to srcObject. */
function fakeStream() {
  const track = { stop: vi.fn(), kind: "video" };
  return { getTracks: () => [track], _track: track } as unknown as MediaStream & {
    _track: { stop: ReturnType<typeof vi.fn> };
  };
}

beforeEach(async () => {
  vi.clearAllMocks();
  await i18n.changeLanguage("en");
  mediaMocks.startLiveSession.mockResolvedValue({ session });
  mediaMocks.mintViewerToken.mockResolvedValue({
    token: "viewer-token-value",
    viewer_session_id: "viewer-lease-1",
    expires_at: "2026-09-01T12:02:00Z",
    room: "room-uuid",
    can_publish: false,
    can_subscribe: true,
  });
  mediaMocks.heartbeatMediaSession.mockResolvedValue({ session });
  mediaMocks.stopMediaSession.mockResolvedValue({ session: { ...session, state: "ended" } });
  // jsdom's HTMLMediaElement has no play(); the player calls it after binding.
  window.HTMLMediaElement.prototype.play = vi.fn().mockResolvedValue(undefined);
});

describe("LivePlayer", () => {
  // The whole point of the migration: a <video> carrying a MediaStream. An <img>
  // here is the regression this project exists to prevent.
  it("renders a video element and never an image", async () => {
    const transport = new ControlledTransport();
    const { container } = render(
      <LivePlayer deviceId="device-1" transport={transport} autoStart />,
    );

    const video = await screen.findByTestId("live-video");
    expect(video.tagName).toBe("VIDEO");
    expect(container.querySelector("img")).toBeNull();
    expect(container.querySelector("canvas")).toBeNull();
  });

  it("binds the MediaStream to the video element and plays it", async () => {
    const transport = new ControlledTransport();
    render(<LivePlayer deviceId="device-1" transport={transport} autoStart />);

    await waitFor(() => expect(transport.events).not.toBeNull());
    const stream = fakeStream();
    transport.events!.onStream(stream);
    transport.events!.onState("live");

    const video = (await screen.findByTestId("live-video")) as HTMLVideoElement;
    await waitFor(() => expect(video.srcObject).toBe(stream));
    expect(window.HTMLMediaElement.prototype.play).toHaveBeenCalled();
    expect(await screen.findByText("Live")).toBeTruthy();
  });

  // A stream left running after the player is gone is a privacy failure, not a
  // resource leak: the device keeps capturing for a viewer who has left.
  it("stops every track and tears down the transport on unmount", async () => {
    const transport = new ControlledTransport();
    const { unmount } = render(
      <LivePlayer deviceId="device-1" transport={transport} autoStart />,
    );

    await waitFor(() => expect(transport.events).not.toBeNull());
    const stream = fakeStream();
    transport.events!.onStream(stream);

    unmount();

    expect(transport.stopped).toBe(true);
    expect(stream._track.stop).toHaveBeenCalled();
  });

  // Each state has to say something different. "Unavailable" for everything is
  // what makes a viewer call a human instead of reading the screen.
  it("shows a distinct message for each phase", async () => {
    const transport = new ControlledTransport();
    render(<LivePlayer deviceId="device-1" transport={transport} autoStart />);

    // The transport reports "connecting" as soon as it is handed the token.
    expect(await screen.findByText("Connecting to the video stream…")).toBeTruthy();

    await waitFor(() => expect(transport.events).not.toBeNull());

    transport.events!.onState("waiting_for_publisher");
    expect(await screen.findByText("Waiting for the device to start sending…")).toBeTruthy();

    transport.events!.onStream(fakeStream());
    transport.events!.onState("live");
    expect(await screen.findByText("Live")).toBeTruthy();

    transport.events!.onState("reconnecting");
    expect(await screen.findByText("Connection lost — reconnecting…")).toBeTruthy();

    transport.events!.onState("closed");
    expect(await screen.findByText("The session has ended.")).toBeTruthy();
  });

  // The typed envelope carries a code the UI can translate and a request id a
  // user can quote. Falling back to a generic message would waste both.
  it("renders the API error code, its translated message and the request id", async () => {
    mediaMocks.startLiveSession.mockRejectedValue(
      new ApiError(409, "conflict", {
        error: {
          code: "MEDIA_AGENT_OFFLINE",
          message: "The device is offline.",
          request_id: "req-abc123",
          retryable: true,
        },
      }),
    );

    render(<LivePlayer deviceId="device-1" transport={new ControlledTransport()} autoStart />);

    expect(
      await screen.findByText("The device is offline. It will be available when it reconnects."),
    ).toBeTruthy();
    expect(await screen.findByText("MEDIA_AGENT_OFFLINE")).toBeTruthy();
    expect(screen.getByText(/req-abc123/)).toBeTruthy();
  });

  // A deployment with no SFU must say so, not show an empty player.
  it("explains an unconfigured provider instead of spinning", async () => {
    mediaMocks.startLiveSession.mockRejectedValue(
      new ApiError(503, "unavailable", {
        error: {
          code: "MEDIA_PROVIDER_UNCONFIGURED",
          message: "not available",
          request_id: "req-1",
          retryable: false,
        },
      }),
    );

    render(<LivePlayer deviceId="device-1" transport={new ControlledTransport()} autoStart />);

    expect(
      await screen.findByText("Live video is not enabled on this deployment yet."),
    ).toBeTruthy();
    // Not retryable, so the action offers a fresh start rather than a retry.
    expect(await screen.findByRole("button", { name: "Start live view" })).toBeTruthy();
  });

  // A publisher failure is more specific than anything the viewer could infer.
  it("surfaces a session failure code from the control plane", async () => {
    mediaMocks.startLiveSession.mockResolvedValue({
      session: { ...session, state: "failed", failure_code: "CAPTURE_FAILED" },
    });

    render(<LivePlayer deviceId="device-1" transport={new ControlledTransport()} autoStart />);

    expect(await screen.findByText("The device could not capture its screen.")).toBeTruthy();
    expect(await screen.findByText("CAPTURE_FAILED")).toBeTruthy();
  });

  // A spinner with no deadline is a UI that never admits failure.
  it("times out a publisher that never arrives", async () => {
    vi.useFakeTimers();
    try {
      const transport = new ControlledTransport();
      render(<LivePlayer deviceId="device-1" transport={transport} autoStart />);

      // Let the two awaited API calls settle under fake timers.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
        await vi.advanceTimersByTimeAsync(16_000);
      });
      expect(screen.queryByText("TIMEOUT")).toBeNull();
      await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });

      expect(screen.getByText("The device did not start sending in time.")).toBeTruthy();
      expect(screen.getByText("TIMEOUT")).toBeTruthy();
    } finally {
      vi.useRealTimers();
    }
  });

  it("detaches the viewer when stopped", async () => {
    const transport = new ControlledTransport();
    render(<LivePlayer deviceId="device-1" transport={transport} autoStart />);

    await waitFor(() => expect(transport.events).not.toBeNull());
    const stream = fakeStream();
    transport.events!.onStream(stream);
    transport.events!.onState("live");

    const stopButton = await screen.findByRole("button", { name: "Stop" });
    stopButton.click();

    await waitFor(() => expect(mediaMocks.stopMediaSession).toHaveBeenCalledWith("session-1", "viewer-lease-1"));
    expect(stream._track.stop).toHaveBeenCalled();
    expect(transport.stopped).toBe(true);
  });

  it("renders in Arabic without falling back to English", async () => {
    await i18n.changeLanguage("ar");
    const transport = new ControlledTransport();
    render(<LivePlayer deviceId="device-1" transport={transport} autoStart />);

    expect(await screen.findByText("جارٍ الاتصال ببث الفيديو…")).toBeTruthy();

    await waitFor(() => expect(transport.events).not.toBeNull());
    transport.events!.onStream(fakeStream());
    transport.events!.onState("live");
    expect(await screen.findByText("مباشر")).toBeTruthy();

    await i18n.changeLanguage("en");
  });
});

it("ends the backend session when its player is unmounted", async () => {
 const transport = new ControlledTransport();
 const view = render(<LivePlayer deviceId="device-1" transport={transport} autoStart />);
 await waitFor(() => expect(transport.connectCalls).toBe(1));
 view.unmount();
 await waitFor(() => expect(mediaMocks.stopMediaSession).toHaveBeenCalledWith("session-1", "viewer-lease-1"));
});
it("does not stop another tab's room when an unleased start response arrives late", async () => {
 let resolve!: (value: { session: typeof session }) => void;
 mediaMocks.startLiveSession.mockReturnValueOnce(new Promise(r => { resolve = r; }));
 const transport = new ControlledTransport();
 const view = render(<LivePlayer deviceId="device-1" transport={transport} autoStart />);
 view.unmount();
 await act(async () => { resolve({ session }); });
 expect(mediaMocks.stopMediaSession).not.toHaveBeenCalled();
 expect(transport.connectCalls).toBe(0);
});

it("surfaces a publisher failure that happens after starting", async () => {
  vi.useFakeTimers();
  try {
    mediaMocks.heartbeatMediaSession.mockResolvedValue({ session: { ...session, state: "failed", failure_code: "CAPTURE_FAILED" } });
    render(<LivePlayer deviceId="device-1" transport={new ControlledTransport()} autoStart />);
    await act(async () => { await vi.advanceTimersByTimeAsync(1600); });
    expect(screen.getByText("The device could not capture its screen.")).toBeTruthy();
    expect(mediaMocks.stopMediaSession).toHaveBeenCalledWith("session-1", "viewer-lease-1");
  } finally { vi.useRealTimers(); }
});

it("stops the local stream when its viewer lease expires", async () => {
  vi.useFakeTimers();
  try {
    const transport = new ControlledTransport();
    mediaMocks.heartbeatMediaSession.mockRejectedValue(new ApiError(409, "expired", {
      error: { code: "SESSION_ENDED", message: "Viewer session expired.", retryable: false },
    }));
    render(<LivePlayer deviceId="device-1" transport={transport} autoStart />);
    await act(async () => { await vi.advanceTimersByTimeAsync(1600); });
    expect(transport.stopped).toBe(true);
    expect(mediaMocks.stopMediaSession).toHaveBeenCalledWith("session-1", "viewer-lease-1");
    expect(mediaMocks.heartbeatMediaSession).toHaveBeenCalledTimes(1);
  } finally { vi.useRealTimers(); }
});

it("can switch devices while the old start request is pending", async () => {
  let resolve!: (value: { session: typeof session }) => void;
  mediaMocks.startLiveSession.mockReturnValueOnce(new Promise(r => { resolve = r; }));
  const transport = new ControlledTransport();
  const view = render(<LivePlayer deviceId="device-1" transport={transport} autoStart />);
  view.rerender(<LivePlayer deviceId="device-2" transport={transport} autoStart />);
  await waitFor(() => expect(mediaMocks.startLiveSession).toHaveBeenCalledWith("device-2"));
  await act(async () => { resolve({ session: { ...session, id: "old-session" } }); });
  expect(mediaMocks.stopMediaSession).not.toHaveBeenCalledWith("old-session", "viewer-lease-1");
  expect(transport.connectCalls).toBe(1);
});

it("names what actually failed on the device, not only the failure code", async () => {
  vi.useFakeTimers();
  try {
    mediaMocks.heartbeatMediaSession.mockResolvedValue({ session: {
      ...session, state: "failed", failure_code: "CAPTURE_FAILED",
      publisher_metrics: { failure_reason: "resumed_from_sleep" },
    } });
    render(<LivePlayer deviceId="device-1" transport={new ControlledTransport()} autoStart />);
    await act(async () => { await vi.advanceTimersByTimeAsync(1600); });
    expect(screen.getByText("The device could not capture its screen.")).toBeTruthy();
    expect(screen.getByText("The device woke from sleep and could not restore screen capture.")).toBeTruthy();
    // Capture failures after sleep usually clear on a fresh attempt.
    expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
  } finally { vi.useRealTimers(); }
});

it("shows a locked screen as a pause that does not time out", async () => {
  vi.useFakeTimers();
  try {
    mediaMocks.heartbeatMediaSession.mockResolvedValue({ session: {
      ...session, state: "negotiating", publisher_metrics: { pause_reason: "locked" },
    } });
    render(<LivePlayer deviceId="device-1" transport={new ControlledTransport()} autoStart />);
    await act(async () => { await vi.advanceTimersByTimeAsync(1600); });
    expect(screen.getByText("The screen is locked. Live view resumes by itself when it is unlocked.")).toBeTruthy();
    // Well past the connection deadline, a paused session is still waiting.
    await act(async () => { await vi.advanceTimersByTimeAsync(90_000); });
    expect(screen.queryByText("TIMEOUT")).toBeNull();
    expect(screen.getByRole("button", { name: "Stop" })).toBeTruthy();
  } finally { vi.useRealTimers(); }
});

it("explains which stage a timeout stalled in", async () => {
  vi.useFakeTimers();
  try {
    mediaMocks.heartbeatMediaSession.mockResolvedValue({ session: { ...session, state: "negotiating" } });
    render(<LivePlayer deviceId="device-1" transport={new ControlledTransport()} autoStart />);
    await act(async () => { await vi.advanceTimersByTimeAsync(46_000); });
    expect(screen.getByText("TIMEOUT")).toBeTruthy();
    expect(screen.getByText("The device connected to the video service, but no screen image arrived.")).toBeTruthy();
  } finally { vi.useRealTimers(); }
});

it("does not offer to start when the device is offline", async () => {
  render(<LivePlayer deviceId="device-1" transport={new ControlledTransport()} online={false} />);
  expect(screen.getByText(/device is offline/)).toBeTruthy();
  expect((screen.getByRole("button", { name: "Start live view" }) as HTMLButtonElement).disabled).toBe(true);
});

describe("several screens side by side (ticket 169)", () => {
  /** Drives a session to live with the given publisher metrics on the poll. */
  async function goLive(metrics: Record<string, unknown>) {
    vi.useFakeTimers();
    mediaMocks.heartbeatMediaSession.mockResolvedValue({ session: { ...session, state: "live", publisher_metrics: metrics } });
    const transport = new ControlledTransport();
    render(<LivePlayer deviceId="device-1" transport={transport} autoStart />);
    await act(async () => { await vi.advanceTimersByTimeAsync(10); });
    act(() => {
      transport.events!.onStream(fakeStream());
      transport.events!.onState("live");
    });
    await act(async () => { await vi.advanceTimersByTimeAsync(1600); });
    return transport;
  }

  it("shows how many screens the device sends", async () => {
    try {
      await goLive({ frames_published: 10, monitor_count: 2 });
      expect(screen.getByTestId("live-screens").textContent).toBe("2 screens");
    } finally { vi.useRealTimers(); }
  });

  it("says nothing extra for a single screen or an older device", async () => {
    try {
      await goLive({ frames_published: 10, monitor_count: 1 });
      expect(screen.queryByTestId("live-screens")).toBeNull();
    } finally { vi.useRealTimers(); }
  });

  it("names the screens in Arabic", async () => {
    await i18n.changeLanguage("ar");
    try {
      await goLive({ frames_published: 10, monitor_count: 2 });
      expect(screen.getByTestId("live-screens").textContent).toBe("شاشتان");
    } finally {
      vi.useRealTimers();
      await i18n.changeLanguage("en");
    }
  });

  it("widens the stage to a side-by-side picture and keeps 16:9 otherwise", async () => {
    try {
      await goLive({ frames_published: 10, monitor_count: 2 });
      const video = screen.getByTestId("live-video") as HTMLVideoElement;
      const stage = video.parentElement as HTMLElement;
      Object.defineProperty(video, "videoWidth", { configurable: true, value: 1920 });
      Object.defineProperty(video, "videoHeight", { configurable: true, value: 540 });
      act(() => { video.dispatchEvent(new Event("loadedmetadata")); });
      expect(Number(stage.style.getPropertyValue("--live-aspect"))).toBeCloseTo(1920 / 540, 3);

      Object.defineProperty(video, "videoWidth", { configurable: true, value: 1512 });
      Object.defineProperty(video, "videoHeight", { configurable: true, value: 982 });
      act(() => { video.dispatchEvent(new Event("resize")); });
      expect(stage.style.getPropertyValue("--live-aspect")).toBe("");
    } finally { vi.useRealTimers(); }
  });
});

describe("stageAspect", () => {
  it("keeps 16:9 for ordinary screens and unknown sizes", () => {
    expect(stageAspect(1920, 1080)).toBeNull();
    expect(stageAspect(1512, 982)).toBeNull();
    expect(stageAspect(1080, 1920)).toBeNull();
    expect(stageAspect(0, 0)).toBeNull();
  });

  it("follows a wide picture, within a limit", () => {
    expect(stageAspect(1920, 540)).toBeCloseTo(3.556, 3);
    expect(stageAspect(1920, 360)).toBeCloseTo(5.333, 3);
    expect(stageAspect(1920, 100)).toBe(6);
  });
});
