//! Local SQLite storage (see docs/02-data-model.md).
//!
//! Owns the database connection and typed insert/query helpers for:
//! `activity_sample`, `keystroke_bucket`, `screenshot`, `browser_visit`.
//!
//! Concurrency: a single connection behind a `Mutex`. Trackers run on background
//! threads, so all access goes through `&Db` methods that lock briefly. WAL mode
//! is enabled so reads don't block the occasional write.

use std::path::Path;
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

use rusqlite::{params, Connection};
use serde::Serialize;
use uuid::Uuid;

use crate::trackers::os_state::OpenInterval;

/// Latest schema version. Bump when adding a migration below.
const SCHEMA_VERSION: i64 = 7;

/// A fresh client-generated UUID (v4), the backend's natural sync key.
fn new_uuid() -> String {
    Uuid::new_v4().to_string()
}

/// Current unix time in seconds, used for `updated_at` bookkeeping.
fn now_secs() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

pub type Result<T> = std::result::Result<T, rusqlite::Error>;

/// Handle to the local database. Cheap to share via `Arc` / Tauri state.
pub struct Db {
    conn: Mutex<Connection>,
}

// ---------- row types ----------

#[derive(Debug, Clone, Serialize)]
pub struct ActivitySample {
    pub ts: i64,
    pub app_name: String,
    pub window_title: Option<String>,
    pub pid: Option<i64>,
    /// Active seconds only — idle/locked/asleep time excluded (see docs/01).
    pub duration_s: i64,
}

#[derive(Debug, Clone, Serialize)]
pub struct Screenshot {
    pub ts: i64,
    pub file_path: String,
    pub display_id: Option<i64>,
    pub width: Option<i64>,
    pub height: Option<i64>,
}

#[derive(Debug, Clone, Serialize)]
pub struct BrowserVisit {
    pub ts: i64,
    pub url: String,
    pub page_title: Option<String>,
    pub browser: Option<String>,
    pub duration_s: i64,
}

/// One closed device-state interval (audit finding P0-2): what the machine was
/// doing, as opposed to which app had focus. Intervals are contiguous, so idle
/// and suspended time are recorded rather than being inferred from missing rows.
#[derive(Debug, Clone, Serialize)]
pub struct OsStateRow {
    pub ts: i64,
    /// "active" | "idle" | "suspended".
    pub state: String,
    pub duration_s: i64,
}

// ---------- pending-sync row types (synced = 0) ----------
//
// These carry the sync bookkeeping (`client_uuid`, `updated_at`) the worker (task
// 53) sends to the backend; the time-range row types above stay UI-facing and
// unchanged.

#[derive(Debug, Clone, Serialize)]
pub struct PendingActivity {
    pub client_uuid: String,
    pub ts: i64,
    pub app_name: String,
    pub window_title: Option<String>,
    pub pid: Option<i64>,
    pub duration_s: i64,
    pub updated_at: i64,
}

#[derive(Debug, Clone, Serialize)]
pub struct PendingOsState {
    pub client_uuid: String,
    pub ts: i64,
    pub state: String,
    pub duration_s: i64,
    pub updated_at: i64,
}

/// One display-context row (ticket 166): what one monitor showed for a stretch.
#[derive(Debug, Clone, Serialize)]
pub struct PendingDisplay {
    pub client_uuid: String,
    pub ts: i64,
    pub duration_s: i64,
    pub display_index: i64,
    pub is_primary: bool,
    pub app_name: String,
    pub window_title: Option<String>,
    pub updated_at: i64,
}

/// One background-work stretch (ticket 168): a known work process (AI agent, build,
/// render, call, voice control) that used the CPU, with or without input. Never a
/// pid, path or command line.
#[derive(Debug, Clone, Serialize)]
pub struct PendingBackground {
    pub client_uuid: String,
    pub ts: i64,
    pub duration_s: i64,
    /// "ai_agent" | "dev" | "render" | "call" | "voice".
    pub kind: String,
    /// Normalized display name ("Claude Code", "Rust build", "Zoom call").
    pub process: String,
    /// Mean CPU over the stretch, percent of one core.
    pub cpu_pct: f64,
    pub updated_at: i64,
}

#[derive(Debug, Clone, Serialize)]
pub struct PendingKeystroke {
    pub client_uuid: String,
    pub ts_bucket: i64,
    pub count: i64,
    /// Mouse button presses in the bucket. Older backends ignore the field.
    pub clicks: i64,
    /// User-driven scroll events in the bucket.
    pub scrolls: i64,
    /// Pointer travel in screen pixels in the bucket.
    pub mouse_px: i64,
    pub updated_at: i64,
}

#[derive(Debug, Clone, Serialize)]
pub struct PendingBrowser {
    pub client_uuid: String,
    pub ts: i64,
    pub url: String,
    pub page_title: Option<String>,
    pub browser: Option<String>,
    pub duration_s: i64,
    pub updated_at: i64,
}

#[derive(Debug, Clone, Serialize)]
pub struct PendingScreenshot {
    pub client_uuid: String,
    pub ts: i64,
    pub file_path: String,
    pub display_id: Option<i64>,
    pub width: Option<i64>,
    pub height: Option<i64>,
    pub updated_at: i64,
    /// Set when the shot was taken because a new web page opened.
    pub page: Option<PageTag>,
}

/// The web page a "page shot" belongs to (ticket 156).
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct PageTag {
    pub url: String,
    pub title: Option<String>,
}

impl Db {
    /// Open (creating if needed) the database at `path` and run migrations.
    pub fn open(path: &Path) -> Result<Self> {
        let conn = Connection::open(path)?;
        Self::from_conn(conn)
    }

    /// In-memory database — used by tests.
    #[cfg(test)]
    pub fn open_in_memory() -> Result<Self> {
        Self::from_conn(Connection::open_in_memory()?)
    }

    fn from_conn(conn: Connection) -> Result<Self> {
        conn.pragma_update(None, "journal_mode", "WAL")?;
        conn.pragma_update(None, "foreign_keys", "ON")?;
        let db = Db {
            conn: Mutex::new(conn),
        };
        db.migrate()?;
        Ok(db)
    }

    /// Idempotent, versioned migrations keyed on SQLite's `user_version`.
    fn migrate(&self) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        let mut version: i64 = conn.pragma_query_value(None, "user_version", |r| r.get(0))?;

        if version < 1 {
            conn.execute_batch(MIGRATION_1)?;
            version = 1;
        }

        if version < 2 {
            Self::migrate_2(&conn)?;
            version = 2;
        }

        if version < 3 {
            conn.execute_batch(MIGRATION_3)?;
            version = 3;
        }

        if version < 4 {
            conn.execute_batch(MIGRATION_4)?;
            version = 4;
        }

        if version < 5 {
            conn.execute_batch(MIGRATION_5)?;
            version = 5;
        }

        if version < 6 {
            conn.execute_batch(MIGRATION_6)?;
            version = 6;
        }

        if version < 7 {
            conn.execute_batch(MIGRATION_7)?;
            version = 7;
        }

