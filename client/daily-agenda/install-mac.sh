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
mkdir -p "$app_dir" "$config_dir" "$(dirname "$plist")"
chmod 700 "$config_dir"
stage=$(mktemp -d "$app_dir/.human4ai-daily-agenda.XXXXXX")
trap 'if [[ -e "$stage/previous.app" && ! -e "$app" ]]; then mv "$stage/previous.app" "$app"; fi; /bin/rm -rf -- "$stage"' EXIT

bash "$source_dir/build-mac-app.sh" "$stage/new.app"
python3 - "$app" "$config_dir" "$plist" "$label" <<'PY'
import json
import os
from pathlib import Path
import plistlib
import sys
from urllib.parse import urlsplit

app, config_dir, plist, label = sys.argv[1:]
token = os.environ["DAILY_AGENDA_INGEST_TOKEN"]
endpoint = os.environ.get("DAILY_AGENDA_ENDPOINT") or "https://human4ai.paulislava.space"
url = urlsplit(endpoint)
if (not token or any(ord(char) < 33 or ord(char) > 126 for char in token) or
        url.scheme != "https" or not url.hostname or url.username is not None or
        url.password is not None or url.query or url.fragment or url.path not in ("", "/")):
    sys.exit("Invalid Daily Agenda ingestion token or HTTPS origin")

config = Path(config_dir) / "settings.json"
with config.with_suffix(".pending").open("w", encoding="utf-8") as file:
    json.dump({"origin": endpoint, "token": token,
               "sourceNames": [os.environ.get("DAILY_AGENDA_ICLOUD_SOURCE") or "iCloud"]}, file)
os.chmod(config.with_suffix(".pending"), 0o600)
os.replace(config.with_suffix(".pending"), config)

with open(plist, "wb") as file:
    plistlib.dump({
        "Label": label,
        "ProgramArguments": [str(Path(app) / "Contents/MacOS/Human4AIDailyAgenda"), "--collect", str(config)],
        "RunAtLoad": True,
        "StartCalendarInterval": [{"Minute": minute} for minute in range(0, 60, 5)],
    }, file)
os.chmod(plist, 0o600)
PY
unset DAILY_AGENDA_INGEST_TOKEN
plutil -lint "$plist"

if launchctl print "$gui/$label" >/dev/null 2>&1; then
  launchctl bootout "$gui/$label"
fi
if [[ -e $app ]]; then
  mv "$app" "$stage/previous.app"
fi
mv "$stage/new.app" "$app"
if ! launchctl bootstrap "$gui" "$plist"; then
  if [[ -e "$stage/previous.app" ]]; then
    mv "$app" "$stage/rejected.app"
    mv "$stage/previous.app" "$app"
    launchctl bootstrap "$gui" "$plist" || true
  fi
  exit 1
fi


if [[ -e "$stage/previous.app" ]]; then
  mv "$stage/previous.app" "$config_dir/previous-$(date -u +%Y%m%d-%H%M%S)-$$.app"
fi
