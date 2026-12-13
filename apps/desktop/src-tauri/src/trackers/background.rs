//! Background-work sampler (ticket 168): real work that runs without input.
//!
//! The activity tracker counts a minute as active only when the keyboard or mouse
//! moved within the idle threshold. A developer who leaves Claude Code, Codex or a
//! build running while they read, an editor waiting for a render, an operator on a
//! softphone call or someone driving the computer by voice produce little or no
//! input, and all of that read as idle. This sampler records, every
//! [`SAMPLE_EVERY`], which known work processes used the CPU during the interval,
//! so the AI layer can count the idle time they overlap as work, with no time cap.
//!
//! What is recorded per (kind, process) stretch: start, duration, kind
//! (`ai_agent | dev | render | call | voice`), a normalized display name ("Claude
//! Code", "Cargo", "Zoom call"…) and the mean CPU % (of one core). Never a pid, a
//! path, a command line or an argument: command lines are read once per new process
//! and matched in memory only (`classify`).
//!
//! The decisions are pure functions over plain values, unit-tested without any OS
//! call: `classify` (name, exe, args → kind and label), `cpu_pct`, `observations`
//! (per-process CPU deltas → the stretches to record) and `merge_decision`. The
//! sysinfo glue in `Sampler::tick` only fills them.
//!
//! CPU is measured as the growth of each process's accumulated CPU time
//! (`Process::accumulated_cpu_time`, CPU-milliseconds) over the wall-clock
//! interval, not with `Process::cpu_usage`: sysinfo's per-process percentage on
//! macOS divides by a system-wide interval that any other refresh call resets, and
//! this sampler makes a second, narrower refresh for new processes. A process must
//! be seen at two consecutive samples to be measured, so anything that lives less
//! than one interval (a `git status`, an `ls`) is never recorded.
//!
//! Cost, per sample (every 30 s): one `refresh_processes_specifics(All)` with CPU
//! only (no memory, disk, user, environment or tasks). On macOS sysinfo reads, per
//! process, `proc_pidinfo` (BSD and thread info), `proc_pidinfo(TASKINFO)` and the
//! `KERN_PROCARGS2` sysctl (it always does that one, to keep the name), roughly
//! 10 µs a process: ~5 ms for 400 processes. On Windows it is one
//! Toolhelp snapshot plus `GetProcessTimes` per process. New processes (a handful
//! per interval after the first sample) additionally get their executable path,
//! and, only when the name is a script runtime or ambiguous (`needs_cmd`), their
//! command line, once; the classification is cached by (pid, start time). Memory:
//! sysinfo's process table (≈ 1 KB a process) plus the small cache.
//!
//! Gates are the activity tracker's (`category_allowed("applications")`: pause,
//! the server's monitoring switch and the schedule) plus first-run consent on
//! Windows (`background_work_consented`). No macOS permission is needed: reading
//! the CPU time, path and arguments of the user's own processes is allowed without
//! TCC; other users' and root processes are not readable and never match.

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::Ordering;
use std::sync::Arc;
use std::time::Duration;

use super::TrackerControl;
use crate::storage::Db;

/// How often the process table is sampled.
pub const SAMPLE_EVERY: Duration = Duration::from_secs(30);
/// A process family counts as working when it used at least this much CPU (percent
/// of one core, averaged over the interval). Idle CLIs, runtimes and build tools sit
/// at 0 %; anything doing work is far above.
pub const MIN_CPU_PCT: f32 = 2.0;
/// GUI apps that tick over at a few percent while nothing happens (IDEs, editors,
/// desktop AI apps, the Docker VM): they must do clearly more to count.
pub const AMBIENT_CPU_PCT: f32 = 10.0;
/// Meeting apps: in a call they encode audio and video; in the background (chat,
/// presence) they sit at a few percent.
pub const CALL_CPU_PCT: f32 = 8.0;
/// Softphones barely use the CPU even in a call (an audio codec), and nothing idle.
pub const SOFTPHONE_CPU_PCT: f32 = 1.0;
/// An interval shorter than half or longer than three sampling periods (sleep,
/// a stalled thread, a clock jump) is not measured; the next one is.
const MIN_INTERVAL_MS: i64 = (SAMPLE_EVERY.as_millis() / 2) as i64;
const MAX_INTERVAL_MS: i64 = (SAMPLE_EVERY.as_millis() * 3) as i64;
/// A matching row whose end is at most this far before the new interval is extended.
pub const MERGE_GRACE_S: i64 = 10;
/// A merged row is closed and a new one started past this length, so a synced row
/// is not rewritten forever and a crash loses little.
pub const MAX_ROW_S: i64 = 15 * 60;

/// What kind of work a process does.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum Kind {
    AiAgent,
    Dev,
    Render,
    Call,
    Voice,
}

impl Kind {
    pub fn as_str(self) -> &'static str {
        match self {
            Kind::AiAgent => "ai_agent",
            Kind::Dev => "dev",
            Kind::Render => "render",
            Kind::Call => "call",
            Kind::Voice => "voice",
        }
    }
}

/// A recognised work process: its kind, display name, and the CPU it must use.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Class {
    pub kind: Kind,
    pub label: &'static str,
    pub min_cpu: f32,
}

const fn class(kind: Kind, label: &'static str, min_cpu: f32) -> Class {
    Class {
        kind,
        label,
        min_cpu,
    }
}

