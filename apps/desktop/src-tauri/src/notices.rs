//! What the server has for this person's widget, and the alerts that come from it:
//! a message from management, a newly assigned task, and a long idle stretch.
//!
//! One worker reads `GET /v1/me/widget` every minute, or at once when the push
//! channel says something changed. The widget shows it all: an alert raises it above
//! other windows, or opens it for the alert alone when it is off.

use std::collections::BTreeSet;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager};

use crate::settings::SettingsState;
use crate::sync::client::{BackendClient, FeedTask, WidgetFeed};
use crate::sync::worker::SyncContext;
use crate::trackers::os_state::{OpenInterval, OsState};

const REFRESH: Duration = Duration::from_secs(60);
const IDLE_CHECK: Duration = Duration::from_secs(5);
const STARTUP_DELAY: Duration = Duration::from_secs(3);
const SEEN_CAP: usize = 1000;

/// One alert, as the widget shows it.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum Notice {
    Message {
        id: String,
        body: String,
        action: Option<String>,
    },
    Tasks { titles: Vec<String>, total: usize },
    Idle { minutes: i64 },
}

/// Tasks this person has already been told about. Kept on disk, so a restart does
/// not announce them again.
#[derive(Debug, Default, Clone, PartialEq, Serialize, Deserialize)]
#[serde(default)]
struct Seen {
    account: String,
    /// Systems whose existing tasks were taken in silently the first time.
    sources: BTreeSet<String>,
    tasks: Vec<String>,
}

fn key(task: &FeedTask) -> String {
    format!("{}:{}", task.source, task.id)
}

impl Seen {
    fn add(&mut self, tasks: &[&FeedTask]) {
        for task in tasks {
            let key = key(task);
            if !self.tasks.contains(&key) {
                self.tasks.push(key);
            }
        }
        let extra = self.tasks.len().saturating_sub(SEEN_CAP);
        self.tasks.drain(..extra);
    }

    /// The tasks to announce. The first time a system answers, everything already
    /// in it counts as known; so does everything while alerts are off.
    fn unannounced<'a>(&mut self, feed: &'a WidgetFeed) -> Vec<&'a FeedTask> {
        for (source, answered) in [("bibo", true), ("qodo", feed.qodo == "ok")] {
            if answered && (!feed.settings.notify_new_tasks || !self.sources.contains(source)) {
                let known: Vec<_> = feed.tasks.iter().filter(|t| t.source == source).collect();
                self.add(&known);
                self.sources.insert(source.to_string());
            }
        }
        feed.tasks
            .iter()
            // One they already started needs no announcement.
            .filter(|t| !t.running && !self.tasks.contains(&key(t)))
            .collect()
    }
}

/// Follows one idle stretch across the five-minute pieces it is recorded in.
#[derive(Debug, Default)]
struct IdleWatch {
    since: Option<i64>,
    dismissed: bool,
}

impl IdleWatch {
    /// Minutes to alert about, or `None` when nothing should show.
    fn check(&mut self, open: Option<OpenInterval>, limit_min: i64) -> Option<i64> {
        let Some(open) = open.filter(|o| o.state == OsState::Idle) else {
            *self = IdleWatch::default();
            return None;
        };
        let since = *self.since.get_or_insert(open.start_ts);
        (limit_min > 0 && !self.dismissed && open.end_ts - since >= limit_min * 60)
            .then_some(limit_min)
    }
}

#[derive(Default)]
struct Inner {
    feed: Option<WidgetFeed>,
    seen: Seen,
    /// Messages confirmed here; sent to the server until it accepts them.
    acked: BTreeSet<String>,
    unsent: BTreeSet<String>,
    idle: IdleWatch,
    idle_minutes: Option<i64>,
    shown: Vec<Notice>,
}

impl Inner {
    fn notices(&mut self) -> Vec<Notice> {
        let mut out = Vec::new();
        if let Some(minutes) = self.idle_minutes {
            out.push(Notice::Idle { minutes });
        }
        let Some(feed) = &self.feed else { return out };
        out.extend(
            feed.messages
                .iter()
                .rev() // oldest first
                .filter(|m| !m.read && !self.acked.contains(&m.id))
                .map(|m| Notice::Message {
                    id: m.id.clone(),
                    body: m.body.clone(),
                    action: m.action.clone(),
                }),
        );
        let new = self.seen.unannounced(feed);
        if !new.is_empty() {
            out.push(Notice::Tasks {
                titles: new.iter().take(3).map(|t| t.title.clone()).collect(),
                total: new.len(),
            });
        }
        out
    }
}