        conn.pragma_update(None, "user_version", version)?;
        debug_assert_eq!(version, SCHEMA_VERSION);
        Ok(())
    }

    /// Migration v2: add sync bookkeeping (`client_uuid`, `synced`, `updated_at`) to
    /// the four activity tables, backfill existing rows with fresh uuids, and add a
    /// partial index per table for cheap "what's pending" scans. See docs/11.
    ///
    /// `client_uuid` can't be added as `NOT NULL UNIQUE` in one ALTER on a populated
    /// table, so we add a nullable column, backfill, then enforce uniqueness via a
    /// unique index. SQLite keeps `synced`/`updated_at` `NOT NULL` because we supply
    /// a constant default that also applies to existing rows.
    fn migrate_2(conn: &Connection) -> Result<()> {
        const TABLES: [&str; 4] = [
            "activity_sample",
            "keystroke_bucket",
            "screenshot",
            "browser_visit",
        ];
        let now = now_secs();
        for table in TABLES {
            conn.execute_batch(&format!(
                "ALTER TABLE {table} ADD COLUMN client_uuid TEXT;
                 ALTER TABLE {table} ADD COLUMN synced INTEGER NOT NULL DEFAULT 0;
                 ALTER TABLE {table} ADD COLUMN updated_at INTEGER NOT NULL DEFAULT 0;"
            ))?;

            // Backfill: give every existing row a uuid and a sane updated_at.
            {
                let mut ids = Vec::new();
                {
                    let mut stmt =
                        conn.prepare(&format!("SELECT id FROM {table} WHERE client_uuid IS NULL"))?;
                    let rows = stmt.query_map([], |r| r.get::<_, i64>(0))?;
                    for id in rows {
                        ids.push(id?);
                    }
                }
                for id in ids {
                    conn.execute(
                        &format!(
                            "UPDATE {table} SET client_uuid = ?1, updated_at = ?2 WHERE id = ?3"
                        ),
                        params![new_uuid(), now, id],
                    )?;
                }
            }

            // Enforce the global key + the pending-scan index.
            conn.execute_batch(&format!(
                "CREATE UNIQUE INDEX idx_{table}_client_uuid ON {table}(client_uuid);
                 CREATE INDEX idx_{table}_pending ON {table}(id) WHERE synced = 0;"
            ))?;
        }
        Ok(())
    }

    // ---------- inserts ----------

    pub fn insert_activity_sample(&self, s: &ActivitySample) -> Result<i64> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "INSERT INTO activity_sample
               (ts, app_name, window_title, pid, duration_s, client_uuid, synced, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, 0, ?7)",
            params![
                s.ts,
                s.app_name,
                s.window_title,
                s.pid,
                s.duration_s,
                new_uuid(),
                now_secs()
            ],
        )?;
        Ok(conn.last_insert_rowid())
    }

    /// Add `count` keypresses to the bucket starting at `ts_bucket`. Upsert keeps
    /// flushes idempotent and accumulative. No keys/characters are ever stored.
    ///
    /// A re-count is a mutation, so it resets `synced = 0` and bumps `updated_at` —
    /// an already-synced bucket re-syncs with its new total (see docs/11).
    pub fn add_keystrokes(&self, ts_bucket: i64, count: i64) -> Result<()> {
        self.add_input(
            ts_bucket,
            &crate::platform::InputCounts {
                keys: count.max(0) as u64,
                ..Default::default()
            },
        )
    }

    /// Add one flush of input counts — keys, clicks, scrolls, pointer travel — to
    /// the bucket starting at `ts_bucket`. Same accumulate-and-reopen rule as
    /// `add_keystrokes`; only counts are stored, never keys or positions.
    pub fn add_input(&self, ts_bucket: i64, c: &crate::platform::InputCounts) -> Result<()> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "INSERT INTO keystroke_bucket
               (ts_bucket, count, clicks, scrolls, mouse_px, client_uuid, synced, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, 0, ?7)
             ON CONFLICT(ts_bucket) DO UPDATE SET
                 count = count + excluded.count,
                 clicks = clicks + excluded.clicks,
                 scrolls = scrolls + excluded.scrolls,
                 mouse_px = mouse_px + excluded.mouse_px,
                 synced = 0,
                 updated_at = excluded.updated_at",
            params![
                ts_bucket,
                c.keys as i64,
                c.clicks as i64,
                c.scrolls as i64,
                c.mouse_px as i64,
                new_uuid(),
                now_secs()
            ],
        )?;
        Ok(())
    }

    #[cfg_attr(not(test), allow(dead_code))]
    pub fn insert_screenshot(&self, s: &Screenshot) -> Result<i64> {
        self.insert_screenshot_tagged(s, None)
    }

    /// Insert a screenshot, optionally tagged with the web page it was taken for.
    pub fn insert_screenshot_tagged(&self, s: &Screenshot, page: Option<&PageTag>) -> Result<i64> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "INSERT INTO screenshot
               (ts, file_path, display_id, width, height, client_uuid, synced, updated_at,
                page_url, page_title)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, 0, ?7, ?8, ?9)",
            params![
                s.ts,
                s.file_path,
                s.display_id,
                s.width,
                s.height,
                new_uuid(),
                now_secs(),
                page.map(|p| p.url.as_str()),
                page.and_then(|p| p.title.as_deref()),
            ],
        )?;
        Ok(conn.last_insert_rowid())
    }

    /// Record a page visit, keyed on `client_uuid`. Upsert makes a resend
    /// idempotent: the extension writes each segment to a durable outbox and
    /// retries until the app confirms it, so a response lost in flight would
    /// otherwise land the same visit twice.
    ///
    /// A resend is a mutation, so it resets `synced = 0` and bumps `updated_at`
    /// — an already-synced visit re-syncs with its corrected duration, the same
    /// rule `add_keystrokes` follows (see docs/11).
    ///
    /// `client_uuid` must be a validated UUID or `None`: the backend rejects an
    /// entire sync batch when any key is malformed, so one bad value from the
    /// extension would block every other row queued on this device.
    pub fn insert_browser_visit(&self, v: &BrowserVisit, client_uuid: Option<&str>) -> Result<i64> {
        let conn = self.conn.lock().unwrap();
        let uuid = client_uuid.map(str::to_owned).unwrap_or_else(new_uuid);
        // RETURNING, not last_insert_rowid(): on the conflict path no insert
        // happens, so last_insert_rowid() would report an unrelated earlier row.
        let id = conn.query_row(
            "INSERT INTO browser_visit
               (ts, url, page_title, browser, duration_s, client_uuid, synced, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, 0, ?7)
             ON CONFLICT(client_uuid) DO UPDATE SET
                 ts = excluded.ts,
                 url = excluded.url,
                 page_title = excluded.page_title,
                 browser = excluded.browser,
                 duration_s = excluded.duration_s,
                 synced = 0,
                 updated_at = excluded.updated_at
             RETURNING id",
            params![
                v.ts,
                v.url,
                v.page_title,
                v.browser,
                v.duration_s,
                uuid,
                now_secs()
            ],
            |r| r.get(0),
        )?;
        Ok(id)
    }

    // ---------- queries (time-range; used by the UI in later tasks) ----------

    pub fn activity_between(&self, from_ts: i64, to_ts: i64) -> Result<Vec<ActivitySample>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT ts, app_name, window_title, pid, duration_s
             FROM activity_sample WHERE ts >= ?1 AND ts < ?2 ORDER BY ts",
        )?;
        let rows = stmt
            .query_map(params![from_ts, to_ts], |r| {
                Ok(ActivitySample {
                    ts: r.get(0)?,
                    app_name: r.get(1)?,
                    window_title: r.get(2)?,
                    pid: r.get(3)?,
                    duration_s: r.get(4)?,
                })
            })?
            .collect::<Result<Vec<_>>>()?;
        Ok(rows)
    }

    /// Keystroke buckets in `[from_ts, to_ts)` as `(ts_bucket, count)`.
    pub fn keystrokes_between(&self, from_ts: i64, to_ts: i64) -> Result<Vec<(i64, i64)>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT ts_bucket, count FROM keystroke_bucket
             WHERE ts_bucket >= ?1 AND ts_bucket < ?2 ORDER BY ts_bucket",
        )?;
        let rows = stmt
            .query_map(params![from_ts, to_ts], |r| Ok((r.get(0)?, r.get(1)?)))?
            .collect::<Result<Vec<_>>>()?;
        Ok(rows)
    }

    pub fn screenshots_between(&self, from_ts: i64, to_ts: i64) -> Result<Vec<Screenshot>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT ts, file_path, display_id, width, height FROM screenshot
             WHERE ts >= ?1 AND ts < ?2 ORDER BY ts",
        )?;
        let rows = stmt
            .query_map(params![from_ts, to_ts], |r| {
                Ok(Screenshot {
                    ts: r.get(0)?,
                    file_path: r.get(1)?,
                    display_id: r.get(2)?,
                    width: r.get(3)?,
                    height: r.get(4)?,
                })
            })?
            .collect::<Result<Vec<_>>>()?;
        Ok(rows)
    }

    /// Delete screenshot rows older than `cutoff_ts`, returning their file paths so
    /// the caller can remove the files. Used by the retention job (task 29).
    pub fn delete_screenshots_before(&self, cutoff_ts: i64) -> Result<Vec<String>> {
        let conn = self.conn.lock().unwrap();
        let mut paths = Vec::new();
        {
            let mut stmt = conn.prepare("SELECT file_path FROM screenshot WHERE ts < ?1")?;
            let rows = stmt.query_map(params![cutoff_ts], |r| r.get::<_, String>(0))?;
            for p in rows {
                paths.push(p?);
            }
        }
        conn.execute("DELETE FROM screenshot WHERE ts < ?1", params![cutoff_ts])?;
        Ok(paths)
    }

    pub fn browser_visits_between(&self, from_ts: i64, to_ts: i64) -> Result<Vec<BrowserVisit>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT ts, url, page_title, browser, duration_s FROM browser_visit
             WHERE ts >= ?1 AND ts < ?2 ORDER BY ts",
        )?;
        let rows = stmt
            .query_map(params![from_ts, to_ts], |r| {
                Ok(BrowserVisit {
                    ts: r.get(0)?,
                    url: r.get(1)?,
                    page_title: r.get(2)?,
                    browser: r.get(3)?,
                    duration_s: r.get(4)?,
                })
            })?
            .collect::<Result<Vec<_>>>()?;
        Ok(rows)
    }

    // ---------- sync helpers (synced = 0 → backend; task 53) ----------

    /// Pending activity rows (oldest first, capped at `limit`) for a sync batch.
    /// Record closed device-state intervals. Written in one transaction so a
    /// suspend (which closes one interval and opens another) never lands half in.
    pub fn insert_os_states(&self, rows: &[OsStateRow]) -> Result<usize> {
        if rows.is_empty() {
            return Ok(0);
        }
        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction()?;
        for row in rows {
            tx.execute(
                "INSERT INTO os_state (ts, state, duration_s, client_uuid, synced, updated_at)
                 VALUES (?1, ?2, ?3, ?4, 0, ?5)",
                params![row.ts, row.state, row.duration_s, new_uuid(), now_secs()],
            )?;
        }
        tx.commit()?;
        Ok(rows.len())
    }

    /// Record one display-context snapshot (ticket 166): one observation per
    /// monitor at `now`. A display still showing the same window extends its
    /// newest row (`displays::merge_decision`); anything else inserts a row, after
    /// cutting the previous one back to `now`. A display with no observation (only
    /// its desktop showing) has its newest row cut back to `now` too.
    ///
    /// An extended row goes back to `synced = 0` with a strictly larger
    /// `updated_at`, so `mark_display_synced` never marks an extension the
    /// backend has not seen.
    pub fn record_display_samples(
        &self,
        observations: &[crate::trackers::displays::DisplayObservation],
        now: i64,
    ) -> Result<()> {
        use crate::trackers::displays::{merge_decision, trim_to, LastRow, Merge, OBSERVATION_S};
        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction()?;
        let stamp = now_secs();
        let last_of = |tx: &rusqlite::Transaction, display: i64| -> Result<Option<LastRow>> {
            let mut stmt = tx.prepare(
                "SELECT id, ts, duration_s, is_primary, app_name, window_title
                 FROM display_sample WHERE display_index = ?1 ORDER BY ts DESC, id DESC LIMIT 1",
            )?;
            let mut rows = stmt.query_map(params![display], |r| {
                Ok(LastRow {
                    id: r.get(0)?,
                    ts: r.get(1)?,
                    duration_s: r.get(2)?,
                    is_primary: r.get::<_, i64>(3)? != 0,
                    app_name: r.get(4)?,
                    window_title: r.get(5)?,
                })
            })?;
            rows.next().transpose()
        };
        let set_duration = |tx: &rusqlite::Transaction, id: i64, duration: i64| -> Result<()> {
            tx.execute(
                "UPDATE display_sample SET duration_s = ?1, synced = 0,
                        updated_at = MAX(?2, updated_at + 1)
                 WHERE id = ?3",
                params![duration, stamp, id],
            )?;
            Ok(())
        };

        for obs in observations {
            let last = last_of(&tx, obs.display_index)?;
            match merge_decision(last.as_ref(), obs, now) {
                Merge::Extend { id, duration_s } => set_duration(&tx, id, duration_s)?,
                Merge::Insert { trim } => {
                    if let Some((id, duration)) = trim {
                        set_duration(&tx, id, duration)?;
                    }
                    tx.execute(
                        "INSERT INTO display_sample
                           (ts, duration_s, display_index, is_primary, app_name, window_title,
                            client_uuid, synced, updated_at)
                         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 0, ?8)",
                        params![
                            now,
                            OBSERVATION_S,
                            obs.display_index,
                            obs.is_primary as i64,
                            obs.app_name,
                            obs.window_title,
                            new_uuid(),
                            stamp
                        ],
                    )?;
                }
            }
        }

        // Displays that showed nothing this time: their last window is gone.
        let shown: Vec<i64> = observations.iter().map(|o| o.display_index).collect();
        let open: Vec<i64> = {
            let mut stmt = tx.prepare(
                "SELECT DISTINCT display_index FROM display_sample WHERE ts + duration_s > ?1",
            )?;
            let rows = stmt.query_map(params![now], |r| r.get::<_, i64>(0))?;
            rows.collect::<Result<Vec<_>>>()?
        };
        for display in open.into_iter().filter(|d| !shown.contains(d)) {
            if let Some((id, duration)) = last_of(&tx, display)?.as_ref().and_then(|l| trim_to(l, now)) {
                set_duration(&tx, id, duration)?;
            }
        }
        tx.commit()
    }

    /// Display rows in `[from_ts, to_ts)`, oldest first.
    #[cfg_attr(not(test), allow(dead_code))]
    pub fn display_samples_between(&self, from_ts: i64, to_ts: i64) -> Result<Vec<PendingDisplay>> {
        self.display_rows("ts >= ?1 AND ts < ?2 ORDER BY ts, display_index, id", params![from_ts, to_ts])
    }

    /// Pending display rows (oldest first, capped at `limit`) for a sync batch.
    pub fn pending_display_samples(&self, limit: i64) -> Result<Vec<PendingDisplay>> {
        self.display_rows("synced = 0 ORDER BY id LIMIT ?1", params![limit])
    }

    fn display_rows(&self, filter: &str, args: &[&dyn rusqlite::ToSql]) -> Result<Vec<PendingDisplay>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(&format!(
            "SELECT client_uuid, ts, duration_s, display_index, is_primary, app_name,
                    window_title, updated_at
             FROM display_sample WHERE {filter}"
        ))?;
        let rows = stmt
            .query_map(args, |r| {
                Ok(PendingDisplay {
                    client_uuid: r.get(0)?,
                    ts: r.get(1)?,
                    duration_s: r.get(2)?,
                    display_index: r.get(3)?,
                    is_primary: r.get::<_, i64>(4)? != 0,
                    app_name: r.get(5)?,
                    window_title: r.get(6)?,
                    updated_at: r.get(7)?,
                })
            })?
            .collect::<Result<Vec<_>>>()?;
        Ok(rows)
    }

    /// Mark display rows synced, but only at the revision that was sent: a row
    /// extended after the batch was read keeps `synced = 0` and goes again.
    pub fn mark_display_synced(&self, sent: &[(String, i64)]) -> Result<()> {
        if sent.is_empty() {
            return Ok(());
        }
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "UPDATE display_sample SET synced = 1 WHERE client_uuid = ?1 AND updated_at <= ?2",
        )?;
        for (uuid, updated_at) in sent {
            stmt.execute(params![uuid, updated_at])?;
        }
        Ok(())
    }

    /// Record the work processes that used the CPU during [start, end) (ticket 168).
    /// The same (kind, process) right after its newest row extends that row
    /// (`background::merge_decision`); anything else inserts a row. An extended row
    /// goes back to `synced = 0` with a strictly larger `updated_at`, so
    /// `mark_background_synced` never marks an extension the backend has not seen.
    pub fn record_background_samples(
        &self,
        observations: &[crate::trackers::background::BackgroundObservation],
        start: i64,
        end: i64,
    ) -> Result<()> {
        use crate::trackers::background::{merge_decision, LastRow, Merge};
        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction()?;
        let stamp = now_secs();
        for obs in observations {
            let last = {
                let mut stmt = tx.prepare(
                    "SELECT id, ts, duration_s, cpu_pct FROM background_sample
                     WHERE kind = ?1 AND process = ?2 ORDER BY ts DESC, id DESC LIMIT 1",
                )?;
                let mut rows = stmt.query_map(params![obs.kind.as_str(), obs.process], |r| {
                    Ok(LastRow {
                        id: r.get(0)?,
                        ts: r.get(1)?,
                        duration_s: r.get(2)?,
                        cpu_pct: r.get(3)?,
                    })
                })?;
                rows.next().transpose()?
            };
            match merge_decision(last.as_ref(), start, end, obs.cpu_pct as f64) {
                Merge::Extend {
                    id,
                    duration_s,
                    cpu_pct,
                } => {
                    tx.execute(
                        "UPDATE background_sample SET duration_s = ?1, cpu_pct = ?2, synced = 0,
                                updated_at = MAX(?3, updated_at + 1)
                         WHERE id = ?4",
                        params![duration_s, cpu_pct, stamp, id],
                    )?;
                }
                Merge::Insert => {
                    tx.execute(
                        "INSERT INTO background_sample
                           (ts, duration_s, kind, process, cpu_pct, client_uuid, synced, updated_at)
                         VALUES (?1, ?2, ?3, ?4, ?5, ?6, 0, ?7)",
                        params![
                            start,
                            (end - start).max(1),
                            obs.kind.as_str(),
                            obs.process,
                            obs.cpu_pct as f64,
                            new_uuid(),
                            stamp
                        ],
                    )?;
                }
            }
        }
        tx.commit()
    }

    /// Background rows in `[from_ts, to_ts)`, oldest first.
    #[cfg_attr(not(test), allow(dead_code))]
    pub fn background_samples_between(&self, from_ts: i64, to_ts: i64) -> Result<Vec<PendingBackground>> {
        self.background_rows("ts >= ?1 AND ts < ?2 ORDER BY ts, kind, process, id", params![from_ts, to_ts])
    }

    /// Pending background rows (oldest first, capped at `limit`) for a sync batch.
    pub fn pending_background_samples(&self, limit: i64) -> Result<Vec<PendingBackground>> {
        self.background_rows("synced = 0 ORDER BY id LIMIT ?1", params![limit])
    }

    fn background_rows(&self, filter: &str, args: &[&dyn rusqlite::ToSql]) -> Result<Vec<PendingBackground>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(&format!(
            "SELECT client_uuid, ts, duration_s, kind, process, cpu_pct, updated_at
             FROM background_sample WHERE {filter}"
        ))?;
        let rows = stmt
            .query_map(args, |r| {
                Ok(PendingBackground {
                    client_uuid: r.get(0)?,
                    ts: r.get(1)?,
                    duration_s: r.get(2)?,
                    kind: r.get(3)?,
                    process: r.get(4)?,
                    cpu_pct: r.get(5)?,
                    updated_at: r.get(6)?,
                })
            })?
            .collect::<Result<Vec<_>>>()?;
        Ok(rows)
    }

    /// Mark background rows synced, only at the revision that was sent.
    pub fn mark_background_synced(&self, sent: &[(String, i64)]) -> Result<()> {
        if sent.is_empty() {
            return Ok(());
        }
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "UPDATE background_sample SET synced = 1 WHERE client_uuid = ?1 AND updated_at <= ?2",
        )?;
        for (uuid, updated_at) in sent {
            stmt.execute(params![uuid, updated_at])?;
        }
        Ok(())
    }

    /// Seconds spent `(active, idle)` inside `[from_ts, to_ts)`. Intervals that
    /// straddle an edge count only for the part inside, as on the dashboard.
    ///
    /// `open` is the interval still being measured. It counts only past the end of
    /// the last stored one, so an interval that was just written is not counted twice.
    pub fn os_state_totals(
        &self,
        from_ts: i64,
        to_ts: i64,
        open: Option<OpenInterval>,
    ) -> Result<(i64, i64)> {
        let conn = self.conn.lock().unwrap();
        let (active, idle, stored_until): (i64, i64, i64) = conn.query_row(
            "SELECT COALESCE(SUM(CASE WHEN state = 'active' THEN d END), 0),
                    COALESCE(SUM(CASE WHEN state = 'idle' THEN d END), 0),
                    COALESCE(MAX(e), ?1)
             FROM (SELECT state, ts + duration_s AS e,
                          MIN(ts + duration_s, ?2) - MAX(ts, ?1) AS d
                   FROM os_state WHERE ts < ?2 AND ts + duration_s > ?1)",
            params![from_ts, to_ts],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )?;
        let (open_active, open_idle) =
            open.map_or((0, 0), |o| o.totals(from_ts.max(stored_until), to_ts));
        Ok((active + open_active, idle + open_idle))
    }

    /// Active seconds in each hour of `[from_ts, to_ts)`; the last hour is the one
    /// still running. Adds up to the active half of [`Self::os_state_totals`].
    pub fn active_by_hour(
        &self,
        from_ts: i64,
        to_ts: i64,
        open: Option<OpenInterval>,
    ) -> Result<Vec<i64>> {
        use crate::trackers::os_state::OsState;
        const HOUR: i64 = 3600;
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare_cached(
            "SELECT state = 'active', ts, ts + duration_s
             FROM os_state WHERE ts < ?2 AND ts + duration_s > ?1",
        )?;
        let mut spans = stmt
            .query_map(params![from_ts, to_ts], |r| {
                Ok((r.get(0)?, r.get(1)?, r.get(2)?))
            })?
            .collect::<Result<Vec<(bool, i64, i64)>>>()?;
        if let Some(o) = open {
            let stored_until = spans.iter().map(|s| s.2).max().unwrap_or(from_ts);
            spans.push((
                o.state == OsState::Active,
                o.start_ts.max(stored_until),
                o.end_ts,
            ));
        }
        let hours = ((to_ts - from_ts).max(0) + HOUR - 1) / HOUR;
        Ok((0..hours)
            .map(|h| {
                let start = from_ts + h * HOUR;
                let end = (start + HOUR).min(to_ts);
                spans
                    .iter()
                    .filter(|(active, ..)| *active)
                    .map(|(_, s, e)| ((*e).min(end) - (*s).max(start)).max(0))
                    .sum()
            })
            .collect())
    }

    pub fn pending_os_states(&self, limit: i64) -> Result<Vec<PendingOsState>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT client_uuid, ts, state, duration_s, updated_at
             FROM os_state WHERE synced = 0 ORDER BY id LIMIT ?1",
        )?;
        let rows = stmt
            .query_map(params![limit], |r| {
                Ok(PendingOsState {
                    client_uuid: r.get(0)?,
                    ts: r.get(1)?,
                    state: r.get(2)?,
                    duration_s: r.get(3)?,
                    updated_at: r.get(4)?,
                })
            })?
            .collect::<Result<Vec<_>>>()?;
        Ok(rows)
    }

    pub fn pending_activity(&self, limit: i64) -> Result<Vec<PendingActivity>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT client_uuid, ts, app_name, window_title, pid, duration_s, updated_at
             FROM activity_sample WHERE synced = 0 ORDER BY id LIMIT ?1",
        )?;
        let rows = stmt
            .query_map(params![limit], |r| {
                Ok(PendingActivity {
                    client_uuid: r.get(0)?,
                    ts: r.get(1)?,
                    app_name: r.get(2)?,
                    window_title: r.get(3)?,
                    pid: r.get(4)?,
                    duration_s: r.get(5)?,
                    updated_at: r.get(6)?,
                })
            })?
            .collect::<Result<Vec<_>>>()?;
        Ok(rows)
    }

    /// Pending keystroke buckets (oldest first, capped at `limit`).
    pub fn pending_keystrokes(&self, limit: i64) -> Result<Vec<PendingKeystroke>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT client_uuid, ts_bucket, count, clicks, scrolls, mouse_px, updated_at
             FROM keystroke_bucket WHERE synced = 0 ORDER BY id LIMIT ?1",
        )?;
        let rows = stmt
            .query_map(params![limit], |r| {
                Ok(PendingKeystroke {
                    client_uuid: r.get(0)?,
                    ts_bucket: r.get(1)?,
                    count: r.get(2)?,
                    clicks: r.get(3)?,
                    scrolls: r.get(4)?,
                    mouse_px: r.get(5)?,
                    updated_at: r.get(6)?,
                })
            })?
            .collect::<Result<Vec<_>>>()?;
        Ok(rows)
    }

    /// Pending browser visits (oldest first, capped at `limit`).
    pub fn pending_browser(&self, limit: i64) -> Result<Vec<PendingBrowser>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT client_uuid, ts, url, page_title, browser, duration_s, updated_at
             FROM browser_visit WHERE synced = 0 ORDER BY id LIMIT ?1",
        )?;
        let rows = stmt
            .query_map(params![limit], |r| {
                Ok(PendingBrowser {
                    client_uuid: r.get(0)?,
                    ts: r.get(1)?,
                    url: r.get(2)?,
                    page_title: r.get(3)?,
                    browser: r.get(4)?,
                    duration_s: r.get(5)?,
                    updated_at: r.get(6)?,
                })
            })?
            .collect::<Result<Vec<_>>>()?;
        Ok(rows)
    }

    /// Pending screenshots (oldest first, capped at `limit`). Uploaded one-by-one as
    /// multipart, so the worker can iterate this list.
    pub fn pending_screenshots(&self, limit: i64) -> Result<Vec<PendingScreenshot>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT client_uuid, ts, file_path, display_id, width, height, updated_at,
                    page_url, page_title
             FROM screenshot WHERE synced = 0 ORDER BY id LIMIT ?1",
        )?;
        let rows = stmt
            .query_map(params![limit], |r| {
                Ok(PendingScreenshot {
                    client_uuid: r.get(0)?,
                    ts: r.get(1)?,
                    file_path: r.get(2)?,
                    display_id: r.get(3)?,
                    width: r.get(4)?,
                    height: r.get(5)?,
                    updated_at: r.get(6)?,
                    page: r.get::<_, Option<String>>(7)?.map(|url| PageTag {
                        url,
                        title: r.get(8).ok().flatten(),
                    }),
                })
            })?
            .collect::<Result<Vec<_>>>()?;
        Ok(rows)
    }

    /// Pending screenshots captured at or after `since`. Live preview uses this
    /// so a large offline backlog cannot delay the frame the owner just asked
    /// for; the regular sync worker still uploads the backlog independently.
    pub fn pending_screenshots_since(
        &self,
        since: i64,
        limit: i64,
    ) -> Result<Vec<PendingScreenshot>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT client_uuid, ts, file_path, display_id, width, height, updated_at,
                    page_url, page_title
             FROM screenshot
             WHERE synced = 0 AND ts >= ?1
             ORDER BY id LIMIT ?2",
        )?;
        let rows = stmt
            .query_map(params![since, limit], |r| {
                Ok(PendingScreenshot {
                    client_uuid: r.get(0)?,
                    ts: r.get(1)?,
                    file_path: r.get(2)?,
                    display_id: r.get(3)?,
                    width: r.get(4)?,
                    height: r.get(5)?,
                    updated_at: r.get(6)?,
                    page: r.get::<_, Option<String>>(7)?.map(|url| PageTag {
                        url,
                        title: r.get(8).ok().flatten(),
                    }),
                })
            })?
            .collect::<Result<Vec<_>>>()?;
        Ok(rows)
    }

    /// Mark the given rows in `table` as synced (`synced = 1`) by `client_uuid`.
    /// Idempotent: re-marking an already-synced row is a harmless no-op.
    pub fn mark_synced(&self, table: SyncTable, client_uuids: &[String]) -> Result<()> {
        if client_uuids.is_empty() {
            return Ok(());
        }
        let conn = self.conn.lock().unwrap();
        let sql = format!(
            "UPDATE {} SET synced = 1 WHERE client_uuid = ?1",
            table.name()
        );
        let mut stmt = conn.prepare(&sql)?;
        for uuid in client_uuids {
            stmt.execute(params![uuid])?;
        }
        Ok(())
    }

    /// Total pending (unsynced) rows across all four tables — drives the sync
    /// status indicator (task 53).
    pub fn pending_count(&self) -> Result<i64> {
        let conn = self.conn.lock().unwrap();
        let mut total = 0i64;
        for t in [
            "activity_sample",
            "keystroke_bucket",
            "screenshot",
            "browser_visit",
            "os_state",
        ] {
            let n: i64 = conn.query_row(
                &format!("SELECT COUNT(*) FROM {t} WHERE synced = 0"),
                [],
                |r| r.get(0),
            )?;
            total += n;
        }
        Ok(total)
    }
}

