//! Near-real-time presence heartbeat (F16 foundation).
//!
//! This is deliberately independent of the five-minute telemetry uploader. It
//! sends only the current state/app/window every 15 seconds so the owner can see
//! what is open now. When monitoring is paused or disallowed, the heartbeat
//! continues as `online` without foreground metadata.

use std::sync::atomic::{AtomicI64, AtomicU8, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use super::client::{BackendClient, PresenceSignal, ResourceSnapshot};
use super::worker::SyncContext;
use sysinfo::{Disks, Networks, System};

const STARTUP_DELAY: Duration = Duration::from_secs(3);
const HEARTBEAT_INTERVAL: Duration = Duration::from_secs(15);
/// Local work in one heartbeat (foreground window, CPU/memory/disk/network)
/// must finish within this, or the heartbeat goes out without it (ticket 164).
const LOCAL_SAMPLE_TIMEOUT: Duration = Duration::from_secs(10);
/// If the heartbeat loop makes no progress for this long while signed in, the
/// agent exits so its supervisor starts a fresh one: a stuck call must never
/// leave a working device shown as offline.
const WATCHDOG_STALL_S: i64 = 240;
const WATCHDOG_TICK: Duration = Duration::from_secs(30);

/// Unix time the heartbeat loop last made progress, and the step it is in.
static LOOP_BEAT: AtomicI64 = AtomicI64::new(0);
static LOOP_STAGE: AtomicU8 = AtomicU8::new(0);
/// A local sample still running from an earlier heartbeat (stuck OS call).
static SAMPLE_IN_FLIGHT: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
const STAGE_SIGNAL: u8 = 1;
const STAGE_RESOURCES: u8 = 2;
const STAGE_SEND: u8 = 3;
const STAGE_WAIT: u8 = 4;

fn beat(stage: u8) {
    LOOP_BEAT.store(crate::now_unix(), Ordering::Relaxed);
    LOOP_STAGE.store(stage, Ordering::Relaxed);
}

fn stage_name(stage: u8) -> &'static str {
    match stage {
        STAGE_SIGNAL => "foreground window",
        STAGE_RESOURCES => "device resources",
        STAGE_SEND => "sending",
        STAGE_WAIT => "waiting",
        _ => "starting",
    }
}

/// Should the watchdog restart the agent? `tick_gap` is how long the watchdog
/// itself was away: after sleep/resume every clock jumps together, so a long
/// gap there means the machine slept, not that the loop is stuck.
fn watchdog_should_restart(now: i64, last_beat: i64, tick_gap: i64, signed_in: bool) -> bool {
    signed_in && last_beat > 0 && tick_gap < 90 && now.saturating_sub(last_beat) > WATCHDOG_STALL_S
}

fn start_watchdog(ctx: SyncContext) {
    thread::spawn(move || {
        let mut last_tick = crate::now_unix();
        loop {
            thread::sleep(WATCHDOG_TICK);
            let now = crate::now_unix();
            let gap = now.saturating_sub(last_tick);
            last_tick = now;
            if gap >= 90 {
                // Woke from sleep: give the loop a fresh start before judging it.
                LOOP_BEAT.store(now, Ordering::Relaxed);
                continue;
            }
            let last = LOOP_BEAT.load(Ordering::Relaxed);
            if watchdog_should_restart(now, last, gap, ctx.auth.is_logged_in()) {
                let stage = stage_name(LOOP_STAGE.load(Ordering::Relaxed));
                crate::log_err!(
                    "presence",
                    "heartbeat stalled for {}s at '{stage}'; restarting the agent",
                    now - last
                );
                std::process::exit(75);
            }
        }
    });
}

pub fn start(ctx: SyncContext) {
    beat(0);
    start_watchdog(ctx.clone());
    thread::spawn(move || {
        let rt = match tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
        {
            Ok(rt) => rt,
            Err(error) => {
                crate::log_warn!("presence", "runtime build failed: {error}");
                return;
            }
        };
        rt.block_on(run(ctx));
    });
}