pub struct NoticeState {
    path: PathBuf,
    inner: Mutex<Inner>,
    refresh: tokio::sync::Notify,
    /// Fires after each read of the feed.
    read: tokio::sync::Notify,
}

impl NoticeState {
    pub fn load(path: PathBuf) -> Self {
        let seen = std::fs::read_to_string(&path)
            .ok()
            .and_then(|s| serde_json::from_str(&s).ok())
            .unwrap_or_default();
        NoticeState {
            path,
            inner: Mutex::new(Inner {
                seen,
                ..Inner::default()
            }),
            refresh: tokio::sync::Notify::new(),
            read: tokio::sync::Notify::new(),
        }
    }

    pub fn feed(&self) -> Option<WidgetFeed> {
        self.inner.lock().unwrap().feed.clone()
    }

    /// The address the server gave for a task, if it is one a browser may open.
    pub fn task_url(&self, id: &str) -> Option<String> {
        let inner = self.inner.lock().unwrap();
        let feed = inner.feed.as_ref()?;
        let url = &feed.tasks.iter().find(|t| key(t) == id)?.url;
        url.starts_with("https://").then(|| url.clone())
    }

    /// Read the feed and wait for it, so the page shows what the person just did.
    pub async fn read_now(&self) {
        let read = self.read.notified();
        tokio::pin!(read);
        read.as_mut().enable();
        self.refresh.notify_one();
        let _ = tokio::time::timeout(Duration::from_secs(5), read).await;
    }

    /// The person closed the alert they were looking at.
    pub fn dismiss(&self, app: &AppHandle, notice: &str) {
        self.change(app, |inner| match notice {
            "idle" => {
                inner.idle.dismissed = true;
                inner.idle_minutes = None;
            }
            "tasks" => {
                if let Some(feed) = inner.feed.clone() {
                    let new = inner.seen.unannounced(&feed);
                    inner.seen.add(&new);
                }
            }
            id => {
                inner.acked.insert(id.to_string());
                inner.unsent.insert(id.to_string());
                self.refresh.notify_one();
            }
        });
    }

    /// Apply a change, then bring the alerts, the file and the window in line.
    fn change(&self, app: &AppHandle, f: impl FnOnce(&mut Inner)) {
        let changed = {
            let mut inner = self.inner.lock().unwrap();
            let seen_before = inner.seen.clone();
            f(&mut inner);
            let notices = inner.notices();
            if inner.seen != seen_before {
                let json = serde_json::to_string(&inner.seen).unwrap_or_default();
                if let Err(e) = std::fs::write(&self.path, json) {
                    crate::log_warn!("notices", "could not save announced tasks: {e}");
                }
            }
            let changed = inner.shown != notices;
            inner.shown = notices;
            changed
        };
        if changed {
            crate::widget::sync(app);
        }
    }
}

pub fn start(ctx: SyncContext, state: Arc<NoticeState>) {
    std::thread::spawn(move || {
        let runtime = match tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
        {
            Ok(runtime) => runtime,
            Err(e) => {
                crate::log_warn!("notices", "runtime build failed: {e}");
                return;
            }
        };
        runtime.block_on(async move {
            tokio::time::sleep(STARTUP_DELAY).await;
            let mut refresh = tokio::time::interval(REFRESH);
            refresh.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
            let mut idle = tokio::time::interval(IDLE_CHECK);
            idle.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
            loop {
                tokio::select! {
                    _ = refresh.tick() => {}
                    _ = state.refresh.notified() => {}
                    _ = ctx.push.widget_changed.notified() => {}
                    _ = idle.tick() => {
                        check_idle(&ctx, &state);
                        continue;
                    }
                }
                // First, so the bubble does not wait for a server that is slow or away.
                crate::widget::keep(&ctx.app);
                read_feed(&ctx, &state).await;
                state.read.notify_waiters();
            }
        });
    });
}