/// The four syncable tables — used by [`Db::mark_synced`] to pick the target.
#[derive(Debug, Clone, Copy)]
pub enum SyncTable {
    Activity,
    Keystroke,
    Browser,
    Screenshot,
    OsState,
}

impl SyncTable {
    fn name(self) -> &'static str {
        match self {
            SyncTable::Activity => "activity_sample",
            SyncTable::Keystroke => "keystroke_bucket",
            SyncTable::Browser => "browser_visit",
            SyncTable::Screenshot => "screenshot",
            SyncTable::OsState => "os_state",
        }
    }
}

const MIGRATION_1: &str = r#"
CREATE TABLE activity_sample (
    id            INTEGER PRIMARY KEY,
    ts            INTEGER NOT NULL,
    app_name      TEXT    NOT NULL,
    window_title  TEXT,
    pid           INTEGER,
    duration_s    INTEGER NOT NULL
);
CREATE INDEX idx_activity_ts ON activity_sample(ts);

CREATE TABLE keystroke_bucket (
    id         INTEGER PRIMARY KEY,
    ts_bucket  INTEGER NOT NULL,
    count      INTEGER NOT NULL
);
CREATE UNIQUE INDEX idx_keystroke_bucket ON keystroke_bucket(ts_bucket);

CREATE TABLE screenshot (
    id          INTEGER PRIMARY KEY,
    ts          INTEGER NOT NULL,
    file_path   TEXT    NOT NULL,
    display_id  INTEGER,
    width       INTEGER,
    height      INTEGER
);
CREATE INDEX idx_screenshot_ts ON screenshot(ts);

