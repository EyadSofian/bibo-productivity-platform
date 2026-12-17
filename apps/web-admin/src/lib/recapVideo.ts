import { mintPlaybackToken } from "../api/media";
import { recordingSpan } from "./dayModel";
import type { recordingWithin } from "./idlePeriods";

export type RecapScene = {
  title: string;
  lines: Array<{ label: string; value?: string }>;
  evidence?: NonNullable<ReturnType<typeof recordingWithin>>;
};

const WIDTH = 1280;
const HEIGHT = 720;
const SCENE_MS = 3300;

async function recordingFrame(evidence: RecapScene["evidence"], signal: AbortSignal): Promise<HTMLCanvasElement | null> {
  if (!evidence || signal.aborted) return null;
  const video = document.createElement("video");
  video.crossOrigin = "anonymous";
  video.muted = true;
  video.preload = "auto";
  try {
    const { url } = await mintPlaybackToken(evidence.recording.id);
    signal.throwIfAborted();
    return await new Promise<HTMLCanvasElement | null>((resolve) => {
      const finish = (frame: HTMLCanvasElement | null) => {
        clearTimeout(timeout);
        signal.removeEventListener("abort", abort);
        resolve(frame);
      };
      const abort = () => finish(null);
      const timeout = window.setTimeout(abort, 3500);
      const offset = evidence.at - recordingSpan(evidence.recording).start;
      const draw = () => {
        if (!video.videoWidth || video.seeking || Math.abs(video.currentTime - offset) > 0.1) return;
        const frame = document.createElement("canvas");
        const ratio = Math.min(1, 1100 / video.videoWidth, 450 / video.videoHeight);
        frame.width = video.videoWidth * ratio;
        frame.height = video.videoHeight * ratio;
        const ctx = frame.getContext("2d");
        if (!ctx) { finish(null); return; }
        try {
          ctx.drawImage(video, 0, 0, frame.width, frame.height);
          ctx.getImageData(0, 0, 1, 1);
          finish(frame);
        } catch { finish(null); }
      };
      signal.addEventListener("abort", abort, { once: true });
      video.onloadedmetadata = () => {
        if (Number.isFinite(video.duration) && offset >= video.duration) finish(null);
        else if (offset > 0) video.currentTime = offset;
      };
      video.onloadeddata = draw;
      video.onseeked = draw;
      video.onerror = abort;
      video.src = url;
    });
  } catch {
    return null;
  } finally {
    video.onloadedmetadata = video.onloadeddata = video.onseeked = video.onerror = null;
    if (video.hasAttribute("src")) {
      video.removeAttribute("src");
      video.load();
    }
  }
}

export async function renderRecapVideo(
  scenes: RecapScene[], header: string, rtl: boolean, noFrame: string, signal: AbortSignal,
): Promise<{ blob: Blob; extension: string }> {
  const canvas = document.createElement("canvas");
  canvas.width = WIDTH;
  canvas.height = HEIGHT;
  const ctx = canvas.getContext("2d");
  if (!ctx || typeof canvas.captureStream !== "function" || typeof MediaRecorder === "undefined") {
    throw new Error("video encoding unavailable");
  }
  const mimeType = ["video/mp4", "video/webm;codecs=vp8", "video/webm"].find((mime) => MediaRecorder.isTypeSupported(mime));
  if (!mimeType) throw new Error("video encoding unavailable");

  const frames = await Promise.all(scenes.map((scene) => recordingFrame(scene.evidence, signal)));
  signal.throwIfAborted();
  const stream = canvas.captureStream(24);
  let recorder: MediaRecorder;
  try {
    recorder = new MediaRecorder(stream, { mimeType, videoBitsPerSecond: 2_000_000 });
  } catch (error) {
    stream.getTracks().forEach((track) => track.stop());
    throw error;
  }
  const chunks: Blob[] = [];
  const font = rtl ? '"IBM Plex Sans Arabic", sans-serif' : '"Plus Jakarta Sans Variable", sans-serif';

  function paint(index: number, progress: number) {
    if (!ctx) return;
    const scene = scenes[index];
    const frame = frames[index];
    const inset = 88;
    const startX = rtl ? WIDTH - inset : inset;
    ctx.fillStyle = "#101a35";
    ctx.fillRect(0, 0, WIDTH, HEIGHT);
    ctx.direction = rtl ? "rtl" : "ltr";
    ctx.textAlign = rtl ? "right" : "left";
    ctx.fillStyle = "#c0d3ff";
    ctx.font = `500 28px ${font}`;
    ctx.fillText(header, startX, 70, WIDTH - inset * 2);
    ctx.fillStyle = "#ffffff";
    ctx.font = `700 63px ${font}`;
    ctx.fillText(scene.title, startX, 155, WIDTH - inset * 2);
    if (frame) ctx.drawImage(frame, (WIDTH - frame.width) / 2, 184 + (450 - frame.height) / 2);
    else {
      const lines = scene.evidence ? [{ label: noFrame }] : scene.lines;
      lines.forEach(({ label, value }, row) => {
        const y = 220 + row * 84;
        ctx.fillStyle = "#23345c";
        ctx.fillRect(inset, y, WIDTH - inset * 2, 66);
        ctx.fillStyle = "#f4f7ff";
        ctx.font = `500 32px ${font}`;
        ctx.textAlign = rtl ? "right" : "left";
        ctx.fillText(label, startX + (rtl ? -22 : 22), y + 44, value ? 760 : 1050);
        if (!value) return;
        ctx.fillStyle = "#c0d3ff";
        ctx.textAlign = rtl ? "left" : "right";
        ctx.fillText(value, rtl ? inset + 22 : WIDTH - inset - 22, y + 44, 250);
      });
    }
    ctx.fillStyle = "#23345c";
    ctx.fillRect(inset, 668, WIDTH - inset * 2, 5);
    ctx.fillStyle = "#6d98ff";
    const width = (WIDTH - inset * 2) * progress;
    ctx.fillRect(rtl ? WIDTH - inset - width : inset, 668, width, 5);
  }

  return new Promise((resolve, reject) => {
    let tick = 0;
    const clean = () => {
      clearInterval(tick);
      signal.removeEventListener("abort", cancel);
      stream.getTracks().forEach((track) => track.stop());
    };
    const cancel = () => {
      if (recorder.state !== "inactive") recorder.stop();
      clean();
      reject(signal.reason);
    };
    recorder.ondataavailable = (event) => { if (event.data.size) chunks.push(event.data); };
    recorder.onerror = () => { clean(); reject(new Error("video encoder failed")); };
    recorder.onstop = () => {
      clean();
      const blob = new Blob(chunks, { type: recorder.mimeType });
      if (!blob.size) reject(new Error("video encoder returned no data"));
      else resolve({ blob, extension: mimeType === "video/mp4" ? "mp4" : "webm" });
    };
    signal.addEventListener("abort", cancel, { once: true });
    try {
      paint(0, 0);
      recorder.start();
      const start = performance.now();
      const length = scenes.length * SCENE_MS;
      tick = window.setInterval(() => {
        const elapsed = performance.now() - start;
        if (elapsed >= length) {
          clearInterval(tick);
          recorder.stop();
          return;
        }
        paint(Math.floor(elapsed / SCENE_MS), elapsed / length);
      }, 1000 / 24);
    } catch (error) { clean(); reject(error); }
  });
}
