//! Unix-socket server for the media sidecar on macOS (the Windows build uses
//! `pipe.rs`).
//!
//! The **agent** creates the socket and the sidecar connects as a client, the
//! same ownership as the Windows pipe. Three protections:
//!
//! 1. The socket lives in a directory under the user's private temporary folder
//!    that only this user can open (0700), and the socket itself is 0600.
//! 2. The connecting process must run as this user (`getpeereid`).
//! 3. The connecting process must be the exact sidecar this agent just spawned
//!    (`LOCAL_PEERPID`), so another local program cannot take its place.

use std::io;
use std::os::fd::AsRawFd;
use std::os::unix::fs::{DirBuilderExt, MetadataExt, PermissionsExt};
use std::os::unix::net::{UnixListener, UnixStream};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

extern "C" {
    fn getpeereid(socket: i32, uid: *mut u32, gid: *mut u32) -> i32;
    fn geteuid() -> u32;
    fn getsockopt(
        socket: i32,
        level: i32,
        name: i32,
        value: *mut std::ffi::c_void,
        len: *mut u32,
    ) -> i32;
}

/// `SOL_LOCAL` / `LOCAL_PEERPID` from `<sys/un.h>`.
const SOL_LOCAL: i32 = 0;
const LOCAL_PEERPID: i32 = 2;

/// A socket server waiting for (or connected to) the sidecar.
pub struct SocketServer {
    path: PathBuf,
    listener: UnixListener,
    stream: Option<UnixStream>,
}

impl SocketServer {
    /// Creates the socket. Fails if the private directory cannot be made safe.
    pub fn create(path: &Path) -> Result<Self, String> {
        let dir = path.parent().ok_or("socket path has no directory")?;
        ensure_private_dir(dir)?;
        // A leftover from a crashed agent would make bind fail.
        let _ = std::fs::remove_file(path);
        let listener = UnixListener::bind(path).map_err(|e| format!("bind media socket: {e}"))?;
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600))
            .map_err(|e| format!("protect media socket: {e}"))?;
        listener
            .set_nonblocking(true)
            .map_err(|e| format!("media socket nonblocking: {e}"))?;
        Ok(Self {
            path: path.to_path_buf(),
            listener,
            stream: None,
        })
    }

    /// Bounded handshake: accept only `expected_pid`, run by this user.
    pub fn wait_for_client_while(
        &mut self,
        expected_pid: u32,
        timeout: Duration,
        mut allowed: impl FnMut() -> bool,
    ) -> Result<(), String> {
        let deadline = Instant::now() + timeout;
        while Instant::now() < deadline {
            if !allowed() {
                return Err("sidecar connection cancelled".into());
            }
            match self.listener.accept() {
                Ok((stream, _)) => {
                    if peer_is(&stream, expected_pid) {
                        stream
                            .set_nonblocking(false)
                            .map_err(|e| format!("media socket blocking: {e}"))?;
                        self.stream = Some(stream);
                        return Ok(());
                    }
                    // Not our sidecar: drop the connection and keep waiting.
                    crate::log_warn!(
                        "media",
                        "rejected a media socket connection from another process"
                    );
                }
                Err(e) if e.kind() == io::ErrorKind::WouldBlock => {}
                Err(e) => return Err(format!("accept media socket: {e}")),
            }
            std::thread::sleep(Duration::from_millis(20));
        }
        Err("sidecar connection timed out".into())
    }

    /// One handle for reading events and one for writing commands.
    pub fn split(&self) -> Result<(UnixStream, UnixStream), String> {
        let stream = self.stream.as_ref().ok_or("sidecar not connected")?;
        let reader = stream
            .try_clone()
            .map_err(|e| format!("clone media socket: {e}"))?;
        let writer = stream
            .try_clone()
            .map_err(|e| format!("clone media socket: {e}"))?;
        Ok((reader, writer))
    }
}

impl Drop for SocketServer {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.path);
    }
}

fn peer_is(stream: &UnixStream, expected_pid: u32) -> bool {
    let fd = stream.as_raw_fd();
    let (mut uid, mut gid) = (u32::MAX, u32::MAX);
    if unsafe { getpeereid(fd, &mut uid, &mut gid) } != 0 || uid != unsafe { geteuid() } {
        return false;
    }
    let mut pid: i32 = 0;
    let mut len = std::mem::size_of::<i32>() as u32;
    let status = unsafe {
        getsockopt(
            fd,
            SOL_LOCAL,
            LOCAL_PEERPID,
            (&mut pid as *mut i32).cast(),
            &mut len,
        )
    };
    status == 0 && pid > 0 && pid as u32 == expected_pid
}

/// Creates `dir` as 0700, or accepts an existing one only if it is a real
/// directory owned by this user and closed to everyone else.
fn ensure_private_dir(dir: &Path) -> Result<(), String> {
    match std::fs::DirBuilder::new().mode(0o700).create(dir) {
        Ok(()) => {}
        Err(e) if e.kind() == io::ErrorKind::AlreadyExists => {}
        Err(e) => return Err(format!("create media socket directory: {e}")),
    }
    let meta = std::fs::symlink_metadata(dir)
        .map_err(|e| format!("inspect media socket directory: {e}"))?;
    if !meta.is_dir() || meta.uid() != unsafe { geteuid() } || meta.mode() & 0o077 != 0 {
        return Err("media socket directory is not private".into());
    }
    Ok(())
}

/// Socket path for one publisher process. Kept short: macOS limits socket
/// paths to 104 bytes, and the per-user temporary folder is already long.
pub fn socket_path(spawn: u64) -> PathBuf {
    std::env::temp_dir()
        .join("bibo-media")
        .join(format!("p{}-{spawn}.sock", std::process::id()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn socket_paths_fit_the_macos_limit() {
        let path = socket_path(u64::MAX);
        assert!(path.as_os_str().len() < 104, "{}", path.display());
    }

    #[test]
    fn only_the_spawned_process_is_accepted() {
        let dir = std::env::temp_dir().join(format!("bibo-media-test-{}", std::process::id()));
        let path = dir.join("t.sock");
        let mut server = SocketServer::create(&path).unwrap();
        let mode = std::fs::metadata(&dir).unwrap().mode() & 0o777;
        assert_eq!(mode, 0o700);

        // This test process connects, but it is not the "spawned" pid.
        let _intruder = UnixStream::connect(&path).unwrap();
        let refused = server.wait_for_client_while(u32::MAX, Duration::from_millis(200), || true);
        assert!(refused.is_err());

        let _client = UnixStream::connect(&path).unwrap();
        server
            .wait_for_client_while(std::process::id(), Duration::from_secs(2), || true)
            .unwrap();
        let (_r, _w) = server.split().unwrap();
        drop(server);
        assert!(!path.exists());
        let _ = std::fs::remove_dir(&dir);
    }

    #[test]
    fn local_stop_cancels_the_handshake() {
        let dir = std::env::temp_dir().join(format!("bibo-media-stop-{}", std::process::id()));
        let mut server = SocketServer::create(&dir.join("s.sock")).unwrap();
        let result = server.wait_for_client_while(1, Duration::from_secs(5), || false);
        assert_eq!(result.unwrap_err(), "sidecar connection cancelled");
        drop(server);
        let _ = std::fs::remove_dir(&dir);
    }
}