/// One (kind, process) that worked during an interval.
#[derive(Debug, Clone, PartialEq)]
pub struct BackgroundObservation {
    pub kind: Kind,
    pub process: &'static str,
    pub cpu_pct: f32,
}

// ---------- classification ----------

/// A process name or file name, lower-cased, without a Windows `.exe`/`.cmd`/`.bat`
/// or a script `.js`/`.mjs`/`.cjs`/`.py` extension.
fn stem(s: &str) -> String {
    let s = s.trim().to_lowercase();
    for ext in [".exe", ".cmd", ".bat", ".js", ".mjs", ".cjs", ".py"] {
        if let Some(stripped) = s.strip_suffix(ext) {
            return stripped.to_string();
        }
    }
    s
}

/// The last path component of `s` (either separator).
fn basename(s: &str) -> &str {
    s.rsplit(['/', '\\']).next().unwrap_or(s)
}

/// A script runtime or a launcher whose own name says nothing about what it runs.
fn is_runtime(name: &str) -> bool {
    matches!(
        name,
        "node" | "bun" | "deno" | "java" | "javaw" | "ruby" | "npx" | "uv" | "uvx" | "pipx"
    ) || is_python(name)
}

fn is_python(name: &str) -> bool {
    name.strip_prefix("python")
        .is_some_and(|rest| rest.chars().all(|c| c.is_ascii_digit() || c == '.' || c == 'w'))
}

/// A process name that is a version number: the Claude Code native installer runs
/// `~/.local/share/claude/versions/2.0.76`, whose file name is the process name.
fn is_version(name: &str) -> bool {
    !name.is_empty()
        && name.chars().next().is_some_and(|c| c.is_ascii_digit())
        && name.chars().all(|c| c.is_ascii_digit() || c == '.')
}

/// Whether the command line is needed to classify a process: only script runtimes
/// and version-named binaries. Everything else is decided by its name and path, so
/// most processes' arguments are never read.
pub fn needs_cmd(name: &str) -> bool {
    let n = stem(name);
    is_runtime(&n) || is_version(&n)
}

/// How many leading arguments are inspected. Later ones are the user's prompt or
/// file names (`claude "fix the codex bug"`), never the program being run.
const ARGS_INSPECTED: usize = 4;

/// The command line's leading arguments as file-name stems ("…/cli.js" → "cli").
fn arg_stems(cmd: &[&str]) -> Vec<String> {
    cmd.iter()
        .take(ARGS_INSPECTED)
        .map(|a| stem(basename(a)))
        .collect()
}

fn args_contain(cmd: &[&str], needle: &str) -> bool {
    cmd.iter()
        .take(ARGS_INSPECTED)
        .any(|a| a.to_lowercase().replace('\\', "/").contains(needle))
}

/// AI agent CLIs, recognised by their name or by the script a runtime runs.
fn ai_agent(name: &str, exe: &str, cmd: &[&str]) -> Option<Class> {
    const AGENTS: &[(&[&str], &[&str], &str)] = &[
        // (exact names / argument stems, package paths in the arguments, label)
        (&["claude", "claude-code"], &["@anthropic-ai/claude-code", "/claude-code/"], "Claude Code"),
        (&["codex"], &["@openai/codex"], "Codex"),
        (&["opencode"], &["opencode-ai", "/opencode/"], "OpenCode"),
        (&["aider"], &["/aider/", "aider-chat"], "Aider"),
        (&["gemini"], &["@google/gemini-cli"], "Gemini CLI"),
        (&["cursor-agent"], &["cursor-agent"], "Cursor Agent"),
        (&["copilot", "gh-copilot"], &["@github/copilot"], "Copilot CLI"),
        (&["goose", "goosed"], &["/goose/"], "Goose"),
        (&["cline"], &["@cline/", "/cline/"], "Cline"),
    ];
    let stems = arg_stems(cmd);
    for (names, packages, label) in AGENTS {
        let by_name = names.contains(&name);
        let by_args = is_runtime(name)
            && (stems.iter().skip(1).any(|s| names.contains(&s.as_str()))
                || packages.iter().any(|p| args_contain(cmd, p)));
        // A version-named binary is Claude Code's native build.
        let by_argv0 = is_version(name) && stems.first().is_some_and(|s| names.contains(&s.as_str()));
        if by_name || by_args || by_argv0 {
            // Codex also ships a desktop app; an app bundle idles above zero.
            let min = if exe.contains(".app/") { AMBIENT_CPU_PCT } else { MIN_CPU_PCT };
            return Some(class(Kind::AiAgent, label, min));
        }
    }
    if is_version(name) && (exe.contains("/claude/versions/") || exe.contains("\\claude\\versions\\")) {
        return Some(class(Kind::AiAgent, "Claude Code", MIN_CPU_PCT));
    }
    None
}

