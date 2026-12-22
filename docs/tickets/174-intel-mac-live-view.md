# 174 — Live view on Intel Macs

**Status:** Fixed in 1.6.18 (Mac). Not yet tried on a real Intel Mac.

On an Intel Mac the live-view publisher exited at launch: `Library not loaded: @rpath/libswiftCore.dylib … no LC_RPATH's found`. Confirmed in the released 1.6.16 app. The Intel half of the Universal binary had no path to the system's Swift libraries; the Apple Silicon half links them by full path. Activity tracking runs in a separate binary that does not use them.

- `.cargo/config.toml` of the publisher adds `/usr/lib/swift` as a run path for the Intel build.
- `scripts/stage-macos-media.sh` now fails the build if any architecture lacks that path. The old check ran only the build machine's own architecture.

Checked: adding the path to the 1.6.16 Intel publisher makes it start under Rosetta.