fn check_idle(ctx: &SyncContext, state: &NoticeState) {
    let open = *ctx.control.open_state.read().unwrap();
    state.change(&ctx.app, |inner| {
        let limit = inner
            .feed
            .as_ref()
            .map_or(0, |f| f.settings.idle_alert_minutes);
        inner.idle_minutes = inner.idle.check(open, limit);
    });
}

async fn read_feed(ctx: &SyncContext, state: &NoticeState) {
    let base_url = crate::settings::backend_base_url();
    let session = ctx.auth.session();
    let Some(session) = session.filter(|_| !base_url.is_empty()) else {
        // Signed out: nothing of the last person may stay on screen.
        if state.feed().is_some() {
            state.change(&ctx.app, |inner| {
                inner.feed = None;
                inner.acked.clear();
                inner.unsent.clear();
            });
            let _ = ctx.app.emit("feed-changed", ());
        }
        return;
    };
    let client = BackendClient::new(base_url, ctx.auth.clone());
    let unsent = state.inner.lock().unwrap().unsent.clone();
    for id in unsent {
        match client.read_message(&id).await {
            Ok(()) => {
                state.inner.lock().unwrap().unsent.remove(&id);
            }
            Err(e) => crate::log_warn!("notices", "could not confirm a message: {e}"),
        }
    }
    let locale = ctx.settings.current.lock().unwrap().locale.clone();
    let from = today_start();
    match client
        .widget_feed(from, crate::now_unix() + 1, &locale)
        .await
    {
        Ok(feed) => {
            // The answer belongs to whoever asked; they may have signed out since.
            if ctx.auth.session().map(|s| s.email) != Some(session.email.clone()) {
                return;
            }
            crate::widget::apply_policy(&ctx.app, &feed);
            state.change(&ctx.app, |inner| {
                if inner.seen.account != session.email {
                    inner.seen = Seen {
                        account: session.email.clone(),
                        ..Seen::default()
                    };
                }
                inner.feed = feed.managed.then_some(feed);
            });
            let _ = ctx.app.emit("feed-changed", ());
        }
        // Offline: what was last read stays on screen.
        Err(e) => crate::log_warn!("notices", "widget feed unavailable: {e}"),
    }
}

fn today_start() -> i64 {
    use chrono::{Local, NaiveTime, TimeZone};
    let midnight = Local::now().date_naive().and_time(NaiveTime::MIN);
    Local
        .from_local_datetime(&midnight)
        .earliest()
        // The clock jumped over midnight (Cairo's spring change does).
        .unwrap_or_else(|| Local::now() - chrono::Duration::hours(12))
        .timestamp()
}

/// Read the feed now: the person signed in or out, or changed the language.
pub fn refresh(app: &AppHandle) {
    if let Some(state) = app.try_state::<Arc<NoticeState>>() {
        state.refresh.notify_one();
    }
}

/// Whether an alert is waiting to be shown.
pub fn any(app: &AppHandle) -> bool {
    app.try_state::<Arc<NoticeState>>()
        .is_some_and(|s| !s.inner.lock().unwrap().shown.is_empty())
}

/// What the widget draws: the alerts, and the parts the owner allows of the last
/// feed. Only the alerts when it is not `enabled`.
#[derive(Serialize)]
pub struct WidgetView {
    pub enabled: bool,
    /// The setup screens are not finished yet.
    pub setup: bool,
    pub notices: Vec<Notice>,
    pub sections: Vec<String>,
    pub feed: Option<WidgetFeed>,
}