async fn run(ctx: SyncContext) {
    // Built off the loop: listing disks can block on a dead network volume.
    let resources: Arc<Mutex<Option<ResourceSampler>>> = Arc::new(Mutex::new(None));
    tokio::time::sleep(STARTUP_DELAY).await;
    let mut previous: Option<(String, Option<String>, Option<String>)> = None;
    let mut since = crate::now_unix();

    loop {
        beat(STAGE_SIGNAL);
        if let Some(session) = ctx.auth.session() {
            let device_id = ctx.settings.current.lock().unwrap().device_id.clone();
            let base_url = crate::settings::backend_base_url();
            if !device_id.is_empty() && !base_url.is_empty() {
                let collection_allowed = ctx.control.category_allowed("applications");
                // Foreground window and device resources are synchronous OS calls.
                // Run them off the loop with a deadline so one stuck call cannot
                // stop the heartbeat (ticket 164).
                let sample_ctx = ctx.clone();
                let sampler = resources.clone();
                // Never pile up blocking threads behind one that is stuck.
                let local = if SAMPLE_IN_FLIGHT.swap(true, Ordering::AcqRel) {
                    Err(())
                } else {
                    tokio::time::timeout(
                    LOCAL_SAMPLE_TIMEOUT,
                    tokio::task::spawn_blocking(move || {
                        struct Done;
                        impl Drop for Done {
                            fn drop(&mut self) {
                                SAMPLE_IN_FLIGHT.store(false, Ordering::Release);
                            }
                        }
                        let _done = Done;
                        LOOP_STAGE.store(STAGE_SIGNAL, Ordering::Relaxed);
                        let signal = current_signal(&sample_ctx);
                        LOOP_STAGE.store(STAGE_RESOURCES, Ordering::Relaxed);
                        // A previous sample still stuck holds the lock: skip.
                        let snapshot = sampler.try_lock().ok().map(|mut guard| {
                            let sampler = guard.get_or_insert_with(ResourceSampler::new);
                            if collection_allowed {
                                Some(sampler.sample())
                            } else {
                                sampler.reset_baseline();
                                None
                            }
                        });
                        (signal, snapshot.flatten())
                    }),
                    )
                    .await
                    .map_err(|_| ())
                };
                let ((state, app, window_title), resource_snapshot) = match local {
                    Ok(Ok(sampled)) => sampled,
                    _ => {
                        crate::log_warn!("presence", "local sample timed out; sending a bare heartbeat");
                        (("online".to_string(), None, None), None)
                    }
                };
                let identity = (state.clone(), app.clone(), window_title.clone());
                if previous.as_ref() != Some(&identity) {
                    since = crate::now_unix();
                    previous = Some(identity);
                }

                let client = BackendClient::new(base_url, ctx.auth.clone());
                beat(STAGE_SEND);
                let signal = PresenceSignal {
                    state,
                    app,
                    window_title,
                    since,
                    resources: resource_snapshot,
                    capture_health: Some(capture_health(&ctx.app)),
                };
                match client
                    .presence_heartbeat(&device_id, session.business_id.as_deref(), &signal)
                    .await
                {
                    Ok(result) => {
                        ctx.control
                            .monitoring_enabled
                            .store(result.monitoring_enabled, Ordering::Relaxed);
                        if result.capture_requested {
                            capture_requested_frame(
                                &ctx,
                                &client,
                                &device_id,
                                session.business_id.as_deref(),
                            )
                            .await;
                        }
                    }
                    Err(error) => crate::log_warn!("presence", "heartbeat failed: {error}"),
                }
            }
        }
        // Wait out the interval, or cut it short when the push channel says an
        // owner just asked for a frame. The heartbeat is still what carries and
        // atomically consumes the request, so an agent with no push channel
        // behaves exactly as before -- it just waits the full interval.
        beat(STAGE_WAIT);
        tokio::select! {
            _ = tokio::time::sleep(HEARTBEAT_INTERVAL) => {}
            _ = ctx.push.capture_now.notified() => {}
        }
    }
}

