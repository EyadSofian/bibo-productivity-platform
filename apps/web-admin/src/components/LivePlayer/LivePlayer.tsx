import { useCallback, useEffect, useRef, useState } from "react";
import type { CSSProperties } from "react";
import { useTranslation } from "react-i18next";
import { heartbeatMediaSession, mediaErrorOf, mintViewerToken, startLiveSession, stopMediaSession } from "../../api/media";
import type { MediaFailureCode, MediaSession, MediaSessionState } from "../../api/media";
import type { MediaTransport, TransportState } from "../../media/transport";
import { releaseStream } from "../../media/transport";
import { Icon } from "../../ui/Icon";

/**
 * The live screen player.
 *
 * A MediaStream bound to a <video> element. Not an <img>, not a canvas blitting
 * loop, not a sequence of images dressed up as a stream -- those are what this
 * product retired, and the CI guard fails the build if one reappears here
 * (docs/adr/0002-video-first-media-plane.md).
 */

/** How long a connection may sit in a non-live state before the viewer is told
 *  something is wrong. A spinner with no timeout is a UI that never admits
 *  failure, so every waiting state has a deadline. */
// The desktop waits for its next poll, starts a separate capture process, and
// negotiates WebRTC. A 15-second deadline regularly closed the room while that
// first connection was still completing on a waking Windows machine.
const CONNECT_TIMEOUT_MS = 45_000;

/** The stage is never narrower than 16:9, so a single screen looks exactly as
 *  before; a wider picture (several screens side by side) widens it up to this. */
const STAGE_MIN_ASPECT = 16 / 9;
const STAGE_MAX_ASPECT = 6;

/** Stage aspect ratio for a video of the given size, or null to keep 16:9. */
export function stageAspect(width: number, height: number): number | null {
  if (!(width > 0) || !(height > 0)) return null;
  const aspect = width / height;
  if (aspect <= STAGE_MIN_ASPECT) return null;
  return Math.min(aspect, STAGE_MAX_ASPECT);
}

/** Everything the player can be showing. Each has its own message: a viewer
 *  told only "unavailable" learns nothing and asks a human instead. */
export type PlayerPhase =
  | "idle"
  | "starting"
  | "waiting_for_agent"
  | "connecting"
  | "live"
  | "reconnecting"
  | "paused"
  | "ended"
  | "error";

export type PlayerError = {
  /** Machine-readable, from the API envelope or a transport failure. */
  code: string;
  message: string;
  /** What actually happened on the device, when the publisher said. */
  detail?: string;
  requestId?: string;
  retryable: boolean;
};

export type LivePlayerProps = {
  deviceId: string;
  /** How to reach the media plane. Injected so the player can be driven by a
   *  real SFU, or by the synthetic publisher when there is no SFU to reach. */
  transport: MediaTransport;
  /** Where the SFU lives; unused by transports that need no server. */
  serverUrl?: string;
  /** Called whenever the session changes, so a parent can show session details
   *  without re-fetching. */
  onSession?: (session: MediaSession | null) => void;
  autoStart?: boolean;
  /** False when the device is known to be offline: starting is pointless. */
  online?: boolean;
};

