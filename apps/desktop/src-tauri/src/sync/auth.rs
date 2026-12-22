//! Auth / session (task 51).
//!
//! Stores the access + refresh tokens in a JSON file in the app data dir (mode
//! 0600 on unix) and keeps an in-memory cache for the UI and the sync worker. A
//! file avoids the macOS Keychain access prompt; the tradeoff is tokens at rest on
//! disk (readable only by the user). HTTP calls live in [`super::client`].

use std::path::PathBuf;
use std::sync::Mutex;

use serde::{Deserialize, Serialize};

/// Tokens + identity returned by the backend on login / refresh.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Session {
    pub access_token: String,
    pub refresh_token: String,
    /// The signed-in user's email (for display in the UI).
    #[serde(default)]
    pub email: String,
    /// Resolved business id, if the login picked one.
    #[serde(default)]
    pub business_id: Option<String>,
    /// "local" (BiBo password) or "ldap" (organization directory). Absent on
    /// sessions saved by older versions, which were always local.
    #[serde(default)]
    pub auth_method: Option<String>,
}

fn session_matches_organization(session: &Session, organization: Option<&str>) -> bool {
    organization.is_none_or(|id| {
        session.business_id.as_deref() == Some(id)
            && session.auth_method.as_deref().unwrap_or("local") == "local"
    })
}

/// Managed Tauri state: the current session, mirrored to a file on disk.
///
/// The `Mutex<Option<Session>>` is the live cache; the file is the durable copy
/// that survives restarts. Both are kept in lock-step by `store` / `clear`.
pub struct AuthState {
    path: PathBuf,
    local_organization: Option<String>,
    current: Mutex<Option<Session>>,
    /// Email of a session the server ended (not a sign-out by the user). The app
    /// asks that person to sign in again; kept on disk so a restart still asks.
    expired: Mutex<Option<String>>,
    // Every background worker shares this state. When an access token expires,
    // only one of them may exchange the refresh token; the rest reuse the token
    // it wrote. Without this gate, the sync, presence, command and media loops
    // stampede /auth/refresh at the same instant.
    refresh: tokio::sync::Mutex<()>,
}

impl AuthState {
    /// Build the state, loading any persisted session from `path`.
    pub fn load(path: PathBuf, local_organization: Option<String>) -> Self {
        let current = read_file(&path)
            .filter(|session| session_matches_organization(session, local_organization.as_deref()));
        // Identify the restored user to Sentry up front (covers crashes before any login).
        if let Some(s) = &current {
            crate::obs::set_user(&s.email, s.business_id.as_deref());
        }
        let expired = match current {
            Some(_) => None,
            None => std::fs::read_to_string(expired_marker(&path)).ok(),
        };
        AuthState {
            path,
            local_organization,
            current: Mutex::new(current),
            expired: Mutex::new(expired),
            refresh: tokio::sync::Mutex::new(()),
        }
    }

    /// Snapshot the current session (cheap clone), or `None` when logged out.
    pub fn session(&self) -> Option<Session> {
        self.current.lock().unwrap().clone()
    }

    /// The email to sign in again with, when the server ended the session.
    pub fn expired_email(&self) -> Option<String> {
        self.expired.lock().unwrap().clone()
    }

    fn set_expired(&self, email: Option<String>) {
        let marker = expired_marker(&self.path);
        match &email {
            Some(email) => {
                if let Err(e) = std::fs::write(&marker, email) {
                    crate::log_warn!("auth", "could not save the expired-session marker: {e}");
                }
            }
            None => {
                let _ = std::fs::remove_file(&marker);
            }
        }
        *self.expired.lock().unwrap() = email;
    }

    /// True if a session exists. Used by the worker to skip syncing when logged out.
    pub fn is_logged_in(&self) -> bool {
        self.current.lock().unwrap().is_some()
    }

    /// Persist a session to disk and the in-memory cache.
    pub fn store(&self, session: Session) -> Result<(), String> {
        if !session_matches_organization(&session, self.local_organization.as_deref()) {
            return Err("This installation requires a Bebo Productivity account in the assigned organization.".into());
        }
        write_file(&self.path, &session)?;
        crate::obs::set_user(&session.email, session.business_id.as_deref());
        *self.current.lock().unwrap() = Some(session);
        self.set_expired(None);
        Ok(())
    }

    /// Replace just the tokens after a refresh, preserving identity fields.
    pub fn update_tokens(&self, access_token: String, refresh_token: String) -> Result<(), String> {
        let mut guard = self.current.lock().unwrap();
        if let Some(s) = guard.as_mut() {
            s.access_token = access_token;
            s.refresh_token = refresh_token;
            write_file(&self.path, s)?;
        }
        Ok(())
    }