async fn capture_requested_frame(
    ctx: &SyncContext,
    client: &BackendClient,
    device_id: &str,
    business_id: Option<&str>,
) {
    use crate::platform::{permission_status, Permission, PermissionState};
    use crate::storage::SyncTable;

    // The one-shot "live" frame is not live: it runs capture_once(), which stores
    // a screenshot on disk, in the local database and then on the server. That
    // pipeline is retired (docs/adr/0002), so the request is dropped here as well
    // as inside capture_once -- this way the log names the real reason instead of
    // reporting an empty capture.
    if !crate::trackers::still_capture_permitted(&ctx.control) {
        crate::log_info!(
            "presence",
            "one-shot capture ignored: still capture is retired (adr/0002)"
        );
        return;
    }
    if !ctx.control.category_allowed("screen")
        || !ctx.control.capture_screenshots.load(Ordering::Relaxed)
        || permission_status(Permission::ScreenRecording) != PermissionState::Granted
    {
        crate::log_info!(
            "presence",
            "live frame skipped by capture policy or permission"
        );
        return;
    }

    let Some(data_dir) = ctx.settings.path.parent() else {
        return;
    };
    let shots_dir = data_dir.join("screenshots");
    let capture_started_at = crate::now_unix();
    if crate::trackers::capture_once(&ctx.db, &shots_dir, &ctx.control) == 0 {
        return;
    }

    // Upload only the frame(s) created for this request. Older unsynced images
    // remain in the normal worker queue and cannot block the live preview.
    let shots = match ctx.db.pending_screenshots_since(capture_started_at, 16) {
        Ok(shots) => shots,
        Err(error) => {
            crate::log_warn!("presence", "live frame query failed: {error}");
            return;
        }
    };
    for shot in shots {
        match client.sync_screenshot(device_id, business_id, &shot).await {
            Ok(accepted) => {
                let _ = ctx.db.mark_synced(SyncTable::Screenshot, &accepted);
            }
            Err(error) => {
                crate::log_warn!("presence", "live frame upload failed: {error}");
                break;
            }
        }
    }
}

struct ResourceSampler {
    system: System,
    networks: Networks,
    disks: Disks,
    last_sample: Instant,
}

impl ResourceSampler {
    fn new() -> Self {
        let mut system = System::new();
        system.refresh_cpu_usage();
        system.refresh_memory();
        Self {
            system,
            networks: Networks::new_with_refreshed_list(),
            disks: Disks::new_with_refreshed_list(),
            last_sample: Instant::now(),
        }
    }

    fn sample(&mut self) -> ResourceSnapshot {
        self.system.refresh_cpu_usage();
        self.system.refresh_memory();
        self.networks.refresh(true);
        refresh_local_disks(&mut self.disks);

        let elapsed = self.last_sample.elapsed().as_secs_f64().max(1.0);
        self.last_sample = Instant::now();
        let (network_rx, network_tx) =
            self.networks.iter().fold((0_u64, 0_u64), |sum, (_, data)| {
                (
                    sum.0.saturating_add(data.received()),
                    sum.1.saturating_add(data.transmitted()),
                )
            });
        let (disk_total, disk_available) = self.disks.iter().filter(|d| !is_network_fs(d.file_system())).fold((0_u64, 0_u64), |sum, disk| {
            (
                sum.0.saturating_add(disk.total_space()),
                sum.1.saturating_add(disk.available_space()),
            )
        });

        ResourceSnapshot {
            cpu_pct: self.system.global_cpu_usage().clamp(0.0, 100.0),
            memory_used_bytes: self.system.used_memory(),
            memory_total_bytes: self.system.total_memory(),
            disk_used_bytes: disk_total.saturating_sub(disk_available),
            disk_total_bytes: disk_total,
            network_rx_bps: rate_per_second(network_rx, elapsed),
            network_tx_bps: rate_per_second(network_tx, elapsed),
        }
    }

    fn reset_baseline(&mut self) {
        self.system.refresh_cpu_usage();
        self.system.refresh_memory();
        self.networks.refresh(true);
        refresh_local_disks(&mut self.disks);
        self.last_sample = Instant::now();
    }
}

