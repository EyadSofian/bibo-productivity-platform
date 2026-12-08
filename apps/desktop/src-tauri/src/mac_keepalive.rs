//! macOS counterpart of the Windows supervisor service (ticket 155).
//!
//! A per-user LaunchAgent runs `ctracking --mac-supervisor`. launchd keeps that
//! small process alive, and it relaunches the visible menu-bar agent whenever the
//! agent is not running (crash, force quit, sign-out of the old login item).
//! This is the standard macOS login-item mechanism: it is listed under System
//! Settings › General › Login Items, and the tray app itself stays visible.
//!
//! The agent also holds an `NSProcessInfo` activity so App Nap does not throttle
//! it while hidden or while the screen is locked. Idle system sleep stays allowed.

use std::{
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    time::{Duration, SystemTime, UNIX_EPOCH},
};

pub const LABEL: &str = "BiBoTracking";
pub const SUPERVISOR_ARG: &str = "--mac-supervisor";
const CHECK_INTERVAL: Duration = Duration::from_secs(5);
const RESTART_WINDOW_SECS: u64 = 10 * 60;
const MAX_RESTARTS_PER_WINDOW: usize = 5;

/// Where the running app lives, when that place will not survive a reboot.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum UnstableLocation {
    /// Run straight from the mounted DMG (`/Volumes/...`).
    DiskImage,
    /// Gatekeeper App Translocation: a random read-only copy of a quarantined app.
    Translocated,
}

pub fn unstable_location(exe: &Path) -> Option<UnstableLocation> {
    let text = exe.to_string_lossy();
    if text.contains("/AppTranslocation/") {
        Some(UnstableLocation::Translocated)
    } else if text.starts_with("/Volumes/") {
        Some(UnstableLocation::DiskImage)
    } else {
        None
    }
}

fn current_exe() -> Result<PathBuf, String> {
    let exe = std::env::current_exe().map_err(|e| format!("current exe: {e}"))?;
    Ok(exe.canonicalize().unwrap_or(exe))
}

fn plist_path() -> Result<PathBuf, String> {
    let home = std::env::var_os("HOME").ok_or("HOME is not set")?;
    Ok(PathBuf::from(home)
        .join("Library/LaunchAgents")
        .join(format!("{LABEL}.plist")))
}

fn xml_escape(value: &str) -> String {
    value
        .replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
        .replace('\'', "&apos;")
}

/// LaunchAgent for the supervisor. `KeepAlive.PathState` keeps it running only
/// while the app is installed, so deleting the app does not leave a respawn loop.
/// The version is part of the file so an update re-registers the new supervisor.
pub fn plist_xml(exe: &Path, version: &str) -> String {
    let exe = xml_escape(&exe.to_string_lossy());
    let version = xml_escape(version);
    format!(
        r#"<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>{LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>{exe}</string>
    <string>{SUPERVISOR_ARG}</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>BIBO_SUPERVISOR_VERSION</key>
    <string>{version}</string>
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <dict>
    <key>PathState</key>
    <dict>
      <key>{exe}</key>
      <true/>
    </dict>
  </dict>
  <key>ThrottleInterval</key>
  <integer>10</integer>
  <key>LimitLoadToSessionType</key>
  <string>Aqua</string>
</dict>
</plist>
"#
    )
}

fn gui_domain() -> String {
    // SAFETY: getuid has no preconditions and cannot fail.
    format!("gui/{}", unsafe { libc::getuid() })
}

fn job_loaded() -> bool {
    Command::new("/bin/launchctl")
        .args(["print", &format!("{}/{LABEL}", gui_domain())])
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .is_ok_and(|s| s.success())
}

/// Write the LaunchAgent and (re)load it so the supervisor runs now, not only
/// after the next login. Returns whether anything changed.
///
/// Reloading stops the previous job. When this agent was itself started by the
/// old 1.6.10 login item, that stop ends this process too, so the reload runs in
/// a detached shell and the new supervisor starts the agent again.
pub fn ensure_registered(version: &str) -> Result<bool, String> {
    let exe = current_exe()?;
    if let Some(place) = unstable_location(&exe) {
        return Err(format!("app runs from an unstable location: {place:?}"));
    }
    let path = plist_path()?;
    let wanted = plist_xml(&exe, version);
    let current = std::fs::read_to_string(&path).unwrap_or_default();
    let changed = current != wanted;
    if changed {
        if let Some(dir) = path.parent() {
            std::fs::create_dir_all(dir).map_err(|e| format!("create LaunchAgents: {e}"))?;
        }
        let tmp = path.with_extension("plist.tmp");
        std::fs::write(&tmp, &wanted).map_err(|e| format!("write plist: {e}"))?;
        std::fs::rename(&tmp, &path).map_err(|e| format!("install plist: {e}"))?;
    }
    if !changed && job_loaded() {
        return Ok(false);
    }

    use std::os::unix::process::CommandExt;
    let domain = gui_domain();
    Command::new("/bin/sh")
        .args([
            "-c",
            r#"/bin/launchctl bootout "$1/$2" >/dev/null 2>&1; sleep 1; /bin/launchctl bootstrap "$1" "$3""#,
            "sh",
            &domain,
            LABEL,
            &path.to_string_lossy(),
        ])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .process_group(0)
        .spawn()
        .map_err(|e| format!("reload LaunchAgent: {e}"))?;
    Ok(true)
}