CREATE TABLE browser_visit (
    id          INTEGER PRIMARY KEY,
    ts          INTEGER NOT NULL,
    url         TEXT    NOT NULL,
    page_title  TEXT,
    browser     TEXT,
    duration_s  INTEGER NOT NULL
);
CREATE INDEX idx_browser_visit_ts ON browser_visit(ts);
"#;

/// Migration v3: the device-state timeline (audit finding P0-2). Created with
/// its sync bookkeeping already in place, unlike the four v1 tables which had it
/// bolted on by `migrate_2`.
const MIGRATION_3: &str = r#"
CREATE TABLE os_state (
    id          INTEGER PRIMARY KEY,
    ts          INTEGER NOT NULL,
    state       TEXT    NOT NULL,
    duration_s  INTEGER NOT NULL,
    client_uuid TEXT    NOT NULL,
    synced      INTEGER NOT NULL DEFAULT 0,
    updated_at  INTEGER NOT NULL
);
CREATE INDEX idx_os_state_ts ON os_state(ts);
CREATE UNIQUE INDEX idx_os_state_client_uuid ON os_state(client_uuid);
CREATE INDEX idx_os_state_pending ON os_state(id) WHERE synced = 0;
"#;

/// Migration v4: mouse counts next to the keystroke count in each minute bucket.
/// Defaults of 0 keep every existing row valid — they predate mouse counting.
const MIGRATION_4: &str = r#"
ALTER TABLE keystroke_bucket ADD COLUMN clicks   INTEGER NOT NULL DEFAULT 0;
ALTER TABLE keystroke_bucket ADD COLUMN scrolls  INTEGER NOT NULL DEFAULT 0;
ALTER TABLE keystroke_bucket ADD COLUMN mouse_px INTEGER NOT NULL DEFAULT 0;
"#;