/// Classify one process by its name, executable path and command line.
///
/// `name` is the OS process name (`node`, `node.exe`, `Code Helper (Plugin)`),
/// `exe` its executable path when known, `cmd` its arguments (argv[0] first; may be
/// empty: only read when `needs_cmd`). Returns the kind and display name of a known
/// work process, or None. Pure: the arguments are only matched, never kept.
pub fn classify(name: &str, exe: Option<&str>, cmd: &[&str]) -> Option<Class> {
    let n = stem(name);
    let exe = exe.unwrap_or("").to_lowercase();
    if n.is_empty() {
        return None;
    }
    // The tracker, its media sidecar and supervisor are never work.
    if ["employeetrack", "bibotracking", "bibo tracking", "ctracking", "media-publisher"]
        .iter()
        .any(|t| n.starts_with(t))
    {
        return None;
    }

    // The Claude and Codex desktop apps (Electron: main process and helpers).
    let claude_app = exe.contains("claude.app/") || exe.contains("anthropicclaude");
    if claude_app && (n == "claude" || n.starts_with("claude helper")) {
        return Some(class(Kind::AiAgent, "Claude", AMBIENT_CPU_PCT));
    }
    if n.starts_with("codex helper") {
        return Some(class(Kind::AiAgent, "Codex", AMBIENT_CPU_PCT));
    }
    if let Some(c) = ai_agent(&n, &exe, cmd) {
        return Some(c);
    }

    // ── render ──
    let starts = |p: &str| n.starts_with(p);
    if starts("adobe premiere pro") {
        return Some(class(Kind::Render, "Premiere Pro render", AMBIENT_CPU_PCT));
    }
    if starts("adobe media encoder") {
        return Some(class(Kind::Render, "Media Encoder", MIN_CPU_PCT));
    }
    if starts("aerender") {
        return Some(class(Kind::Render, "After Effects render", MIN_CPU_PCT));
    }
    if n == "afterfx" || starts("after effects") || starts("adobe after effects") {
        return Some(class(Kind::Render, "After Effects render", AMBIENT_CPU_PCT));
    }
    if n == "resolve" || starts("davinci resolve") {
        return Some(class(Kind::Render, "DaVinci Resolve", AMBIENT_CPU_PCT));
    }
    if n == "blender" {
        return Some(class(Kind::Render, "Blender", AMBIENT_CPU_PCT));
    }
    if n == "ffmpeg" {
        return Some(class(Kind::Render, "FFmpeg", MIN_CPU_PCT));
    }
    if starts("handbrake") {
        return Some(class(Kind::Render, "HandBrake", MIN_CPU_PCT));
    }
    if starts("camtasia") {
        return Some(class(Kind::Render, "Camtasia export", AMBIENT_CPU_PCT));
    }

    // ── calls ── (a browser meeting cannot be told from the browser: not covered)
    if n == "cpthost" {
        return Some(class(Kind::Call, "Zoom call", MIN_CPU_PCT)); // only runs in a meeting
    }
    if n == "zoom.us" || n == "zoom" || n == "zoom workplace" {
        return Some(class(Kind::Call, "Zoom call", CALL_CPU_PCT));
    }
    if n == "ms-teams" || n == "msteams" || n == "teams" || starts("microsoft teams") {
        return Some(class(Kind::Call, "Teams call", CALL_CPU_PCT));
    }
    if starts("webex") || n == "ciscocollabhost" || n == "atmgr" {
        return Some(class(Kind::Call, "Webex call", CALL_CPU_PCT));
    }
    if n == "microsip" {
        return Some(class(Kind::Call, "MicroSIP call", SOFTPHONE_CPU_PCT));
    }
    if starts("zoiper") {
        return Some(class(Kind::Call, "Zoiper call", SOFTPHONE_CPU_PCT));
    }
    if starts("3cx") {
        return Some(class(Kind::Call, "3CX call", SOFTPHONE_CPU_PCT));
    }
    if starts("linkus") {
        return Some(class(Kind::Call, "Linkus call", SOFTPHONE_CPU_PCT));
    }

    // ── voice control and dictation ──
    if starts("wispr flow") {
        return Some(class(Kind::Voice, "Wispr Flow", MIN_CPU_PCT));
    }
    if n == "superwhisper" {
        return Some(class(Kind::Voice, "superwhisper", MIN_CPU_PCT));
    }
    if n == "macwhisper" {
        return Some(class(Kind::Voice, "MacWhisper", MIN_CPU_PCT));
    }
    if n == "talon" {
        return Some(class(Kind::Voice, "Talon voice control", MIN_CPU_PCT));
    }
    if n == "natspeak" {
        return Some(class(Kind::Voice, "Dragon dictation", MIN_CPU_PCT));
    }
    if n == "voiceaccess" {
        return Some(class(Kind::Voice, "Windows Voice Access", MIN_CPU_PCT));
    }

    // ── dev: editors and IDEs (only when clearly busy) ──
    if n == "code" || starts("code helper") || starts("code - insiders") {
        return Some(class(Kind::Dev, "VS Code", AMBIENT_CPU_PCT));
    }
    if n == "electron" && exe.contains("visual studio code") {
        return Some(class(Kind::Dev, "VS Code", AMBIENT_CPU_PCT));
    }
    if n == "cursor" || starts("cursor helper") {
        return Some(class(Kind::Dev, "Cursor", AMBIENT_CPU_PCT));
    }
    if n == "windsurf" || starts("windsurf helper") {
        return Some(class(Kind::Dev, "Windsurf", AMBIENT_CPU_PCT));
    }
    const JETBRAINS: &[&str] = &[
        "idea", "pycharm", "webstorm", "goland", "rider", "clion", "phpstorm", "rubymine", "datagrip",
        "rustrover", "fleet",
    ];
    if JETBRAINS
        .iter()
        .any(|j| n == *j || n.strip_prefix(j).is_some_and(|r| r == "64"))
    {
        return Some(class(Kind::Dev, "JetBrains IDE", AMBIENT_CPU_PCT));
    }
    if n == "studio" || n == "studio64" {
        return Some(class(Kind::Dev, "Android Studio", AMBIENT_CPU_PCT));
    }

    // ── dev: builds, containers, version control ──
    if n == "xcodebuild" || n == "xcbbuildservice" {
        return Some(class(Kind::Dev, "Xcode build", MIN_CPU_PCT));
    }
    if n == "swift-build" || n == "swift-frontend" || n == "swiftc" {
        return Some(class(Kind::Dev, "Swift build", MIN_CPU_PCT));
    }
    if n == "cargo" || n == "rustc" {
        return Some(class(Kind::Dev, "Rust build", MIN_CPU_PCT));
    }
    if n == "go" {
        return Some(class(Kind::Dev, "Go", MIN_CPU_PCT));
    }
    if n == "dotnet" {
        return Some(class(Kind::Dev, ".NET", MIN_CPU_PCT));
    }
    if n == "msbuild" {
        return Some(class(Kind::Dev, "MSBuild", MIN_CPU_PCT));
    }
    if n == "gradle" {
        return Some(class(Kind::Dev, "Gradle", MIN_CPU_PCT));
    }
    if starts("com.docker.") || starts("docker desktop") || n == "dockerd" || n == "docker" || n == "vpnkit" {
        return Some(class(Kind::Dev, "Docker", AMBIENT_CPU_PCT));
    }
    if n == "git" {
        return Some(class(Kind::Dev, "Git", MIN_CPU_PCT));
    }
    if matches!(n.as_str(), "npm" | "pnpm" | "yarn") {
        return Some(class(Kind::Dev, package_manager_label(&n), MIN_CPU_PCT));
    }

    // ── dev: script runtimes, named by what they run ──
    if is_runtime(&n) {
        let stems = arg_stems(cmd);
        let runs = |names: &[&str]| stems.iter().skip(1).any(|s| names.contains(&s.as_str()));
        if runs(&["jest", "vitest", "mocha", "playwright", "pytest", "py.test", "karma", "ava"])
            || args_contain(cmd, "/jest/")
            || args_contain(cmd, "/vitest/")
            || (is_python(&n) && cmd.iter().take(ARGS_INSPECTED).any(|a| *a == "pytest"))
        {
            return Some(class(Kind::Dev, "Test run", MIN_CPU_PCT));
        }
        for pm in ["npm", "pnpm", "yarn"] {
            if runs(&[pm, &format!("{pm}-cli")]) || args_contain(cmd, &format!("/{pm}/bin/")) {
                return Some(class(Kind::Dev, package_manager_label(pm), MIN_CPU_PCT));
            }
        }
        if n == "java" || n == "javaw" {
            if args_contain(cmd, "gradle") {
                return Some(class(Kind::Dev, "Gradle", MIN_CPU_PCT));
            }
            if args_contain(cmd, "maven") || args_contain(cmd, "plexus-classworlds") {
                return Some(class(Kind::Dev, "Maven", MIN_CPU_PCT));
            }
            return Some(class(Kind::Dev, "Java", MIN_CPU_PCT));
        }
        let label = match n.as_str() {
            "node" | "npx" => "Node",
            "bun" => "Bun",
            "deno" => "Deno",
            "ruby" => "Ruby",
            _ if is_python(&n) || matches!(n.as_str(), "uv" | "uvx" | "pipx") => "Python",
            _ => return None,
        };
        return Some(class(Kind::Dev, label, MIN_CPU_PCT));
    }
    None
}

