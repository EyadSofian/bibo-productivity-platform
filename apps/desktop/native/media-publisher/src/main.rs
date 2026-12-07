#[cfg(any(windows, target_os = "macos"))]
#[path = "publisher_main.rs"]
mod platform;

#[cfg(any(windows, target_os = "macos"))]
fn main() {
    platform::run();
}

#[cfg(not(any(windows, target_os = "macos")))]
fn main() {
    eprintln!("This executable requires Windows or macOS; portable library tests can run here.");
    std::process::exit(1);
}