/// Migration v5: a screenshot taken when a new web page opened carries that
/// page (ticket 156). NULL page_url = an ordinary interval screenshot.
const MIGRATION_5: &str = r#"
ALTER TABLE screenshot ADD COLUMN page_url   TEXT;
ALTER TABLE screenshot ADD COLUMN page_title TEXT;
"#;

/// Migration v6: the display-context timeline (ticket 166): what each monitor
/// showed, merged into stretches. Created with its sync bookkeeping in place.
const MIGRATION_6: &str = r#"
CREATE TABLE display_sample (
    id            INTEGER PRIMARY KEY,
    ts            INTEGER NOT NULL,
    duration_s    INTEGER NOT NULL,
    display_index INTEGER NOT NULL,
    is_primary    INTEGER NOT NULL DEFAULT 0,
    app_name      TEXT    NOT NULL,
    window_title  TEXT,
    client_uuid   TEXT    NOT NULL,
    synced        INTEGER NOT NULL DEFAULT 0,
    updated_at    INTEGER NOT NULL
);
CREATE INDEX idx_display_sample_ts ON display_sample(ts);
CREATE INDEX idx_display_sample_display ON display_sample(display_index, ts);
CREATE UNIQUE INDEX idx_display_sample_client_uuid ON display_sample(client_uuid);
CREATE INDEX idx_display_sample_pending ON display_sample(id) WHERE synced = 0;
"#;