export function LivePlayer({ deviceId, transport, serverUrl, onSession, autoStart = false, online = true }: LivePlayerProps) {
  const { t } = useTranslation("live");
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const teardownRef = useRef<(() => void) | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const timeoutRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  // Guards every async continuation: a response that lands after the viewer
  // stopped must not restart what they just stopped.
  const runRef = useRef(0);
  const sessionRef = useRef<MediaSession | null>(null);
  const viewerSessionRef = useRef<string | undefined>(undefined);
  const startingRef = useRef<number | null>(null);
  const pollRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  // What the control plane last said, so a timeout can name the stage it
  // stalled in instead of a bare TIMEOUT.
  const serverStateRef = useRef<MediaSessionState | null>(null);
  const captureIssueRef = useRef<string | undefined>(undefined);

  const [phase, setPhase] = useState<PlayerPhase>("idle");
  const [error, setError] = useState<PlayerError | null>(null);
  const [pauseReason, setPauseReason] = useState<string | null>(null);
  const [waitingSince, setWaitingSince] = useState<number | null>(null);
  const [now, setNow] = useState(() => Date.now());
  // Screens in the picture, as the device reports them, and the picture's
  // shape: a device with two or three screens sends them side by side in one
  // wide frame, and the stage widens to fit it instead of shrinking it.
  const [screens, setScreens] = useState(0);
  const [aspect, setAspect] = useState<number | null>(null);

  const clearTimer = () => {
    if (timeoutRef.current !== undefined) {
      clearTimeout(timeoutRef.current);
      timeoutRef.current = undefined;
    }
  };

  const detachStream = useCallback(() => {
    if (videoRef.current) videoRef.current.srcObject = null;
    releaseStream(streamRef.current);
    streamRef.current = null;
  }, []);

  const teardown = useCallback(() => {
    runRef.current += 1;
    startingRef.current = null;
    clearTimeout(pollRef.current);
    pollRef.current = undefined;
    clearTimer();
    const previous = sessionRef.current;
    const previousViewerSession = viewerSessionRef.current;
    sessionRef.current = null;
    viewerSessionRef.current = undefined;
    if (previous && previousViewerSession) void stopMediaSession(previous.id, previousViewerSession).catch(() => {});
    teardownRef.current?.();
    teardownRef.current = null;
    detachStream();
  }, [detachStream]);

  const fail = useCallback((err: PlayerError) => {
    setError(err);
    setPhase("error");
    teardown();
  }, [teardown]);

  // A failure code from the publisher is more specific than anything the viewer
  // could infer, so it becomes the message rather than a generic error.
  const failFromSession = useCallback(
    (s: MediaSession) => {
      const code = (s.failure_code || "TIMEOUT") as MediaFailureCode;
      const reason = s.publisher_metrics?.failure_reason;
      fail({
        code,
        message: t(`failure.${code}`, { defaultValue: t("failure.unknown") }),
        detail: reason ? t(`reason.${reason}`, { defaultValue: "" }) || undefined : undefined,
        // A capture failure after sleep or a display change usually clears
        // on a fresh attempt, so offer it rather than a dead end.
        retryable: code === "AGENT_OFFLINE" || code === "ICE_FAILED" || code === "TIMEOUT" || code === "CAPTURE_FAILED",
      });
    },
    [fail, t],
  );

  /** The stage a stalled connection was stuck in, in words an admin can act on. */
  const timeoutDetail = useCallback(() => {
    const issue = captureIssueRef.current;
    if (issue && issue !== "none") {
      const known = t(`reason.${issue}`, { defaultValue: "" });
      if (known) return known;
    }
    switch (serverStateRef.current) {
      case "waiting_for_agent":
        return t("timeout.noAgent");
      case "negotiating":
        return t("timeout.noFirstFrame");
      case "live":
      case "reconnecting":
        return t("timeout.lostVideo");
      default:
        return t("timeout.noSession");
    }
  }, [t]);

  const armTimeout = useCallback(
    (run: number) => {
      clearTimer();
      timeoutRef.current = setTimeout(() => {
        if (runRef.current !== run) return;
        // Never leave a spinner running forever: after the deadline the viewer
        // gets a code they can report and a button they can press.
        fail({
          code: "TIMEOUT",
          message: t("failure.TIMEOUT"),
          detail: timeoutDetail(),
          retryable: true,
        });
        teardownRef.current?.();
        teardownRef.current = null;
      }, CONNECT_TIMEOUT_MS);
    },
    [fail, t, timeoutDetail],
  );

  const onTransportState = useCallback(
    (run: number, state: TransportState) => {
      if (runRef.current !== run) return;
      switch (state) {
        case "connecting":
          setPhase("connecting");
          break;
        case "waiting_for_publisher":
          setPhase("waiting_for_agent");
          break;
        case "live":
          clearTimer();
          setPhase("live");
          setError(null);
          break;
        case "reconnecting":
          setPhase("reconnecting");
          armTimeout(run);
          break;
        case "closed":
          teardown();
          setPhase((current) => (current === "error" ? current : "ended"));
          break;
        case "failed":
          break;
        case "idle":
          break;
      }
    },
    [armTimeout, teardown],
  );

  const start = useCallback(async () => {
    if (startingRef.current === runRef.current) return;
    const previous = sessionRef.current;
    const previousViewerSession = viewerSessionRef.current;
    sessionRef.current = null;
    viewerSessionRef.current = undefined;
    teardown();
    const run = runRef.current;
    startingRef.current = run;
    serverStateRef.current = null;
    captureIssueRef.current = undefined;
    setPauseReason(null);
    setScreens(0);
    setAspect(null);
    try {
      if (previous && previousViewerSession) await stopMediaSession(previous.id, previousViewerSession).catch(() => {});
      if (runRef.current !== run) return;

      setError(null);
      setPhase("starting");
      armTimeout(run);

      let started: MediaSession;
      try {
        started = (await startLiveSession(deviceId)).session;
      } catch (err) {
        if (runRef.current !== run) return;
        clearTimer();
        const detail = mediaErrorOf(err);
        fail(
          detail
            ? {
                code: detail.code,
                message: t(`error.${detail.code}`, { defaultValue: detail.message }),
                requestId: detail.request_id,
                retryable: detail.retryable,
              }
            : { code: "UNKNOWN", message: t("error.unknown"), retryable: true },
        );
        return;
      }
      if (runRef.current !== run) {
        return;
      }
      sessionRef.current = started;

      onSession?.(started);
      if (started.state === "failed") {
        clearTimer();
        failFromSession(started);
        return;
      }
      setPhase("waiting_for_agent");

      // Poll serially so publisher failures and policy stops reach the viewer.
      const poll = async () => {
        try {
          const { session: latest } = await heartbeatMediaSession(started.id, viewerSessionRef.current);
          if (runRef.current !== run) return;
          onSession?.(latest);
          serverStateRef.current = latest.state;
          captureIssueRef.current = latest.publisher_metrics?.capture_issue;
          const count = latest.publisher_metrics?.monitor_count;
          if (typeof count === "number" && count > 0) setScreens(count);
          if (latest.state === "failed") { failFromSession(latest); return; }
          // The device paused capture (lock screen, a private app). That is
          // not a failure: say why, and keep the session until it resumes.
          const paused = latest.publisher_metrics?.pause_reason;
          if (paused && latest.state !== "live") {
            setPauseReason(paused);
            setPhase("paused");
            armTimeout(run);
          } else if (!paused) {
            setPauseReason(null);
            setPhase((current) => (current === "paused" ? "reconnecting" : current));
          }
          if (latest.state === "ended" || latest.state === "ending") {
            teardown();
            setPhase("ended");
            return;
          }
        } catch (err) {
          if (runRef.current !== run) return;
          const detail = mediaErrorOf(err);
          if (detail && !detail.retryable) {
            fail({ code: detail.code, message: t(`error.${detail.code}`, { defaultValue: detail.message }), requestId: detail.request_id, retryable: true });
            return;
          }
          // A transient outage may recover before the server's viewer lease expires.
        }
        if (runRef.current === run) pollRef.current = setTimeout(poll, 1500);
      };
      let token: Awaited<ReturnType<typeof mintViewerToken>>;
      try {
        token = await mintViewerToken(started.id);
      } catch (err) {
        if (runRef.current !== run) return;
        clearTimer();
        const detail = mediaErrorOf(err);
        fail(
          detail
            ? {
                code: detail.code,
                message: t(`error.${detail.code}`, { defaultValue: detail.message }),
                requestId: detail.request_id,
                retryable: detail.retryable,
              }
            : { code: "UNKNOWN", message: t("error.unknown"), retryable: true },
        );
        return;
      }
      if (runRef.current !== run) {
        if (token.viewer_session_id) await stopMediaSession(started.id, token.viewer_session_id).catch(() => {});
        return;
      }
      viewerSessionRef.current = token.viewer_session_id;
      pollRef.current = setTimeout(poll, 1500);

      try {
        const stop = await transport.connect(
          { token: token.token, room: token.room, url: token.url ?? serverUrl },
          {
            onStream: (stream) => {
              if (runRef.current !== run) {
                releaseStream(stream);
                return;
              }
              streamRef.current = stream;
              if (videoRef.current) {
                videoRef.current.srcObject = stream;
                // Autoplay can still be refused (a policy the page cannot see);
                // muted playback is normally allowed, and a rejection must not
                // throw into an unhandled promise.
                void videoRef.current.play().catch(() => {});
              }
            },
            onStreamLost: () => {
              if (runRef.current !== run) return;
              detachStream();
              setPhase("reconnecting");
              armTimeout(run);
            },
            onState: (state) => onTransportState(run, state),
            onError: (err) => {
              if (runRef.current !== run) return;
              clearTimer();
              fail({ code: "TRANSPORT_FAILED", message: err.message || t("error.transport"), retryable: true });
            },
          },
        );
        if (runRef.current !== run) {
          stop();
          return;
        }
        teardownRef.current = stop;
      } catch (err) {
        if (runRef.current !== run) return;
        clearTimer();
        fail({
          code: "TRANSPORT_FAILED",
          message: err instanceof Error ? err.message : t("error.transport"),
          retryable: true,
        });
      }
    } finally {
      if (startingRef.current === run) startingRef.current = null;
    }
  }, [armTimeout, deviceId, detachStream, fail, failFromSession, onSession, onTransportState, serverUrl, t, teardown, transport]);

  const stop = useCallback(async () => {
    const current = sessionRef.current;
    const viewerSession = viewerSessionRef.current;
    sessionRef.current = null;
    viewerSessionRef.current = undefined;
    teardown();
    setPhase("idle");
    setError(null);
    if (current && viewerSession) {
      // Detaching this viewer. The session survives while others watch, so this
      // is safe to call whenever the player goes away.
      try {
        const result = await stopMediaSession(current.id, viewerSession);
        onSession?.(result.session);
      } catch {
        // A stop that fails changes nothing the viewer can act on: the local
        // teardown has already happened and the session expires on its own.
      }
    }
  }, [onSession, teardown]);

  const waiting = phase === "starting" || phase === "waiting_for_agent" || phase === "connecting" || phase === "reconnecting";

  // A visible elapsed counter while connecting: a silent spinner reads as
  // "stuck" long before the deadline.
  useEffect(() => {
    if (!waiting) {
      setWaitingSince(null);
      return;
    }
    setWaitingSince((since) => since ?? Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [waiting]);

  useEffect(() => {
    if (autoStart) void start();
    // Unmounting must release the tracks. A stream left running after the
    // player is gone is a privacy failure, not a leak.
    return () => teardown();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [deviceId]);

  const onVideoSize = useCallback(() => {
    const video = videoRef.current;
    if (video) setAspect(stageAspect(video.videoWidth, video.videoHeight));
  }, []);

  const elapsed = waitingSince ? Math.max(0, Math.floor((now - waitingSince) / 1000)) : 0;
  const offlineIdle = !online && (phase === "idle" || phase === "ended" || phase === "error");

  return (
    <section className="live-player" data-phase={phase}>
      <div
        className="live-player__stage"
        style={aspect ? ({ "--live-aspect": String(aspect) } as CSSProperties) : undefined}
      >
        {/* Muted and playsInline so autoplay is permitted; this is a monitoring
            feed, and audio is not part of it in this slice. */}
        <video
          ref={videoRef}
          className="live-player__video"
          autoPlay
          playsInline
          muted
          data-testid="live-video"
          aria-label={t("videoLabel")}
          onLoadedMetadata={onVideoSize}
          onResize={onVideoSize}
        />

        {phase !== "live" && (
          <div className="live-player__overlay" role="status" aria-live="polite">
            {waiting && <span className="live-player__spinner" aria-hidden />}
            {phase === "paused" && (
              <span className="live-player__pause" aria-hidden>
                <Icon name="pause" />
              </span>
            )}
            <p className="live-player__status">
              {offlineIdle && !error ? t("offline") : t(`phase.${phase}`)}
            </p>
            {waiting && elapsed >= 3 ? (
              <p className="live-player__hint">
                {t("elapsed", { seconds: elapsed })}
                {phase === "waiting_for_agent" && elapsed >= 10 ? ` · ${t("hint.agentSlow")}` : ""}
              </p>
            ) : null}
            {phase === "paused" && pauseReason ? (
              <p className="live-player__hint">{t(`pause.${pauseReason}`, { defaultValue: t("pause.paused") })}</p>
            ) : null}
            {error && (
              <>
                <p className="live-player__error">{error.message}</p>
                {error.detail ? <p className="live-player__detail">{error.detail}</p> : null}
                <p className="live-player__code">
                  <code>{error.code}</code>
                  {error.requestId ? <span className="live-player__request-id"> · {error.requestId}</span> : null}
                </p>
              </>
            )}
          </div>
        )}

        {phase === "live" && (
          <span className="live-player__badge">
            <span className="dot dot-live" aria-hidden />
            {t("phase.live")}
          </span>
        )}
        {phase === "live" && screens >= 2 && (
          <span className="live-player__badge live-player__screens" title={t("screensHint")} data-testid="live-screens">
            <Icon name="monitor" />
            {t("screens", { count: screens })}
          </span>
        )}
      </div>

      <div className="live-player__actions">
        {phase === "live" || waiting || phase === "paused" ? (
          <button type="button" className="btn" onClick={() => void stop()}>
            <Icon name="stop" />
            {t("action.stop")}
          </button>
        ) : (
          <button type="button" className="btn btn-primary" disabled={!online} onClick={() => void start()}>
            <Icon name={phase === "error" && error?.retryable ? "refresh" : "play"} />
            {phase === "error" && error?.retryable ? t("action.retry") : t("action.start")}
          </button>
        )}
      </div>
    </section>
  );
}