fn package_manager_label(pm: &str) -> &'static str {
    match pm {
        "npm" => "npm",
        "pnpm" => "pnpm",
        _ => "Yarn",
    }
}

// ---------- CPU over an interval ----------

/// CPU used over an interval, in percent of one core: the growth of the accumulated
/// CPU time (milliseconds) over the wall-clock milliseconds. 0 when time went
/// backwards (a reused pid) or the interval is empty.
pub fn cpu_pct(prev_cpu_ms: u64, now_cpu_ms: u64, elapsed_ms: i64) -> f32 {
    if elapsed_ms <= 0 || now_cpu_ms < prev_cpu_ms {
        return 0.0;
    }
    ((now_cpu_ms - prev_cpu_ms) as f64 * 100.0 / elapsed_ms as f64) as f32
}

/// The (kind, process) families that worked during an interval: every process of a
/// family adds its CPU (Premiere's helpers, Claude Code's node and its subprocess
/// shells), and the family counts when the sum reaches its class's `min_cpu`. In a
/// stable order (by kind, then name).
pub fn observations(deltas: &[(Class, u64)], elapsed_ms: i64) -> Vec<BackgroundObservation> {
    let mut sums: HashMap<(Kind, &'static str), (u64, f32)> = HashMap::new();
    for (c, delta) in deltas {
        let e = sums.entry((c.kind, c.label)).or_insert((0, c.min_cpu));
        e.0 += delta;
        e.1 = e.1.min(c.min_cpu);
    }
    let mut out: Vec<BackgroundObservation> = sums
        .into_iter()
        .filter_map(|((kind, process), (cpu_ms, min))| {
            let pct = cpu_pct(0, cpu_ms, elapsed_ms);
            (pct >= min).then_some(BackgroundObservation {
                kind,
                process,
                cpu_pct: (pct * 10.0).round() / 10.0,
            })
        })
        .collect();
    out.sort_by(|a, b| (a.kind.as_str(), a.process).cmp(&(b.kind.as_str(), b.process)));
    out
}

// ---------- merging into stretches ----------

/// The newest stored row of one (kind, process).
#[derive(Debug, Clone, PartialEq)]
pub struct LastRow {
    pub id: i64,
    pub ts: i64,
    pub duration_s: i64,
    pub cpu_pct: f64,
}

/// What to do with an observation of the interval [start, end).
#[derive(Debug, Clone, PartialEq)]
pub enum Merge {
    /// The same process kept working: extend that row to `duration_s`, with the
    /// time-weighted mean CPU.
    Extend { id: i64, duration_s: i64, cpu_pct: f64 },
    /// A gap, a full row, or the first observation: a new row for [start, end).
    Insert,
}

/// Consecutive intervals of the same (kind, process) are one stretch: an interval
/// starting at most `MERGE_GRACE_S` after the row's end extends it, up to
/// `MAX_ROW_S`.
pub fn merge_decision(last: Option<&LastRow>, start: i64, end: i64, cpu_pct: f64) -> Merge {
    let Some(last) = last else {
        return Merge::Insert;
    };
    let row_end = last.ts + last.duration_s;
    let duration_s = (end - last.ts).max(last.duration_s);
    if start < last.ts || start > row_end + MERGE_GRACE_S || duration_s > MAX_ROW_S {
        return Merge::Insert;
    }
    let added = (end - row_end).max(0);
    let weighted = (last.cpu_pct * last.duration_s as f64 + cpu_pct * added as f64)
        / (last.duration_s + added).max(1) as f64;
    Merge::Extend {
        id: last.id,
        duration_s,
        cpu_pct: (weighted * 10.0).round() / 10.0,
    }
}

// ---------- OS glue ----------

/// One process as last seen: its start time (a reused pid is a new process), its
/// classification, and its accumulated CPU time at the last sample.
struct Seen {
    start_time: u64,
    class: Option<Class>,
    cpu_ms: u64,
}

struct Sampler {
    sys: sysinfo::System,
    seen: HashMap<sysinfo::Pid, Seen>,
    /// Wall-clock milliseconds of the last measured sample (None after a gate or a gap).
    last_at_ms: Option<i64>,
    own_pid: u32,
    /// The tracker's own directory: its sidecars (media publisher) and supervisor
    /// live there and are never "work".
    own_dir: Option<PathBuf>,
}

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

impl Sampler {
    fn new() -> Self {
        Sampler {
            sys: sysinfo::System::new(),
            seen: HashMap::new(),
            last_at_ms: None,
            own_pid: std::process::id(),
            own_dir: std::env::current_exe()
                .ok()
                .and_then(|p| p.parent().map(|d| d.to_path_buf())),
        }
    }

    /// Forget the last sample time: the next sample only sets baselines.
    fn reset(&mut self) {
        self.last_at_ms = None;
    }

    /// Sample the process table. Returns the interval [start, end) in seconds and
    /// what worked in it, or None when the interval cannot be measured.
    fn tick(&mut self) -> Option<(i64, i64, Vec<BackgroundObservation>)> {
        use sysinfo::{ProcessRefreshKind, ProcessesToUpdate, UpdateKind};

        let at = now_ms();
        self.sys.refresh_processes_specifics(
            ProcessesToUpdate::All,
            true,
            ProcessRefreshKind::nothing().without_tasks().with_cpu(),
        );

        // New processes (or a reused pid): read the path, and the arguments only of
        // runtimes, once, then classify and cache.
        let fresh: Vec<sysinfo::Pid> = self
            .sys
            .processes()
            .iter()
            .filter(|(pid, p)| self.seen.get(pid).is_none_or(|s| s.start_time != p.start_time()))
            .map(|(pid, _)| *pid)
            .collect();
        if !fresh.is_empty() {
            self.sys.refresh_processes_specifics(
                ProcessesToUpdate::Some(&fresh),
                false,
                ProcessRefreshKind::nothing()
                    .without_tasks()
                    .with_exe(UpdateKind::OnlyIfNotSet),
            );
            let with_cmd: Vec<sysinfo::Pid> = fresh
                .iter()
                .filter(|pid| {
                    self.sys
                        .process(**pid)
                        .is_some_and(|p| needs_cmd(&p.name().to_string_lossy()))
                })
                .copied()
                .collect();
            if !with_cmd.is_empty() {
                self.sys.refresh_processes_specifics(
                    ProcessesToUpdate::Some(&with_cmd),
                    false,
                    ProcessRefreshKind::nothing()
                        .without_tasks()
                        .with_cmd(UpdateKind::OnlyIfNotSet),
                );
            }
        }

        let mut deltas: Vec<(Class, u64)> = Vec::new();
        for (pid, p) in self.sys.processes() {
            let cpu_ms = p.accumulated_cpu_time();
            match self.seen.get_mut(pid) {
                Some(s) if s.start_time == p.start_time() => {
                    if let Some(c) = s.class {
                        deltas.push((c, cpu_ms.saturating_sub(s.cpu_ms)));
                    }
                    s.cpu_ms = cpu_ms;
                }
                _ => {
                    let own = pid.as_u32() == self.own_pid
                        || p.parent().is_some_and(|pp| pp.as_u32() == self.own_pid)
                        || matches!((p.exe().and_then(|e| e.parent()), &self.own_dir), (Some(d), Some(own)) if d == own);
                    let class = if own {
                        None
                    } else {
                        let name = p.name().to_string_lossy();
                        let exe = p.exe().map(|e| e.to_string_lossy().into_owned());
                        let args: Vec<String> = p
                            .cmd()
                            .iter()
                            .take(ARGS_INSPECTED)
                            .map(|a| a.to_string_lossy().into_owned())
                            .collect();
                        let args: Vec<&str> = args.iter().map(String::as_str).collect();
                        classify(&name, exe.as_deref(), &args)
                    };
                    self.seen.insert(
                        *pid,
                        Seen {
                            start_time: p.start_time(),
                            class,
                            cpu_ms,
                        },
                    );
                }
            }
        }
        let alive = self.sys.processes();
        self.seen.retain(|pid, _| alive.contains_key(pid));

        let last = self.last_at_ms.replace(at)?;
        let elapsed = at - last;
        if !(MIN_INTERVAL_MS..=MAX_INTERVAL_MS).contains(&elapsed) {
            return None;
        }
        let obs = observations(&deltas, elapsed);
        let (start, end) = (last / 1000, (at / 1000).max(last / 1000 + 1));
        Some((start, end, obs))
    }
}

fn allowed(control: &TrackerControl) -> bool {
    control.category_allowed("applications")
        && control.background_work_consented.load(Ordering::Relaxed)
}

/// Spawn the sampler thread.
pub fn start(db: Arc<Db>, control: Arc<TrackerControl>) {
    std::thread::spawn(move || {
        let mut sampler = Sampler::new();
        loop {
            std::thread::sleep(SAMPLE_EVERY);
            if !allowed(&control) {
                sampler.reset();
                continue;
            }
            let Some((start, end, obs)) = sampler.tick() else {
                continue;
            };
            if obs.is_empty() {
                continue;
            }
            if let Err(e) = db.record_background_samples(&obs, start, end) {
                crate::log_warn!("background", "failed to write background_sample: {e}");
                crate::obs::capture_error(&e);
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    fn kind_label(name: &str, exe: Option<&str>, cmd: &[&str]) -> Option<(&'static str, &'static str)> {
        classify(name, exe, cmd).map(|c| (c.kind.as_str(), c.label))
    }

    #[test]
    fn ai_agent_clis_are_recognised_by_name_path_or_script() {
        // npm-installed Claude Code: node running the package's cli.js.
        assert_eq!(
            kind_label(
                "node",
                Some("/opt/homebrew/bin/node"),
                &["node", "/opt/homebrew/lib/node_modules/@anthropic-ai/claude-code/cli.js", "--resume"]
            ),
            Some(("ai_agent", "Claude Code"))
        );
        // The npm shim: argv[1] is the `claude` bin.
        assert_eq!(
            kind_label("node.exe", None, &["node", "C:\\Users\\a\\AppData\\Roaming\\npm\\claude"]),
            Some(("ai_agent", "Claude Code"))
        );
        // Native build: the process is named after its version.
        assert_eq!(
            kind_label("2.0.76", Some("/Users/a/.local/share/claude/versions/2.0.76"), &[]),
            Some(("ai_agent", "Claude Code"))
        );
        assert_eq!(kind_label("2.0.76", None, &["claude"]), Some(("ai_agent", "Claude Code")));
        assert_eq!(kind_label("claude.exe", Some("C:\\Users\\a\\.local\\bin\\claude.exe"), &[]), Some(("ai_agent", "Claude Code")));
        assert_eq!(kind_label("codex", Some("/usr/local/bin/codex"), &[]), Some(("ai_agent", "Codex")));
        assert_eq!(
            kind_label("node", None, &["node", "/usr/lib/node_modules/@openai/codex/bin/codex.js"]),
            Some(("ai_agent", "Codex"))
        );
        assert_eq!(kind_label("opencode", None, &[]), Some(("ai_agent", "OpenCode")));
        assert_eq!(kind_label("python3.12", None, &["python3", "/Users/a/.local/bin/aider"]), Some(("ai_agent", "Aider")));
        assert_eq!(kind_label("node", None, &["node", "/x/@google/gemini-cli/dist/index.js"]), Some(("ai_agent", "Gemini CLI")));
        assert_eq!(kind_label("cursor-agent", None, &[]), Some(("ai_agent", "Cursor Agent")));
        assert_eq!(kind_label("node", None, &["node", "/x/@github/copilot/index.js"]), Some(("ai_agent", "Copilot CLI")));
        assert_eq!(kind_label("goose", None, &[]), Some(("ai_agent", "Goose")));
        assert_eq!(kind_label("node", None, &["node", "/x/bin/cline"]), Some(("ai_agent", "Cline")));
    }

    #[test]
    fn the_claude_desktop_app_is_an_ai_agent_with_a_higher_bar() {
        let c = classify("Claude", Some("/Applications/Claude.app/Contents/MacOS/Claude"), &[]).unwrap();
        assert_eq!((c.kind, c.label, c.min_cpu), (Kind::AiAgent, "Claude", AMBIENT_CPU_PCT));
        let helper = classify(
            "Claude Helper (Renderer)",
            Some("/Applications/Claude.app/Contents/Frameworks/Claude Helper (Renderer).app/Contents/MacOS/Claude Helper (Renderer)"),
            &[],
        );
        assert_eq!(helper.map(|c| c.label), Some("Claude"));
        let win = classify("claude.exe", Some("C:\\Users\\a\\AppData\\Local\\AnthropicClaude\\app-0.9\\claude.exe"), &[]);
        assert_eq!(win.map(|c| c.label), Some("Claude"));
    }

    #[test]
    fn a_prompt_mentioning_an_agent_does_not_reclassify_a_script() {
        // Only the leading arguments are inspected, and only for runtimes.
        assert_eq!(
            kind_label("node", None, &["node", "server.js", "--port", "3000", "claude"]),
            Some(("dev", "Node"))
        );
        assert_eq!(kind_label("Slack", None, &["Slack", "claude"]), None);
    }

    #[test]
    fn dev_tools_runtimes_and_test_runners() {
        assert_eq!(kind_label("node", None, &["node", "/x/node_modules/.bin/vitest", "run"]), Some(("dev", "Test run")));
        assert_eq!(kind_label("node", None, &["node", "/x/node_modules/jest/bin/jest.js"]), Some(("dev", "Test run")));
        assert_eq!(kind_label("python3", None, &["python3", "-m", "pytest", "-q"]), Some(("dev", "Test run")));
        assert_eq!(kind_label("node", None, &["node", "/usr/local/lib/node_modules/npm/bin/npm-cli.js", "ci"]), Some(("dev", "npm")));
        assert_eq!(kind_label("node", None, &["node", "/x/.bin/vite"]), Some(("dev", "Node")));
        assert_eq!(kind_label("Python", None, &["/usr/bin/python3", "train.py"]), Some(("dev", "Python")));
        assert_eq!(kind_label("java", None, &["java", "-cp", "/x/gradle-launcher.jar", "org.gradle.launcher.daemon"]), Some(("dev", "Gradle")));
        assert_eq!(kind_label("cargo", None, &[]), Some(("dev", "Rust build")));
        assert_eq!(kind_label("rustc", None, &[]), Some(("dev", "Rust build")));
        assert_eq!(kind_label("xcodebuild", None, &[]), Some(("dev", "Xcode build")));
        assert_eq!(kind_label("MSBuild.exe", None, &[]), Some(("dev", "MSBuild")));
        assert_eq!(kind_label("com.docker.virtualization", None, &[]), Some(("dev", "Docker")));
        assert_eq!(kind_label("git", None, &[]), Some(("dev", "Git")));
        assert_eq!(kind_label("Code Helper (Plugin)", None, &[]), Some(("dev", "VS Code")));
        assert_eq!(kind_label("Code.exe", None, &[]), Some(("dev", "VS Code")));
        assert_eq!(kind_label("Cursor Helper (Renderer)", None, &[]), Some(("dev", "Cursor")));
        assert_eq!(kind_label("idea64.exe", None, &[]), Some(("dev", "JetBrains IDE")));
        assert_eq!(classify("Code Helper", None, &[]).unwrap().min_cpu, AMBIENT_CPU_PCT);
        assert_eq!(classify("cargo", None, &[]).unwrap().min_cpu, MIN_CPU_PCT);
    }

    #[test]
    fn renders_calls_and_voice() {
        assert_eq!(kind_label("Adobe Premiere Pro 2025", None, &[]), Some(("render", "Premiere Pro render")));
        assert_eq!(kind_label("Adobe Media Encoder.exe", None, &[]), Some(("render", "Media Encoder")));
        assert_eq!(kind_label("aerender", None, &[]), Some(("render", "After Effects render")));
        assert_eq!(kind_label("AfterFX.exe", None, &[]), Some(("render", "After Effects render")));
        assert_eq!(kind_label("Resolve", None, &[]), Some(("render", "DaVinci Resolve")));
        assert_eq!(kind_label("blender.exe", None, &[]), Some(("render", "Blender")));
        assert_eq!(kind_label("ffmpeg", None, &[]), Some(("render", "FFmpeg")));
        assert_eq!(kind_label("HandBrakeCLI", None, &[]), Some(("render", "HandBrake")));
        assert_eq!(kind_label("CamtasiaStudio.exe", None, &[]), Some(("render", "Camtasia export")));
        assert_eq!(kind_label("zoom.us", None, &[]), Some(("call", "Zoom call")));
        assert_eq!(kind_label("CptHost.exe", None, &[]), Some(("call", "Zoom call")));
        assert_eq!(kind_label("ms-teams.exe", None, &[]), Some(("call", "Teams call")));
        assert_eq!(kind_label("MSTeams", None, &[]), Some(("call", "Teams call")));
        assert_eq!(kind_label("CiscoCollabHost", None, &[]), Some(("call", "Webex call")));
        assert_eq!(kind_label("MicroSIP.exe", None, &[]), Some(("call", "MicroSIP call")));
        assert_eq!(kind_label("Linkus", None, &[]), Some(("call", "Linkus call")));
        assert_eq!(classify("zoom.us", None, &[]).unwrap().min_cpu, CALL_CPU_PCT);
        assert_eq!(classify("MicroSIP.exe", None, &[]).unwrap().min_cpu, SOFTPHONE_CPU_PCT);
        assert_eq!(kind_label("Wispr Flow Helper", None, &[]), Some(("voice", "Wispr Flow")));
        assert_eq!(kind_label("superwhisper", None, &[]), Some(("voice", "superwhisper")));
        assert_eq!(kind_label("Talon", None, &[]), Some(("voice", "Talon voice control")));
        assert_eq!(kind_label("natspeak.exe", None, &[]), Some(("voice", "Dragon dictation")));
        assert_eq!(kind_label("VoiceAccess.exe", None, &[]), Some(("voice", "Windows Voice Access")));
    }

    #[test]
    fn ordinary_apps_daemons_and_the_tracker_are_not_work_processes() {
        for name in [
            "Google Chrome", "Safari", "Slack", "Finder", "WindowServer", "kernel_task", "mds_stores",
            "corespeechd", "DictationIM", "explorer.exe", "svchost.exe", "msedgewebview2.exe", "bash", "zsh",
            "employeetrack", "media-publisher-aarch64-apple-darwin", "BiBoTracking", "",
        ] {
            assert_eq!(classify(name, None, &[]), None, "{name}");
        }
    }

    #[test]
    fn only_runtimes_and_version_named_binaries_need_their_command_line() {
        assert!(needs_cmd("node"));
        assert!(needs_cmd("node.exe"));
        assert!(needs_cmd("python3.11"));
        assert!(needs_cmd("pythonw.exe"));
        assert!(needs_cmd("2.0.76"));
        assert!(!needs_cmd("Google Chrome"));
        assert!(!needs_cmd("codex"));
        assert!(!needs_cmd("pythonista"));
    }

    #[test]
    fn cpu_percent_is_cpu_time_over_wall_time() {
        assert_eq!(cpu_pct(1_000, 16_000, 30_000), 50.0);
        assert_eq!(cpu_pct(0, 60_000, 30_000), 200.0); // two cores
        assert_eq!(cpu_pct(5_000, 4_000, 30_000), 0.0); // reused pid
        assert_eq!(cpu_pct(0, 100, 0), 0.0);
    }

    #[test]
    fn families_add_up_and_must_reach_their_threshold() {
        let claude = classify("node", None, &["node", "/x/@anthropic-ai/claude-code/cli.js"]).unwrap();
        let code = classify("Code Helper (Plugin)", None, &[]).unwrap();
        let zoom = classify("zoom.us", None, &[]).unwrap();
        let elapsed = 30_000;
        // Claude Code: two processes at 0.4 % + 1.8 % = 2.2 % ≥ 2 %.
        // VS Code helpers: 6 % < 10 %. Zoom: 1 % < 8 % (no call).
        let deltas = vec![(claude, 120), (claude, 540), (code, 1_800), (zoom, 300)];
        let got = observations(&deltas, elapsed);
        assert_eq!(
            got,
            vec![BackgroundObservation {
                kind: Kind::AiAgent,
                process: "Claude Code",
                cpu_pct: 2.2
            }]
        );
        // Just below the bar: nothing.
        assert!(observations(&[(claude, 590)], elapsed).is_empty());
        // A busy call and build are both recorded, kind order.
        let cargo = classify("cargo", None, &[]).unwrap();
        let got = observations(&[(zoom, 6_000), (cargo, 30_000)], elapsed);
        let names: Vec<_> = got.iter().map(|o| (o.kind.as_str(), o.process, o.cpu_pct)).collect();
        assert_eq!(names, vec![("call", "Zoom call", 20.0), ("dev", "Rust build", 100.0)]);
    }

    fn row(ts: i64, dur: i64, cpu: f64) -> LastRow {
        LastRow {
            id: 9,
            ts,
            duration_s: dur,
            cpu_pct: cpu,
        }
    }

    #[test]
    fn consecutive_intervals_extend_with_a_time_weighted_cpu() {
        assert_eq!(merge_decision(None, 1000, 1030, 5.0), Merge::Insert);
        assert_eq!(
            merge_decision(Some(&row(1000, 30, 10.0)), 1030, 1060, 20.0),
            Merge::Extend {
                id: 9,
                duration_s: 60,
                cpu_pct: 15.0
            }
        );
        // A small clock wobble inside the grace still extends.
        assert!(matches!(
            merge_decision(Some(&row(1000, 30, 10.0)), 1031 + MERGE_GRACE_S - 1, 1070, 10.0),
            Merge::Extend { duration_s: 70, .. }
        ));
    }

    #[test]
    fn gaps_and_full_rows_start_new_rows() {
        // Not working for an interval: the next one is a new stretch.
        assert_eq!(merge_decision(Some(&row(1000, 30, 10.0)), 1060, 1090, 10.0), Merge::Insert);
        assert_eq!(
            merge_decision(Some(&row(1000, MAX_ROW_S, 10.0)), 1000 + MAX_ROW_S, 1030 + MAX_ROW_S, 10.0),
            Merge::Insert
        );
        // An interval before the row (clock moved back): never merged.
        assert_eq!(merge_decision(Some(&row(1000, 30, 10.0)), 900, 930, 10.0), Merge::Insert);
    }
}
