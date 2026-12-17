import { fetchImageObjectUrl } from "../api/client";
import { mintPlaybackToken } from "../api/media";
import { recordingSpan } from "./dayModel";
import { RECAP_SECONDS, type RecapIcon, type RecapScene, type RecapSource } from "./recapScenes";

const WIDTH = 720;
const HEIGHT = 1280;
const FPS = 30;
const GUTTER = 48;
const CONTENT = WIDTH - GUTTER * 2;
const INK = "#f5f7ff";
const MUTED = "#b0bce9";
const CARD = "#10194e";
const LINE = "#24336e";
const BLUE = "#5c8dff";
const GREEN = "#4bdd92";
const ORANGE = "#ff7825";
const AMBER = "#ffbf59";

async function recordingFrame(evidence: Extract<RecapSource, { kind: "recording" }>, signal: AbortSignal): Promise<HTMLCanvasElement | null> {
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

type CapturedFrame = { content: HTMLCanvasElement | HTMLImageElement; caption: string };

async function loadCapture(sources: RecapSource[], signal: AbortSignal): Promise<CapturedFrame | null> {
  for (const source of sources) {
    signal.throwIfAborted();
    if (source.kind === "recording") {
      const content = await recordingFrame(source, signal);
      if (content) return { content, caption: source.caption };
      continue;
    }
    let url: string | undefined;
    try {
      url = await fetchImageObjectUrl(source.id);
      signal.throwIfAborted();
      const content = new Image();
      content.src = url;
      await content.decode();
      return { content, caption: source.caption };
    } catch {
      signal.throwIfAborted();
    } finally {
      if (url) URL.revokeObjectURL(url);
    }
  }
  return null;
}

const ICONS: Record<RecapIcon, string> = {
  activity: "M2 12h4l3-7 5 14 3-7h5",
  clock: "M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0 M12 7v5l3 2",
  globe: "M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0 M3 12h18 M12 3c-5 5-5 13 0 18 5-5 5-13 0-18",
  tasks: "M9 6h12 M9 12h12 M9 18h12 M3 6l1 1 2-3 M3 12l1 1 2-3 M3 18l1 1 2-3",
  monitor: "M3 4h18v13H3z M12 17v4 M7 21h10",
  link: "M10 14l4-4 M9 16l-1 1a3 3 0 0 1-4-4l4-4a3 3 0 0 1 4 0 M15 8l1-1a3 3 0 0 1 4 4l-4 4a3 3 0 0 1-4 0",
};
const clamp = (value: number) => Math.max(0, Math.min(1, value));
const ease = (value: number) => 1 - (1 - clamp(value)) ** 3;

function portraitPainter(ctx: CanvasRenderingContext2D, rtl: boolean, options: { date: string; noFrame: string; noEntries: string; dayNumbers: string }) {
  const start = rtl ? WIDTH - GUTTER : GUTTER;
  const dir = rtl ? -1 : 1;
  const align = rtl ? "right" : "left";
  const font = rtl ? '"IBM Plex Sans Arabic", sans-serif' : '"Plus Jakarta Sans Variable", sans-serif';
  const paths = Object.fromEntries(Object.entries(ICONS).map(([name, path]) => [name, new Path2D(path)]));
  const bg = ctx.createRadialGradient(WIDTH - 180, -140, 20, WIDTH - 180, -140, 1080);
  bg.addColorStop(0, "#142971");
  bg.addColorStop(0.62, "#080f3b");
  bg.addColorStop(1, "#060b2b");

  function text(value: string, x: number, y: number, size: number, color: string, {
    weight = 600, width = CONTENT, position = align as CanvasTextAlign, lines = 1, language = ctx.direction,
  } = {}) {
    ctx.font = `${weight} ${size}px ${font}`;
    ctx.fillStyle = color;
    ctx.textAlign = position;
    const previousDirection = ctx.direction;
    ctx.direction = language;
    const words = value.split(/\s+/);
    const rows = [""];
    if (lines === 1) rows[0] = value;
    else for (const word of words) {
      const last = rows.length - 1;
      const next = rows[last] ? `${rows[last]} ${word}` : word;
      if (rows[last] && ctx.measureText(next).width > width && rows.length < lines) rows.push(word);
      else rows[last] = next;
    }
    rows.forEach((row, index) => {
      if (ctx.measureText(row).width > width) {
        const letters = Array.from(row);
        while (letters.length && ctx.measureText(letters.join("") + "…").width > width) letters.pop();
        row = letters.join("").trimEnd() + "…";
      }
      ctx.fillText(row, x, y + index * size * 1.2);
    });
    ctx.direction = previousDirection;
    return rows.length * size * 1.2;
  }

  function box(x: number, y: number, w: number, h: number, radius: number, fill: string, stroke?: string) {
    ctx.beginPath();
    ctx.roundRect(x, y, w, h, radius);
    ctx.fillStyle = fill;
    ctx.fill();
    if (stroke) {
      ctx.strokeStyle = stroke;
      ctx.lineWidth = 2;
      ctx.stroke();
    }
  }

  function icon(name: RecapIcon, x: number, y: number, color: string, size = 28) {
    ctx.save();
    ctx.translate(x, y);
    ctx.scale(size / 24, size / 24);
    ctx.lineWidth = 1.8;
    ctx.lineJoin = ctx.lineCap = "round";
    ctx.strokeStyle = color;
    ctx.stroke(paths[name]);
    ctx.restore();
  }

  function enter(time: number, delay: number, draw: () => void, zoom = false) {
    const amount = ease((time - delay) / 0.6);
    if (amount <= 0) return;
    ctx.save();
    ctx.globalAlpha *= amount;
    ctx.translate(0, (1 - amount) * 27);
    if (zoom) {
      ctx.translate(WIDTH / 2, 420);
      ctx.scale(0.94 + 0.06 * amount, 0.94 + 0.06 * amount);
      ctx.translate(-WIDTH / 2, -420);
    }
    draw();
    ctx.restore();
  }

  function brand(x: number, y: number, size: number) {
    box(x - size / 2, y - size / 2, size, size, size / 4, "#192b66", LINE);
    icon("activity", x - size / 4, y - size / 4, ORANGE, size / 2);
  }

  function intro(scene: Extract<RecapScene, { kind: "intro" }>, time: number) {
    enter(time, 0.1, () => {
      brand(WIDTH / 2, 402, 92);
      text("Bibo", WIDTH / 2, 493, 35, INK, { position: "center", weight: 700 });
    }, true);
    enter(time, 0.4, () => {
      const height = text(scene.title, WIDTH / 2, 620, 62, INK, { position: "center", lines: 3, weight: 750 });
      text(scene.subtitle, WIDTH / 2, 638 + height, 31, MUTED, { position: "center" });
    });
  }

  function metrics(scene: Extract<RecapScene, { kind: "metrics" }>, time: number) {
    enter(time, 0, () => {
      text(options.dayNumbers, start, 118, 24, MUTED);
      text(scene.title, start, 177, 47, INK, { weight: 750, lines: 2 });
    });
    scene.items.forEach((item, index) => {
      const delay = 0.25 + index * 0.21;
      enter(time, delay, () => {
        const column = rtl ? 1 - index % 2 : index % 2;
        const width = (CONTENT - 20) / 2;
        const x = GUTTER + column * (width + 20);
        const y = 290 + Math.floor(index / 2) * 255;
        const accent = [GREEN, AMBER, BLUE, GREEN][index];
        box(x, y, width, 226, 25, CARD, LINE);
        box(x + width / 2 - 24, y + 26, 48, 48, 13, "#1c2b65");
        icon(item.icon, x + width / 2 - 13, y + 37, accent, 26);
        const value = item.value === null ? "—" : item.format(item.value * ease((time - delay - 0.15) / 1.3));
        text(value, x + width / 2, y + 145, 64, accent, { weight: 750, position: "center", width: width - 24 });
        text(item.label, x + width / 2, y + 190, 25, MUTED, { position: "center", width: width - 30, lines: 2 });
      });
    });
  }

  function evidence(scene: Extract<RecapScene, { kind: "evidence" }>, frame: CapturedFrame | null, time: number) {
    const color = scene.icon === "clock" ? AMBER : scene.icon === "tasks" ? GREEN : BLUE;
    const iconX = rtl ? start - 42 : start;
    enter(time, 0.04, () => {
      box(iconX, 91, 42, 42, 11, CARD);
      icon(scene.icon, iconX + 9, 100, color, 24);
      text(scene.heading, start + dir * 54, 121, 25, MUTED, { width: CONTENT - 55 });
      text(scene.title, start, 201, 45, INK, { weight: 750, lines: 2 });
    });
    enter(time, 0.46, () => {
      const y = 300;
      const height = 400;
      box(GUTTER, y, CONTENT, height, 24, frame ? "#050819" : CARD, frame ? color : LINE);
      if (!frame) {
        icon("monitor", WIDTH / 2 - 24, y + 130, MUTED, 48);
        text(options.noFrame, WIDTH / 2, y + 223, 28, MUTED, { position: "center", lines: 2, width: CONTENT - 48 });
        return;
      }
      const img = frame.content;
      const w = img instanceof HTMLImageElement ? img.naturalWidth : img.width;
      const h = img instanceof HTMLImageElement ? img.naturalHeight : img.height;
      const scale = Math.min((CONTENT - 8) / w, (height - 52) / h);
      ctx.save();
      ctx.beginPath();
      ctx.roundRect(GUTTER + 2, y + 2, CONTENT - 4, height - 4, 22);
      ctx.clip();
      ctx.drawImage(img, (WIDTH - w * scale) / 2, y + 4 + (height - 52 - h * scale) / 2, w * scale, h * scale);
      ctx.restore();
      text(frame.caption, start + dir * 18, y + height - 18, 23, MUTED, { width: CONTENT - 36 });
    }, true);
    let cursor = 0;
    let row = 0;
    for (const [index, tag] of scene.tags.entries()) {
      ctx.font = `700 25px ${font}`;
      const width = Math.min(CONTENT, Math.max(88, ctx.measureText(tag).width + 36));
      if (cursor + width > CONTENT) { row++; cursor = 0; }
      const x = rtl ? start - cursor - width : start + cursor;
      const y = 734 + row * 60;
      enter(time, 1.02 + index * 0.28, () => {
        box(x, y, width, 47, 23, "#17275e");
        text(tag, x + width / 2, y + 32, 25, color, { position: "center", width: width - 25, weight: 700 });
      });
      cursor += width + 12;
    }
    if (scene.detail) {
      const detail = scene.detail;
      const y = 816 + row * 60;
      enter(time, 1.7, () => {
        box(GUTTER, y, CONTENT, 166, 22, CARD, LINE);
        box(rtl ? WIDTH - GUTTER - 7 : GUTTER, y + 12, 7, 142, 4, color);
        text(detail, start + dir * 26, y + 57, 29, INK, { lines: 3, width: CONTENT - 56 });
      });
    }
  }

  function closing(scene: Extract<RecapScene, { kind: "closing" }>, time: number) {
    enter(time, 0, () => text(scene.title, start, 158, 52, INK, { weight: 750 }));
    scene.groups.forEach((group, index) => enter(time, 0.25 + index * 0.34, () => {
      const y = 232 + index * 266;
      box(GUTTER, y, CONTENT, 238, 23, CARD, LINE);
      const iconX = rtl ? start - 59 : start + 25;
      icon(group.icon, iconX, y + 30, BLUE, 32);
      text(group.title, start + dir * 74, y + 57, 31, INK, { weight: 750, width: CONTENT - 100 });
      const lines = group.lines.length ? group.lines : [options.noEntries];
      lines.forEach((line, row) => text(line, start + dir * 26, y + 111 + row * 47, 27, MUTED, { width: CONTENT - 55 }));
    }));
  }

  return (scene: RecapScene, frame: CapturedFrame | null, time: number, progress: number) => {
    ctx.direction = rtl ? "rtl" : "ltr";
    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, WIDTH, HEIGHT);
    ctx.save();
    // Dip to the shared background at a chapter break, then stagger its content in.
    ctx.globalAlpha = ease((RECAP_SECONDS[scene.kind] - time) / 0.32);
    if (scene.kind === "intro") intro(scene, time);
    if (scene.kind === "metrics") metrics(scene, time);
    if (scene.kind === "evidence") evidence(scene, frame, time);
    if (scene.kind === "closing") closing(scene, time);
    ctx.restore();
    const bar = WIDTH * clamp(progress);
    ctx.fillStyle = ORANGE;
    ctx.fillRect(rtl ? WIDTH - bar : 0, 0, bar, 7);
    brand(rtl ? GUTTER + 12 : WIDTH - GUTTER - 12, 1233, 26);
    text(`Bibo · ${options.date}`, start, 1241, 18, MUTED, { width: CONTENT - 48 });
  };
}