/// Migration v7: the background-work timeline (ticket 168): known work processes
/// that used the CPU, merged into stretches per (kind, process). No pid, path or
/// command line is stored.
const MIGRATION_7: &str = r#"
CREATE TABLE background_sample (
    id          INTEGER PRIMARY KEY,
    ts          INTEGER NOT NULL,
    duration_s  INTEGER NOT NULL,
    kind        TEXT    NOT NULL,
    process     TEXT    NOT NULL,
    cpu_pct     REAL    NOT NULL DEFAULT 0,
    client_uuid TEXT    NOT NULL,
    synced      INTEGER NOT NULL DEFAULT 0,
    updated_at  INTEGER NOT NULL
);
CREATE INDEX idx_background_sample_ts ON background_sample(ts);
CREATE INDEX idx_background_sample_process ON background_sample(kind, process, ts);
CREATE UNIQUE INDEX idx_background_sample_client_uuid ON background_sample(client_uuid);
CREATE INDEX idx_background_sample_pending ON background_sample(id) WHERE synced = 0;
"#;

#[cfg(test)]
mod tests {
    use super::*;

    fn db() -> Db {
        Db::open_in_memory().expect("open in-memory db")
    }

    // ---------- background work (ticket 168) ----------

    fn working(kind: crate::trackers::background::Kind, process: &'static str, cpu: f32)
        -> crate::trackers::background::BackgroundObservation {
        crate::trackers::background::BackgroundObservation { kind, process, cpu_pct: cpu }
    }

    #[test]
    fn background_samples_merge_per_process_and_split_on_gaps() {
        use crate::trackers::background::Kind;
        let db = db();
        let claude = working(Kind::AiAgent, "Claude Code", 10.0);
        let cargo = working(Kind::Dev, "Rust build", 90.0);
        db.record_background_samples(&[claude.clone(), cargo.clone()], 1000, 1030).unwrap();
        db.record_background_samples(&[working(Kind::AiAgent, "Claude Code", 20.0)], 1030, 1060).unwrap();
        // Cargo stopped for an interval, then built again: a new stretch.
        db.record_background_samples(&[claude, cargo], 1090, 1120).unwrap();

        let rows = db.background_samples_between(0, 10_000).unwrap();
        let view: Vec<_> = rows
            .iter()
            .map(|r| (r.kind.as_str(), r.process.as_str(), r.ts, r.duration_s, r.cpu_pct))
            .collect();
        assert_eq!(
            view,
            vec![
                ("ai_agent", "Claude Code", 1000, 60, 15.0),
                ("dev", "Rust build", 1000, 30, 90.0),
                ("ai_agent", "Claude Code", 1090, 30, 10.0),
                ("dev", "Rust build", 1090, 30, 90.0),
            ]
        );
    }

    #[test]
    fn an_extended_background_row_resyncs_and_a_stale_ack_does_not_hide_it() {
        use crate::trackers::background::Kind;
        let db = db();
        db.record_background_samples(&[working(Kind::Call, "Zoom call", 30.0)], 1000, 1030).unwrap();
        let sent = db.pending_background_samples(100).unwrap();
        assert_eq!(sent.len(), 1);
        db.record_background_samples(&[working(Kind::Call, "Zoom call", 30.0)], 1030, 1060).unwrap();
        let acks: Vec<_> = sent.iter().map(|r| (r.client_uuid.clone(), r.updated_at)).collect();
        db.mark_background_synced(&acks).unwrap();
        let pending = db.pending_background_samples(100).unwrap();
        assert_eq!(pending.len(), 1);
        assert_eq!(pending[0].duration_s, 60);
        let acks: Vec<_> = pending.iter().map(|r| (r.client_uuid.clone(), r.updated_at)).collect();
        db.mark_background_synced(&acks).unwrap();
        assert!(db.pending_background_samples(100).unwrap().is_empty());
    }

    // ---------- display context (ticket 166) ----------

    fn shown(index: i64, app: &str, title: Option<&str>) -> crate::trackers::displays::DisplayObservation {
        crate::trackers::displays::DisplayObservation {
            display_index: index,
            is_primary: index == 0,
            app_name: app.into(),
            window_title: title.map(Into::into),
        }
    }

    #[test]
    fn display_samples_merge_identical_windows_and_split_on_change() {
        let db = db();
        let zoom = shown(1, "zoom.us", Some("Zoom Meeting"));
        let code = shown(0, "Code", Some("api.rs"));
        db.record_display_samples(&[code.clone(), zoom.clone()], 1000).unwrap();
        db.record_display_samples(&[code.clone(), zoom.clone()], 1060).unwrap();
        db.record_display_samples(&[code.clone(), zoom], 1120).unwrap();
        // Screen 2 switches to Claude 30 s later (the idle-moment sample).
        db.record_display_samples(&[code, shown(1, "Claude", None)], 1150).unwrap();

        let rows = db.display_samples_between(0, 10_000).unwrap();
        let view: Vec<_> = rows
            .iter()
            .map(|r| (r.display_index, r.app_name.as_str(), r.ts, r.duration_s))
            .collect();
        assert_eq!(
            view,
            vec![
                (0, "Code", 1000, 210),     // 1150 - 1000 + 60
                (1, "zoom.us", 1000, 150),  // cut back to the change at 1150
                (1, "Claude", 1150, 60),
            ]
        );
        assert!(rows[0].is_primary && !rows[1].is_primary);
    }

    #[test]
    fn a_display_showing_only_its_desktop_ends_its_row() {
        let db = db();
        db.record_display_samples(&[shown(0, "Code", None), shown(1, "VLC", Some("Lesson 3"))], 1000)
            .unwrap();
        db.record_display_samples(&[shown(0, "Code", None)], 1020).unwrap();
        let rows = db.display_samples_between(0, 10_000).unwrap();
        let vlc = rows.iter().find(|r| r.app_name == "VLC").unwrap();
        assert_eq!(vlc.duration_s, 20);
    }

    #[test]
    fn an_extended_display_row_resyncs_and_a_stale_ack_does_not_hide_it() {
        let db = db();
        db.record_display_samples(&[shown(1, "Zoom", None)], 1000).unwrap();
        let sent = db.pending_display_samples(100).unwrap();
        assert_eq!(sent.len(), 1);
        // The row grows after the batch was read...
        db.record_display_samples(&[shown(1, "Zoom", None)], 1060).unwrap();
        // ...so the ack for the old revision leaves it pending.
        let acks: Vec<_> = sent.iter().map(|r| (r.client_uuid.clone(), r.updated_at)).collect();
        db.mark_display_synced(&acks).unwrap();
        let pending = db.pending_display_samples(100).unwrap();
        assert_eq!(pending.len(), 1);
        assert_eq!(pending[0].duration_s, 120);
        let acks: Vec<_> = pending.iter().map(|r| (r.client_uuid.clone(), r.updated_at)).collect();
        db.mark_display_synced(&acks).unwrap();
        assert!(db.pending_display_samples(100).unwrap().is_empty());
    }

    fn visit(url: &str, duration_s: i64) -> BrowserVisit {
        BrowserVisit {
            ts: 100,
            url: url.into(),
            page_title: Some("T".into()),
            browser: Some("chrome".into()),
            duration_s,
        }
    }

    // The extension retries from a durable outbox until the app confirms a
    // visit, so a response lost in flight replays the same segment. Without the
    // upsert that landed a second row and double-counted the time.
    #[test]
    fn browser_visit_resend_updates_instead_of_duplicating() {
        let db = db();
        let key = "11111111-2222-3333-4444-555555555555";

        let first = db
            .insert_browser_visit(&visit("https://github.com", 60), Some(key))
            .unwrap();
        let second = db
            .insert_browser_visit(&visit("https://github.com", 95), Some(key))
            .unwrap();

        assert_eq!(first, second, "resend should update the same row");
        let rows = db.browser_visits_between(0, 1000).unwrap();
        assert_eq!(rows.len(), 1, "resend created a duplicate row");
        assert_eq!(rows[0].duration_s, 95, "the corrected duration should win");
    }

    // A visit whose duration changed must go back to the backend, or the server
    // keeps the stale value forever. Same rule add_keystrokes follows.
    #[test]
    fn browser_visit_resend_reopens_for_sync() {
        let db = db();
        let key = "11111111-2222-3333-4444-555555555555";
        db.insert_browser_visit(&visit("https://github.com", 60), Some(key))
            .unwrap();
        db.mark_synced(SyncTable::Browser, &[key.to_string()])
            .unwrap();
        assert!(db.pending_browser(10).unwrap().is_empty());

        db.insert_browser_visit(&visit("https://github.com", 95), Some(key))
            .unwrap();

        let pending = db.pending_browser(10).unwrap();
        assert_eq!(pending.len(), 1, "an updated visit must re-sync");
        assert_eq!(pending[0].duration_s, 95);
    }

    #[test]
    fn browser_visits_without_a_key_stay_distinct() {
        let db = db();

        db.insert_browser_visit(&visit("https://github.com", 60), None)
            .unwrap();
        db.insert_browser_visit(&visit("https://github.com", 60), None)
            .unwrap();

        assert_eq!(db.browser_visits_between(0, 1000).unwrap().len(), 2);
    }

    #[test]
    fn browser_visits_with_different_keys_stay_distinct() {
        let db = db();

        db.insert_browser_visit(
            &visit("https://a.com", 10),
            Some("11111111-2222-3333-4444-555555555555"),
        )
        .unwrap();
        db.insert_browser_visit(
            &visit("https://b.com", 20),
            Some("66666666-7777-8888-9999-000000000000"),
        )
        .unwrap();

        assert_eq!(db.browser_visits_between(0, 1000).unwrap().len(), 2);
    }

    #[test]
    fn migrations_set_version() {
        let db = db();
        let conn = db.conn.lock().unwrap();
        let v: i64 = conn
            .pragma_query_value(None, "user_version", |r| r.get(0))
            .unwrap();
        assert_eq!(v, SCHEMA_VERSION);
    }

    #[test]
    fn activity_round_trip() {
        let db = db();
        db.insert_activity_sample(&ActivitySample {
            ts: 1000,
            app_name: "VS Code".into(),
            window_title: Some("lib.rs".into()),
            pid: Some(42),
            duration_s: 120,
        })
        .unwrap();
        let rows = db.activity_between(0, 2000).unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].app_name, "VS Code");
        assert_eq!(rows[0].duration_s, 120);
    }

    #[test]
    fn keystroke_bucket_upserts() {
        let db = db();
        db.add_keystrokes(60, 10).unwrap();
        db.add_keystrokes(60, 5).unwrap();
        db.add_keystrokes(120, 3).unwrap();
        let rows = db.keystrokes_between(0, 1000).unwrap();
        assert_eq!(rows, vec![(60, 15), (120, 3)]);
    }

    #[test]
    fn screenshot_and_browser_round_trip() {
        let db = db();
        db.insert_screenshot(&Screenshot {
            ts: 500,
            file_path: "/tmp/a.png".into(),
            display_id: Some(1),
            width: Some(2560),
            height: Some(1440),
        })
        .unwrap();
        db.insert_browser_visit(
            &BrowserVisit {
                ts: 600,
                url: "https://github.com".into(),
                page_title: Some("GitHub".into()),
                browser: Some("chrome".into()),
                duration_s: 42,
            },
            None,
        )
        .unwrap();
        assert_eq!(db.screenshots_between(0, 1000).unwrap().len(), 1);
        let visits = db.browser_visits_between(0, 1000).unwrap();
        assert_eq!(visits[0].url, "https://github.com");
    }

    #[test]
    fn page_shot_carries_its_page_through_the_outbox() {
        let db = db();
        let shot = |ts| Screenshot {
            ts,
            file_path: format!("/tmp/{ts}.webp"),
            display_id: None,
            width: Some(10),
            height: Some(10),
        };
        db.insert_screenshot(&shot(100)).unwrap();
        let page = PageTag {
            url: "https://example.com/a".into(),
            title: Some("A".into()),
        };
        db.insert_screenshot_tagged(&shot(200), Some(&page)).unwrap();
        let pending = db.pending_screenshots(10).unwrap();
        assert_eq!(pending[0].page, None);
        assert_eq!(pending[1].page.as_ref(), Some(&page));
    }

    #[test]
    fn pending_screenshots_since_skips_an_offline_backlog() {
        let db = db();
        for ts in [100, 200, 500] {
            db.insert_screenshot(&Screenshot {
                ts,
                file_path: format!("/tmp/{ts}.webp"),
                display_id: Some(0),
                width: Some(10),
                height: Some(10),
            })
            .unwrap();
        }
        let pending = db.pending_screenshots_since(500, 8).unwrap();
        assert_eq!(pending.len(), 1);
        assert_eq!(pending[0].ts, 500);
    }

    #[test]
    fn delete_screenshots_before_prunes_and_returns_paths() {
        let db = db();
        for ts in [100, 200, 5000] {
            db.insert_screenshot(&Screenshot {
                ts,
                file_path: format!("/tmp/{ts}.png"),
                display_id: Some(0),
                width: Some(10),
                height: Some(10),
            })
            .unwrap();
        }
        // Cut off at 1000 — the two old shots go, the new one stays.
        let removed = db.delete_screenshots_before(1000).unwrap();
        assert_eq!(removed.len(), 2);
        assert!(removed.contains(&"/tmp/100.png".to_string()));
        assert_eq!(db.screenshots_between(0, 100000).unwrap().len(), 1);
    }

    // ---------- migration v2 / sync bookkeeping ----------

    #[test]
    fn migration_v2_backfills_uuids_without_data_loss() {
        // Build a v1 DB by hand, insert rows, then run the v2 migration over it.
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(MIGRATION_1).unwrap();
        conn.execute(
            "INSERT INTO activity_sample (ts, app_name, duration_s) VALUES (1, 'Old', 5)",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO keystroke_bucket (ts_bucket, count) VALUES (60, 9)",
            [],
        )
        .unwrap();
        conn.pragma_update(None, "user_version", 1i64).unwrap();

        // from_conn re-runs migrate(), which now applies v2.
        let db = Db::from_conn(conn).unwrap();

        // Data survived and every old row got a non-empty uuid + synced = 0.
        let pend = db.pending_activity(100).unwrap();
        assert_eq!(pend.len(), 1);
        assert_eq!(pend[0].app_name, "Old");
        assert!(!pend[0].client_uuid.is_empty());

        let keys = db.pending_keystrokes(100).unwrap();
        assert_eq!(keys.len(), 1);
        assert_eq!(keys[0].count, 9);
        assert!(!keys[0].client_uuid.is_empty());

        // Two distinct uuids were backfilled.
        assert_ne!(pend[0].client_uuid, keys[0].client_uuid);
    }

    #[test]
    fn new_inserts_get_uuid_and_pending() {
        let db = db();
        db.insert_activity_sample(&ActivitySample {
            ts: 1,
            app_name: "Code".into(),
            window_title: None,
            pid: None,
            duration_s: 3,
        })
        .unwrap();
        let pend = db.pending_activity(100).unwrap();
        assert_eq!(pend.len(), 1);
        assert!(!pend[0].client_uuid.is_empty());
        assert!(pend[0].updated_at > 0);
        assert_eq!(db.pending_count().unwrap(), 1);
    }

    #[test]
    fn mark_synced_clears_pending() {
        let db = db();
        db.insert_browser_visit(
            &BrowserVisit {
                ts: 1,
                url: "https://x.com".into(),
                page_title: None,
                browser: None,
                duration_s: 1,
            },
            None,
        )
        .unwrap();
        let pend = db.pending_browser(100).unwrap();
        assert_eq!(pend.len(), 1);
        db.mark_synced(SyncTable::Browser, &[pend[0].client_uuid.clone()])
            .unwrap();
        assert!(db.pending_browser(100).unwrap().is_empty());
        assert_eq!(db.pending_count().unwrap(), 0);
    }

    #[test]
    fn keystroke_increment_flips_synced_back_to_pending() {
        let db = db();
        db.add_keystrokes(60, 10).unwrap();
        let uuid = db.pending_keystrokes(100).unwrap()[0].client_uuid.clone();
        // Pretend the backend confirmed it.
        db.mark_synced(SyncTable::Keystroke, &[uuid]).unwrap();
        assert!(db.pending_keystrokes(100).unwrap().is_empty());

        // A re-count must flip it back to pending with the new total.
        db.add_keystrokes(60, 5).unwrap();
        let pend = db.pending_keystrokes(100).unwrap();
        assert_eq!(pend.len(), 1);
        assert_eq!(pend[0].count, 15);
    }

    // Mouse counts share the keystroke bucket: each flush adds to every column,
    // a keyboard-only flush leaves the mouse totals alone, and the whole bucket
    // goes back to pending so the backend receives the new totals.
    #[test]
    fn input_counts_accumulate_per_bucket() {
        use crate::platform::InputCounts;
        let db = db();
        db.add_input(
            60,
            &InputCounts {
                keys: 4,
                clicks: 3,
                scrolls: 2,
                mouse_px: 900,
            },
        )
        .unwrap();
        db.add_keystrokes(60, 6).unwrap();
        db.add_input(
            60,
            &InputCounts {
                keys: 0,
                clicks: 1,
                scrolls: 0,
                mouse_px: 100,
            },
        )
        .unwrap();

        let pend = db.pending_keystrokes(100).unwrap();
        assert_eq!(pend.len(), 1, "one minute stays one bucket");
        let row = &pend[0];
        assert_eq!(
            (row.count, row.clicks, row.scrolls, row.mouse_px),
            (10, 4, 2, 1000)
        );
    }

    #[test]
    fn time_range_filters() {
        let db = db();
        for ts in [10, 100, 1000] {
            db.insert_activity_sample(&ActivitySample {
                ts,
                app_name: "x".into(),
                window_title: None,
                pid: None,
                duration_s: 1,
            })
            .unwrap();
        }
        assert_eq!(db.activity_between(50, 500).unwrap().len(), 1);
    }

    #[test]
    fn os_state_totals_clip_to_the_window_and_ignore_sleep() {
        use crate::trackers::os_state::OsState;
        let db = Db::open_in_memory().unwrap();
        let row = |ts, state: &str, duration_s| OsStateRow {
            ts,
            state: state.into(),
            duration_s,
        };
        assert_eq!(db.os_state_totals(1000, 2000, None).unwrap(), (0, 0));
        db.insert_os_states(&[
            row(900, "active", 200),     // 100 s inside
            row(1100, "idle", 300),      // all inside
            row(1400, "suspended", 100), // neither active nor idle
            row(1900, "active", 500),    // 100 s inside
            row(2000, "idle", 50),       // starts at the end: outside
        ])
        .unwrap();
        assert_eq!(db.os_state_totals(1000, 2000, None).unwrap(), (200, 300));

        // The open interval counts only past what is stored (2400 here).
        let open = |start_ts, end_ts| {
            Some(OpenInterval {
                state: OsState::Active,
                start_ts,
                end_ts,
            })
        };
        assert_eq!(db.os_state_totals(1000, 3000, None).unwrap(), (600, 350));
        assert_eq!(db.os_state_totals(1000, 3000, open(1900, 2400)).unwrap(), (600, 350));
        assert_eq!(db.os_state_totals(1000, 3000, open(2400, 2460)).unwrap(), (660, 350));
    }

    #[test]
    fn active_time_splits_across_hours_and_matches_the_total() {
        use crate::trackers::os_state::OsState;
        let db = Db::open_in_memory().unwrap();
        assert!(db.active_by_hour(0, 0, None).unwrap().is_empty());
        assert_eq!(db.active_by_hour(0, 3601, None).unwrap(), [0, 0]);
        let row = |ts, state: &str, duration_s| OsStateRow {
            ts,
            state: state.into(),
            duration_s,
        };
        db.insert_os_states(&[
            row(-100, "active", 200),   // 100 s inside
            row(3500, "active", 300),   // 100 s, then 200 s
            row(3800, "idle", 1000),
        ])
        .unwrap();
        let open = Some(OpenInterval {
            state: OsState::Active,
            start_ts: 4000, // overlaps what is stored until 4800
            end_ts: 7300,
        });
        let hours = db.active_by_hour(0, 7400, open).unwrap();
        assert_eq!(hours, [200, 200 + 2400, 100]);
        let (active, _) = db.os_state_totals(0, 7400, open).unwrap();
        assert_eq!(hours.iter().sum::<i64>(), active);
    }
}