/// Keep App Nap off for the life of the process. The returned token must be kept.
pub fn begin_activity(
) -> objc2::rc::Retained<objc2::runtime::ProtocolObject<dyn objc2::runtime::NSObjectProtocol>> {
    use objc2_foundation::{NSActivityOptions, NSProcessInfo, NSString};
    let reason = NSString::from_str("Bebo Productivity records work time while running");
    NSProcessInfo::processInfo().beginActivityWithOptions_reason(
        NSActivityOptions::UserInitiatedAllowingIdleSystemSleep,
        &reason,
    )
}

// ---- supervisor process ---------------------------------------------------

fn unix_seconds() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

fn log_dir() -> Option<PathBuf> {
    let home = std::env::var_os("HOME")?;
    let dir = PathBuf::from(home).join("Library/Logs/BiBoTracking");
    std::fs::create_dir_all(&dir).ok()?;
    Some(dir)
}

fn log(message: &str) {
    use std::io::Write;
    let Some(dir) = log_dir() else { return };
    let path = dir.join("supervisor.log");
    if std::fs::metadata(&path).is_ok_and(|m| m.len() > 512 * 1024) {
        let _ = std::fs::rename(&path, path.with_extension("log.1"));
    }
    if let Ok(mut file) = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(&path)
    {
        let _ = writeln!(file, "{} {message}", unix_seconds());
    }
}

#[derive(Default)]
struct RestartBudget(std::collections::VecDeque<u64>);

impl RestartBudget {
    fn allow(&mut self, now: u64) -> bool {
        while self
            .0
            .front()
            .is_some_and(|t| now.saturating_sub(*t) >= RESTART_WINDOW_SECS)
        {
            self.0.pop_front();
        }
        self.0.len() < MAX_RESTARTS_PER_WINDOW
    }
    fn record(&mut self, now: u64) {
        self.0.push_back(now);
    }
}

fn agent_running(system: &mut sysinfo::System, exe: &Path, me: u32) -> bool {
    use sysinfo::{ProcessRefreshKind, ProcessesToUpdate, UpdateKind};
    system.refresh_processes_specifics(
        ProcessesToUpdate::All,
        true,
        ProcessRefreshKind::nothing()
            .with_exe(UpdateKind::OnlyIfNotSet)
            .with_cmd(UpdateKind::OnlyIfNotSet),
    );
    system.processes().iter().any(|(pid, p)| {
        pid.as_u32() != me && p.exe() == Some(exe) && !p.cmd().iter().any(|a| a == SUPERVISOR_ARG)
    })
}

/// Entry point for `ctracking --mac-supervisor`. Never returns.
pub fn run_supervisor() -> ! {
    let exe = match current_exe() {
        Ok(exe) => exe,
        Err(e) => {
            log(&format!("cannot resolve executable: {e}"));
            std::process::exit(1);
        }
    };
    log(&format!("supervisor started for {}", exe.display()));
    let me = std::process::id();
    let mut system = sysinfo::System::new();
    let mut budget = RestartBudget::default();
    let mut children: Vec<Child> = Vec::new();
    loop {
        // Reap agents we started that have since exited.
        children.retain_mut(|c| matches!(c.try_wait(), Ok(None)));

        if !agent_running(&mut system, &exe, me) {
            let now = unix_seconds();
            if budget.allow(now) {
                budget.record(now);
                use std::os::unix::process::CommandExt;
                // Own process group: a supervisor restart must not take the agent down.
                match Command::new(&exe)
                    .arg("--background")
                    .stdin(Stdio::null())
                    .stdout(Stdio::null())
                    .stderr(Stdio::null())
                    .process_group(0)
                    .spawn()
                {
                    Ok(child) => {
                        log(&format!("started agent pid {}", child.id()));
                        children.push(child);
                    }
                    Err(e) => log(&format!("could not start agent: {e}")),
                }
            }
        }
        std::thread::sleep(CHECK_INTERVAL);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn detects_unstable_locations() {
        assert_eq!(
            unstable_location(Path::new(
                "/Volumes/BiBoTracking/BiBoTracking.app/Contents/MacOS/ctracking"
            )),
            Some(UnstableLocation::DiskImage)
        );
        assert_eq!(
            unstable_location(Path::new(
                "/private/var/folders/x/AppTranslocation/ABC/d/BiBoTracking.app/Contents/MacOS/ctracking"
            )),
            Some(UnstableLocation::Translocated)
        );
        assert_eq!(
            unstable_location(Path::new(
                "/Applications/BiBoTracking.app/Contents/MacOS/ctracking"
            )),
            None
        );
    }

    #[test]
    fn plist_runs_supervisor_and_escapes_path() {
        let xml = plist_xml(
            Path::new("/Users/a&b/App.app/Contents/MacOS/ctracking"),
            "1.6.11",
        );
        assert!(xml.contains("<string>/Users/a&amp;b/App.app/Contents/MacOS/ctracking</string>"));
        assert!(xml.contains("<string>--mac-supervisor</string>"));
        assert!(xml.contains("<key>PathState</key>"));
        assert!(xml.contains("<string>1.6.11</string>"));
        assert!(!xml.contains("a&b"));
    }

    #[test]
    fn restart_budget_limits_and_recovers() {
        let mut budget = RestartBudget::default();
        for i in 0..MAX_RESTARTS_PER_WINDOW as u64 {
            assert!(budget.allow(i));
            budget.record(i);
        }
        assert!(!budget.allow(10));
        assert!(budget.allow(RESTART_WINDOW_SECS + 1));
    }
}