pub fn view(settings: &SettingsState, state: &NoticeState) -> WidgetView {
    let widget = settings.current.lock().unwrap().widget.clone();
    let inner = state.inner.lock().unwrap();
    WidgetView {
        enabled: widget.enabled && widget.allowed,
        setup: crate::tray::in_setup(),
        notices: inner.shown.clone(),
        sections: widget.sections,
        feed: inner.feed.clone(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn feed(json: serde_json::Value) -> WidgetFeed {
        serde_json::from_value(json).unwrap()
    }

    fn with_tasks(qodo: &str, tasks: &[(&str, &str)]) -> WidgetFeed {
        let tasks: Vec<_> = tasks
            .iter()
            .map(|(source, id)| serde_json::json!({"id": id, "source": source, "title": id}))
            .collect();
        feed(serde_json::json!({
            "managed": true, "qodo": qodo, "tasks": tasks,
            "settings": {"enabled": true, "sections": [], "notify_new_tasks": true, "idle_alert_minutes": 10}
        }))
    }

    fn ids(tasks: Vec<&FeedTask>) -> Vec<String> {
        tasks.into_iter().map(key).collect()
    }

    #[test]
    fn existing_tasks_are_taken_in_silently_and_only_later_ones_announced() {
        let mut seen = Seen::default();
        // Qodo does not answer at first, then does: its backlog is not "new".
        assert!(seen
            .unannounced(&with_tasks("unavailable", &[("bibo", "1")]))
            .is_empty());
        assert!(seen
            .unannounced(&with_tasks("ok", &[("bibo", "1"), ("qodo", "a")]))
            .is_empty());
        let next = with_tasks("ok", &[("bibo", "1"), ("qodo", "a"), ("qodo", "b")]);
        assert_eq!(ids(seen.unannounced(&next)), ["qodo:b"]);
        // Still there until dismissed, then never again, even after an outage.
        let new = seen.clone().unannounced(&next).len();
        assert_eq!(new, 1);
        let shown = seen.clone().unannounced(&next);
        seen.add(&shown);
        assert!(seen.unannounced(&with_tasks("unavailable", &[])).is_empty());
        assert!(seen.unannounced(&next).is_empty());
    }

    #[test]
    fn tasks_that_arrive_while_alerts_are_off_stay_silent_when_they_come_back() {
        let mut seen = Seen::default();
        seen.unannounced(&with_tasks("ok", &[]));
        let mut off = with_tasks("ok", &[("qodo", "a")]);
        off.settings.notify_new_tasks = false;
        assert!(seen.unannounced(&off).is_empty());
        assert!(seen
            .unannounced(&with_tasks("ok", &[("qodo", "a")]))
            .is_empty());
    }

    fn open(state: OsState, start_ts: i64, end_ts: i64) -> Option<OpenInterval> {
        Some(OpenInterval {
            state,
            start_ts,
            end_ts,
        })
    }

    #[test]
    fn idle_is_followed_across_five_minute_pieces_and_ends_on_return() {
        let mut watch = IdleWatch::default();
        assert_eq!(watch.check(open(OsState::Idle, 0, 120), 10), None);
        assert_eq!(watch.check(open(OsState::Idle, 300, 500), 10), None);
        assert_eq!(watch.check(open(OsState::Idle, 600, 601), 10), Some(10));
        assert_eq!(watch.check(open(OsState::Active, 700, 701), 10), None);
        assert_eq!(watch.check(open(OsState::Idle, 760, 800), 10), None);
        // Off, paused, and already dismissed.
        assert_eq!(watch.check(open(OsState::Idle, 760, 9000), 0), None);
        watch.dismissed = true;
        assert_eq!(watch.check(open(OsState::Idle, 760, 9000), 10), None);
        assert_eq!(watch.check(None, 10), None);
        assert!(!watch.dismissed);
    }

    #[test]
    fn unread_messages_wait_until_confirmed() {
        let mut inner = Inner {
            feed: Some(feed(serde_json::json!({
                "managed": true, "qodo": "off",
                "settings": {"enabled": true, "sections": [], "notify_new_tasks": true, "idle_alert_minutes": 0},
                "messages": [
                    {"id": "new", "body": "B", "created_at": "", "read": false},
                    {"id": "old", "body": "A", "created_at": "", "read": false, "action": "ready"},
                    {"id": "done", "body": "C", "created_at": "", "read": true}]
            }))),
            ..Inner::default()
        };
        let bodies: Vec<_> = inner.notices();
        assert_eq!(bodies.len(), 2);
        assert!(matches!(&bodies[0], Notice::Message { id, action: Some(a), .. } if id == "old" && a == "ready"));
        assert!(matches!(&bodies[1], Notice::Message { action: None, .. }));
        inner.acked.insert("old".into());
        assert_eq!(inner.notices().len(), 1);
    }
}