    /// Serialize refreshes across all HTTP clients in this process.
    pub(crate) async fn refresh_guard(&self) -> tokio::sync::MutexGuard<'_, ()> {
        self.refresh.lock().await
    }

    /// Adopt a token written by another process instance, if one completed a
    /// refresh after this process loaded its in-memory session. The Windows
    /// supervisor and an already-open tray process can briefly overlap during
    /// an upgrade; the persisted session is their hand-off point.
    pub(crate) fn adopt_persisted_after(&self, rejected: &str) -> Option<String> {
        let persisted = read_file(&self.path)?;
        if persisted.access_token == rejected
            || !session_matches_organization(&persisted, self.local_organization.as_deref())
        {
            return None;
        }
        let access = persisted.access_token.clone();
        *self.current.lock().unwrap() = Some(persisted);
        Some(access)
    }

    /// Clear an expired session only if it still contains the rejected access
    /// token. Another worker may already have refreshed while this request was
    /// in flight; clearing that newer session would strand just one subsystem
    /// on an old in-memory credential until the app is restarted.
    pub(crate) fn clear_if_access_token(&self, rejected: &str) -> Result<bool, String> {
        let mut guard = self.current.lock().unwrap();
        if !guard
            .as_ref()
            .is_some_and(|session| session.access_token == rejected)
        {
            return Ok(false);
        }
        match std::fs::remove_file(&self.path) {
            Ok(()) => {}
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => return Err(e.to_string()),
        }
        let email = guard.take().map(|session| session.email).unwrap_or_default();
        drop(guard);
        self.set_expired(Some(email));
        crate::obs::clear_user();
        Ok(true)
    }

    /// Forget the session everywhere (logout).
    pub fn clear(&self) -> Result<(), String> {
        match std::fs::remove_file(&self.path) {
            Ok(()) => {}
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => return Err(e.to_string()),
        }
        *self.current.lock().unwrap() = None;
        self.set_expired(None);
        crate::obs::clear_user();
        Ok(())
    }
}

fn expired_marker(path: &std::path::Path) -> PathBuf {
    path.with_extension("expired")
}

/// Read + deserialize the persisted session. Missing/invalid file → `None`.
fn read_file(path: &PathBuf) -> Option<Session> {
    std::fs::read_to_string(path)
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
}

fn write_file(path: &PathBuf, session: &Session) -> Result<(), String> {
    let json = serde_json::to_string(session).map_err(|e| e.to_string())?;
    std::fs::write(path, json).map_err(|e| e.to_string())?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn test_state(name: &str) -> (PathBuf, AuthState) {
        let path = std::env::temp_dir().join(format!(
            "ctracking-auth-{name}-{}.json",
            uuid::Uuid::new_v4()
        ));
        let state = AuthState::load(path.clone(), None);
        (path, state)
    }

    fn session(access: &str) -> Session {
        Session {
            access_token: access.into(),
            refresh_token: format!("refresh-{access}"),
            email: "employee@example.com".into(),
            business_id: None,
            auth_method: None,
        }
    }

    #[test]
    fn stale_refresh_failure_cannot_clear_a_newer_session() {
        let (path, state) = test_state("generation");
        state.store(session("old")).unwrap();
        state
            .update_tokens("new".into(), "refresh-new".into())
            .unwrap();

        assert!(!state.clear_if_access_token("old").unwrap());
        assert_eq!(state.session().unwrap().access_token, "new");
        assert!(path.exists());
        let _ = std::fs::remove_file(path);
    }

    #[test]
    fn server_ended_session_asks_for_sign_in_until_it_happens() {
        let (path, state) = test_state("expired");
        state.store(session("old")).unwrap();
        assert_eq!(state.expired_email(), None);

        assert!(state.clear_if_access_token("old").unwrap());
        assert_eq!(state.expired_email().as_deref(), Some("employee@example.com"));
        // Still asked for after a restart.
        let restarted = AuthState::load(path.clone(), None);
        assert_eq!(restarted.expired_email().as_deref(), Some("employee@example.com"));

        restarted.store(session("new")).unwrap();
        assert_eq!(restarted.expired_email(), None);
        assert_eq!(AuthState::load(path.clone(), None).expired_email(), None);

        // A deliberate sign-out is not an expired session.
        restarted.clear().unwrap();
        assert_eq!(AuthState::load(path, None).expired_email(), None);
    }

    #[test]
    fn overlapping_process_adopts_the_token_persisted_by_its_peer() {
        let (path, first) = test_state("handoff");
        first.store(session("old")).unwrap();
        let second = AuthState::load(path.clone(), None);
        first
            .update_tokens("new".into(), "refresh-new".into())
            .unwrap();

        assert_eq!(second.adopt_persisted_after("old").as_deref(), Some("new"));
        assert_eq!(second.session().unwrap().access_token, "new");
        let _ = std::fs::remove_file(path);
    }

    #[test]
    fn managed_local_install_only_restores_local_sessions_for_its_organization() {
        let (path, previous) = test_state("managed-local");
        let mut existing = session("old");
        existing.business_id = Some("assigned-org".into());
        existing.auth_method = Some("ldap".into());
        previous.store(existing.clone()).unwrap();

        let managed = AuthState::load(path.clone(), Some("assigned-org".into()));
        assert!(managed.session().is_none());
        assert_eq!(managed.adopt_persisted_after("expired"), None);

        existing.auth_method = Some("local".into());
        existing.business_id = Some("different-org".into());
        assert!(managed.store(existing.clone()).is_err());

        existing.business_id = Some("assigned-org".into());
        managed.store(existing).unwrap();
        let restored = AuthState::load(path, Some("assigned-org".into()));
        assert_eq!(restored.session().unwrap().access_token, "old");
        restored.clear().unwrap();
    }
}
