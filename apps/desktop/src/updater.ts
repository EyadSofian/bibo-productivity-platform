// Auto-update via Tauri's updater plugin. Checks our signed manifest
// (our production server's /download/latest.json); on a newer version it downloads
// and installs the signed artifact, then restarts the app. Signature is verified
// against the public key baked into tauri.conf.json — an unsigned/tampered
// artifact is rejected.
import { check, type Update } from "@tauri-apps/plugin-updater";
import { relaunch } from "@tauri-apps/plugin-process";
import { log } from "./log";

export type UpdateProgress =
  | { state: "checking" }
  | { state: "uptodate" }
  | { state: "available"; version: string }
  | { state: "downloading"; pct: number }
  | { state: "ready"; version: string }
  | { state: "error"; message: string };

// Automatic updates run natively (src-tauri/src/self_update.rs) so they keep
// working while the window is hidden or the screen is locked. This module only
// serves the Settings "Check for updates" button.
let inFlight = false;

/**
 * Download + stage an update, reporting progress.
 *
 * Keep download and install separate so progress and errors are observable.
 */
async function downloadUpdate(update: Update, onProgress?: (p: UpdateProgress) => void): Promise<void> {
  let total = 0;
  let got = 0;
  onProgress?.({ state: "downloading", pct: 0 });
  await update.download((ev) => {
    switch (ev.event) {
      case "Started":
        total = ev.data.contentLength ?? 0;
        break;
      case "Progress":
        got += ev.data.chunkLength;
        onProgress?.({ state: "downloading", pct: total ? Math.round((got / total) * 100) : 0 });
        break;
      case "Finished":
        onProgress?.({ state: "ready", version: update.version });
        break;
    }
  });
  log.info("update downloaded; installing", { version: update.version });
}

async function installUpdate(update: Update): Promise<void> {
  log.info("installing signed update", { version: update.version });
  // On Windows the configured quiet NSIS installer replaces the app and its
  // sidecar; on macOS install unpacks the app before the explicit relaunch.
  await update.install();
  await relaunch();
}

/**
 * Manual "Check for updates" (Settings). Reports each phase via onProgress; on a newer
 * version it downloads, installs, and restarts. Returns true if installed.
 */
export async function checkForUpdates(onProgress?: (p: UpdateProgress) => void): Promise<boolean> {
  if (inFlight) return false;
  inFlight = true;
  try {
    onProgress?.({ state: "checking" });
    const update = await check();
    if (!update) {
      onProgress?.({ state: "uptodate" });
      return false;
    }
    onProgress?.({ state: "available", version: update.version });
    await downloadUpdate(update, onProgress);
    await installUpdate(update);
    return true;
  } catch (e) {
    log.warn("update check failed", { err: String(e) });
    onProgress?.({ state: "error", message: String(e) });
    return false;
  } finally {
    inFlight = false;
  }
}
