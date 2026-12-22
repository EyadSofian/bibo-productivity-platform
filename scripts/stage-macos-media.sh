#!/usr/bin/env bash
# Builds the macOS media publisher and stages it where Tauri's externalBin
# expects it (apps/desktop/src-tauri/binaries/media-publisher-<triple>).
#
#   scripts/stage-macos-media.sh            # this Mac's architecture (dev, CI checks)
#   scripts/stage-macos-media.sh universal  # Apple Silicon + Intel, for the release DMG
#
# The publisher has its own Cargo workspace and .cargo/config.toml (which adds
# the -ObjC link flag libwebrtc needs on macOS), so it is built separately from
# the app.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
CRATE="$ROOT/apps/desktop/native/media-publisher"
OUT="$ROOT/apps/desktop/src-tauri/binaries"
TARGET_DIR="${MEDIA_TARGET_DIR:-$CRATE/target}"
mode="${1:-host}"

build() {
  cargo build \
    --manifest-path "$CRATE/Cargo.toml" \
    --config "$CRATE/.cargo/config.toml" \
    --target-dir "$TARGET_DIR" \
    --locked --release --bin media-publisher --target "$1"
}

mkdir -p "$OUT"
case "$mode" in
  universal)
    build aarch64-apple-darwin
    build x86_64-apple-darwin
    # `tauri build --target universal-apple-darwin` compiles the app once per
    # architecture, and each pass looks for its own triple; the bundle then
    # uses the Universal file.
    for triple in aarch64-apple-darwin x86_64-apple-darwin; do
      cp "$TARGET_DIR/$triple/release/media-publisher" "$OUT/media-publisher-$triple"
    done
    lipo -create \
      "$OUT/media-publisher-aarch64-apple-darwin" \
      "$OUT/media-publisher-x86_64-apple-darwin" \
      -output "$OUT/media-publisher-universal-apple-darwin"
    staged="$OUT/media-publisher-universal-apple-darwin"
    ;;
  host)
    triple="$(rustc -vV | sed -n 's/^host: //p')"
    build "$triple"
    cp "$TARGET_DIR/$triple/release/media-publisher" "$OUT/media-publisher-$triple"
    staged="$OUT/media-publisher-$triple"
    ;;
  *)
    echo "usage: $0 [host|universal]" >&2
    exit 2
    ;;
esac

# A publisher that cannot start is worse than none: fail the build here.
"$staged" --version
# --version above only runs this Mac's architecture, so check how the others
# find the Swift libraries.
for arch in $(lipo -archs "$staged"); do
  if otool -arch "$arch" -L "$staged" | grep '@rpath/libswift' >/dev/null &&
    ! otool -arch "$arch" -l "$staged" | grep 'path /usr/lib/swift ' >/dev/null; then
    echo "error: the $arch publisher cannot find the Swift libraries" >&2
    exit 1
  fi
done
echo "staged $staged ($(lipo -archs "$staged"))"
