#!/bin/bash
set -euo pipefail
umask 077

if [[ $(uname -s) != Darwin || $(id -u) -eq 0 ]]; then
  echo "Run this installer as the macOS user who has the iCloud account." >&2
  exit 1
fi
: "${DAILY_AGENDA_INGEST_TOKEN:?Set the private snapshot ingestion token}"
: "${DAILY_AGENDA_SIGN_IDENTITY:?Set the same Apple signing identity for each update}"
if [[ $DAILY_AGENDA_SIGN_IDENTITY == '-' ]]; then
  echo "Use an Apple signing identity to keep the macOS privacy grant across updates." >&2
  exit 1
fi

source_dir=$(cd "$(dirname "$0")" && pwd)
label=space.paulislava.human4ai.daily-agenda
gui="gui/$(id -u)"
app_dir="$HOME/Applications"
app="$app_dir/Human4AI Daily Agenda.app"
config_dir="$HOME/Library/Application Support/Human4AI/DailyAgenda"
plist="$HOME/Library/LaunchAgents/$label.plist"
settings="$config_dir/settings.json"
mkdir -p "$app_dir" "$config_dir" "$(dirname "$plist")"
chmod 700 "$config_dir"
stage=$(mktemp -d "$app_dir/.human4ai-daily-agenda.XXXXXX")
switch_started=0
installed=0
cleanup() {
  if [[ $switch_started == 1 && $installed == 0 ]]; then
    if [[ ! -e "$stage/new.app" && -e "$app" ]]; then
      mv "$app" "$stage/rejected.app"
    fi
    if [[ -e "$stage/previous.app" ]]; then
      mv "$stage/previous.app" "$app"
    fi
    if [[ ! -e "$stage/settings.json" && -e "$settings" ]]; then
      mv "$settings" "$stage/rejected-settings.json"
    fi
    if [[ -e "$stage/previous-settings.json" ]]; then
      mv "$stage/previous-settings.json" "$settings"
    fi
    if [[ ! -e "$stage/agent.plist" && -e "$plist" ]]; then
      mv "$plist" "$stage/rejected.plist"
    fi
    if [[ -e "$stage/previous.plist" ]]; then
      mv "$stage/previous.plist" "$plist"
      launchctl bootstrap "$gui" "$plist" || true
    fi
  fi
  /bin/rm -rf -- "$stage"
}
trap cleanup EXIT

bash "$source_dir/build-mac-app.sh" "$stage/new.app"
python3 - "$app" "$settings" "$stage" "$label" <<'PY'
import json
import os
from pathlib import Path
import plistlib
import sys
from urllib.parse import urlsplit

app, settings, stage, label = sys.argv[1:]
stage = Path(stage)
token = os.environ["DAILY_AGENDA_INGEST_TOKEN"]
endpoint = os.environ.get("DAILY_AGENDA_ENDPOINT") or "https://human4ai.paulislava.space"
url = urlsplit(endpoint)
if (not token or any(ord(char) < 33 or ord(char) > 126 for char in token) or
        url.scheme != "https" or not url.hostname or url.username is not None or
        url.password is not None or url.query or url.fragment or url.path not in ("", "/")):
    sys.exit("Invalid Daily Agenda ingestion token or HTTPS origin")

with (stage / "settings.json").open("w", encoding="utf-8") as file:
    json.dump({"origin": endpoint, "token": token,
               "sourceNames": [os.environ.get("DAILY_AGENDA_ICLOUD_SOURCE") or "iCloud"]}, file)

with (stage / "agent.plist").open("wb") as file:
    plistlib.dump({
        "Label": label,
        "ProgramArguments": [str(Path(app) / "Contents/MacOS/Human4AIDailyAgenda"), "--watch", settings],
        "KeepAlive": True,
    }, file)
PY
unset DAILY_AGENDA_INGEST_TOKEN
plutil -lint "$stage/agent.plist"

if [[ -f "$plist" ]]; then
  cp -p "$plist" "$stage/previous.plist"
fi
if [[ -f "$settings" ]]; then
  cp -p "$settings" "$stage/previous-settings.json"
fi

if launchctl print "$gui/$label" >/dev/null 2>&1; then
  launchctl bootout "$gui/$label"
fi
switch_started=1
if [[ -e $app ]]; then
  mv "$app" "$stage/previous.app"
fi
mv "$stage/settings.json" "$settings"
mv "$stage/agent.plist" "$plist"
mv "$stage/new.app" "$app"
launchctl bootstrap "$gui" "$plist"
installed=1

if [[ -e "$stage/previous.app" ]]; then
  mv "$stage/previous.app" "$config_dir/previous-$(date -u +%Y%m%d-%H%M%S)-$$.app"
fi