export async function renderRecapVideo(
  scenes: RecapScene[],
  options: { date: string; noFrame: string; noEntries: string; dayNumbers: string; rtl: boolean },
  signal: AbortSignal,
): Promise<{ blob: Blob; extension: string }> {
  const canvas = document.createElement("canvas");
  canvas.width = WIDTH;
  canvas.height = HEIGHT;
  const ctx = canvas.getContext("2d");
  if (!ctx || typeof canvas.captureStream !== "function" || typeof MediaRecorder === "undefined" || !scenes.length) {
    throw new Error("video encoding unavailable");
  }
  const mimeType = ["video/mp4;codecs=avc1.42001f", "video/mp4", "video/webm;codecs=vp8", "video/webm"]
    .find((type) => MediaRecorder.isTypeSupported(type));
  if (!mimeType) throw new Error("video encoding unavailable");

  const frames = await Promise.all(scenes.map((scene) => scene.kind === "evidence" ? loadCapture(scene.sources, signal) : null));
  await document.fonts.ready;
  signal.throwIfAborted();
  const paint = portraitPainter(ctx, options.rtl, options);
  const timeline = scenes.reduce<{ scene: RecapScene; start: number; end: number }[]>((chapters, scene) => {
    const start = chapters[chapters.length - 1]?.end ?? 0;
    chapters.push({ scene, start, end: start + RECAP_SECONDS[scene.kind] });
    return chapters;
  }, []);
  const total = timeline[timeline.length - 1].end;
  const stream = canvas.captureStream(FPS);
  let recorder: MediaRecorder;
  try {
    recorder = new MediaRecorder(stream, { mimeType, videoBitsPerSecond: 3_000_000 });
  } catch (error) {
    stream.getTracks().forEach((track) => track.stop());
    throw error;
  }

  return new Promise((resolve, reject) => {
    const chunks: Blob[] = [];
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
      else resolve({ blob, extension: mimeType.startsWith("video/mp4") ? "mp4" : "webm" });
    };
    signal.addEventListener("abort", cancel, { once: true });
    try {
      paint(scenes[0], frames[0], 0, 0);
      recorder.start();
      const start = performance.now();
      tick = window.setInterval(() => {
        const elapsed = (performance.now() - start) / 1000;
        if (elapsed >= total) {
          clearInterval(tick);
          recorder.stop();
          return;
        }
        const index = timeline.findIndex((chapter) => elapsed < chapter.end);
        const chapter = timeline[index];
        paint(chapter.scene, frames[index], elapsed - chapter.start, elapsed / total);
      }, 1000 / FPS);
    } catch (error) { clean(); reject(error); }
  });
}