/// Network and FUSE volumes: a dead server makes `statfs` on them block, so
/// they are neither refreshed nor counted.
fn is_network_fs(fs: &std::ffi::OsStr) -> bool {
    let fs = fs.to_string_lossy().to_ascii_lowercase();
    ["smbfs", "nfs", "afpfs", "webdav", "cifs", "smb", "9p", "fuse", "sshfs", "autofs", "ftp"]
        .iter()
        .any(|kind| fs.contains(kind))
}

fn refresh_local_disks(disks: &mut Disks) {
    for disk in disks.list_mut() {
        if !is_network_fs(disk.file_system()) {
            disk.refresh();
        }
    }
}

fn rate_per_second(bytes: u64, elapsed_s: f64) -> u64 {
    if !elapsed_s.is_finite() || elapsed_s <= 0.0 {
        return 0;
    }
    ((bytes as f64 / elapsed_s).max(0.0).min(u64::MAX as f64)) as u64
}

fn current_signal(ctx: &SyncContext) -> (String, Option<String>, Option<String>) {
    // Presence is still useful while collection is paused, but foreground
    // metadata must obey the same local + remote + schedule controls as activity.
    if !ctx.control.category_allowed("applications") {
        return ("online".into(), None, None);
    }

    let idle = crate::platform::idle_seconds();
    let threshold = ctx
        .control
        .idle_threshold_s
        .load(std::sync::atomic::Ordering::Relaxed) as f64;
    let state = if idle >= threshold { "idle" } else { "active" };
    match crate::platform::active_window() {
        Some(window) => (state.into(), Some(window.app_name), window.title),
        None => ("online".into(), None, None),
    }
}

#[cfg(test)]
mod tests {

    #[test]
    fn watchdog_restarts_only_a_stalled_signed_in_loop() {
        let now = 10_000;
        assert!(watchdog_should_restart(now, now - 300, 30, true));
        assert!(!watchdog_should_restart(now, now - 100, 30, true), "still within budget");
        assert!(!watchdog_should_restart(now, now - 300, 30, false), "signed out: nothing to heartbeat");
        assert!(!watchdog_should_restart(now, now - 3600, 3600, true), "machine slept");
        assert!(!watchdog_should_restart(now, 0, 30, true), "loop not started yet");
    }

    #[test]
    fn network_volumes_are_skipped() {
        use std::ffi::OsStr;
        for fs in ["smbfs", "nfs", "afpfs", "webdav", "macfuse", "osxfuse", "CIFS"] {
            assert!(is_network_fs(OsStr::new(fs)), "{fs}");
        }
        for fs in ["apfs", "hfs", "NTFS", "exfat", "msdos", "ReFS"] {
            assert!(!is_network_fs(OsStr::new(fs)), "{fs}");
        }
    }

    use super::*;

    #[test]
    fn heartbeat_interval_stays_inside_offline_timeout() {
        assert!(HEARTBEAT_INTERVAL < Duration::from_secs(90));
    }

    #[test]
    fn network_rate_handles_elapsed_time_and_invalid_input() {
        assert_eq!(rate_per_second(3_000, 2.0), 1_500);
        assert_eq!(rate_per_second(3_000, 0.0), 0);
        assert_eq!(rate_per_second(3_000, f64::NAN), 0);
    }
}

/// Diagnostics merged from the URL reader and the media supervisor.
fn capture_health(app: &tauri::AppHandle) -> serde_json::Value {
    let mut health = crate::trackers::BROWSER_HEALTH.snapshot();
    if let (Some(map), Some((code, at))) = (health.as_object_mut(), crate::media::last_failure()) {
        map.insert("video_failure".into(), code.into());
        map.insert("video_failure_at".into(), at.into());
    }
    let (checked_at, state) = crate::self_update::status();
    health["update_check_at"] = checked_at.into();
    health["update_state"] = state.into();
    health["widget"] = crate::widget::state(app).into();
    health["app_version"] = env!("CARGO_PKG_VERSION").into();
    health
}

