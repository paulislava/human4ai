#!/bin/bash
set -euo pipefail

if [[ $# != 1 || $1 != *.app || -e $1 ]]; then
  echo "Usage: build-mac-app.sh /path/to/new-app.app" >&2
  exit 1
fi
source_dir=$(cd "$(dirname "$0")" && pwd)
target=$1
build_dir=${DAILY_AGENDA_SWIFT_BUILD_DIR:-"$source_dir/.build"}
identity=${DAILY_AGENDA_SIGN_IDENTITY:--}

swift build --package-path "$source_dir" --scratch-path "$build_dir" --configuration release
bin_dir=$(swift build --package-path "$source_dir" --scratch-path "$build_dir" --configuration release --show-bin-path)
mkdir -p "$target/Contents/MacOS"
install -m 755 "$bin_dir/Human4AIDailyAgenda" "$target/Contents/MacOS/Human4AIDailyAgenda"
install -m 644 "$source_dir/Info.plist" "$target/Contents/Info.plist"
plutil -lint "$target/Contents/Info.plist"
codesign --force --sign "$identity" --options runtime --timestamp=none --entitlements "$source_dir/Entitlements.plist" "$target"
codesign --verify --strict "$target"
