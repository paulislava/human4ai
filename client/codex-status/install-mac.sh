#!/bin/bash
set -euo pipefail
umask 077

if [[ $(uname -s) != Darwin || $(id -u) -eq 0 ]]; then
  echo "Run this installer as the macOS user who runs Codex." >&2
  exit 1
fi
: "${HUMAN4AI_CODEX_STATUS_TOKEN:?Set the Mac snapshot token in HUMAN4AI_CODEX_STATUS_TOKEN}"
endpoint=${HUMAN4AI_CODEX_STATUS_ENDPOINT:-https://human4ai.paulislava.space}
profiles=("$HOME")
if [[ -n ${CODEX_HOME:-} ]]; then
  profiles+=("$CODEX_HOME")
fi
while [[ $# -gt 0 ]]; do
  if [[ $1 != --profile-root || $# -lt 2 ]]; then
    echo "Usage: install-mac.sh [--profile-root /path/to/codex-or-user-home]..." >&2
    exit 1
  fi
  profiles+=("$2")
  shift 2
done

node_path=$(command -v node)
"$node_path" -e 'require("node:sqlite")'
source_dir=$(cd "$(dirname "$0")" && pwd)
destination="$HOME/Library/Application Support/Human4AI/CodexStatus"
label=space.paulislava.human4ai.codex-status
plist="$HOME/Library/LaunchAgents/$label.plist"
executor_path=''
executor_plist="$HOME/Library/LaunchAgents/$label-executor.plist"
if [[ -n ${HUMAN4AI_CODEX_EXECUTION_TOKEN:-} || -n ${HUMAN4AI_CODEX_EXECUTION_MODEL:-} ]]; then
  : "${HUMAN4AI_CODEX_EXECUTION_TOKEN:?Set a separate executor token}"
  : "${HUMAN4AI_CODEX_EXECUTION_MODEL:?Set the Codex model to use for approved plans}"
  executor_path=${HUMAN4AI_CODEX_EXECUTION_PATH:-$(command -v codex-proxy)}
  if [[ ! -x $executor_path || $executor_path != /* ]]; then
    echo "A local absolute codex-proxy path is required." >&2
    exit 1
  fi
fi
mkdir -p "$destination" "$(dirname "$plist")"
chmod 700 "$destination"
install -m 600 "$source_dir/"{collect,config,run-collector}.mjs "$destination"
touch "$destination/collector.log" "$destination/collector.errors.log"
chmod 600 "$destination/"{collector.log,collector.errors.log}
if [[ -n $executor_path ]]; then
  install -m 600 "$source_dir/"{executor,run-executor}.mjs "$destination"
  touch "$destination/executor.log" "$destination/executor.errors.log"
  chmod 600 "$destination/"{executor.log,executor.errors.log}
fi

"$node_path" --input-type=module - "$destination" "$node_path" "$plist" "$endpoint" "$label" "$executor_path" "$executor_plist" "${profiles[@]}" <<'JS'
import { chmodSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { pathToFileURL } from 'node:url';
const [, , directory, node, plist, endpoint, label, codexPath, executorPlist, ...profileRoots] = process.argv;
const { discoverProfiles } = await import(pathToFileURL(join(directory, 'collect.mjs')));
const { serviceOrigin } = await import(pathToFileURL(join(directory, 'config.mjs')));
const token = process.env.HUMAN4AI_CODEX_STATUS_TOKEN;
if (!/^[!-~]+$/.test(token) || profileRoots.some(root => !isAbsolute(root))) {
  throw new Error('Invalid Mac collector token or Codex profile root');
}
discoverProfiles(profileRoots);
const origin = serviceOrigin(endpoint);
const executionToken = process.env.HUMAN4AI_CODEX_EXECUTION_TOKEN;
const executionModel = process.env.HUMAN4AI_CODEX_EXECUTION_MODEL;
if (codexPath && (!/^[!-~]+$/.test(executionToken) || executionToken === token ||
    !/^[\w][\w./:-]{0,127}$/.test(executionModel))) {
  throw new Error('Invalid Mac executor token or Codex model');
}
const config = join(directory, 'settings.json');
function writeSettings(path, settings) {
  const pending = path + '.' + process.pid + '.tmp';
  try {
    const contents = JSON.stringify(settings);
    try { if (readFileSync(path, 'utf8') === contents) return false; } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    writeFileSync(pending, contents, { flag: 'wx', mode: 0o600 });
    renameSync(pending, path);
    return true;
  } finally {
    rmSync(pending, { force: true });
  }
}
const xml = value => value.replace(/[&<>]/g, character => ({'&':'&amp;','<':'&lt;','>':'&gt;'})[character]);
const string = value => '<string>' + xml(value) + '</string>';
function writeAgent(path, name, program, settings, log, schedule, argument = '') {
  writeFileSync(path, `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  ${string(name)}
  <key>ProgramArguments</key>
  <array>
    ${string(node)}
    ${string(join(directory, program))}
    ${string(settings)}
    ${argument ? string(argument) : ''}
  </array>
  <key>RunAtLoad</key>
  <true/>
  ${schedule}
  <key>StandardOutPath</key>
  ${string(join(directory, log + '.log'))}
  <key>StandardErrorPath</key>
  ${string(join(directory, log + '.errors.log'))}
</dict>
</plist>
`, { mode: 0o600 });
  chmodSync(path, 0o600);
}
if (writeSettings(config, { source: 'mac', endpoint: origin, token, profileRoots })) {
  rmSync(join(directory, 'last-collection'), { force: true });
}
writeAgent(plist, label, 'run-collector.mjs', config, 'collector', `
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>10</integer>`, '--watch');
if (codexPath) {
  const executorConfig = join(directory, 'executor-settings.json');
  writeSettings(executorConfig, { endpoint: origin, executionToken, executionModel, codexPath, profileRoots });
  writeAgent(executorPlist, label + '-executor', 'run-executor.mjs', executorConfig, 'executor', `
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>10</integer>
  <key>EnvironmentVariables</key><dict><key>PATH</key>${string(process.env.PATH)}</dict>`);
}
JS
unset HUMAN4AI_CODEX_STATUS_TOKEN HUMAN4AI_CODEX_EXECUTION_TOKEN
plutil -lint "$plist"
gui="gui/$(id -u)"
if launchctl print "$gui/$label" >/dev/null 2>&1; then
  launchctl bootout "$gui/$label"
fi
launchctl bootstrap "$gui" "$plist"
if [[ -n $executor_path ]]; then
  plutil -lint "$executor_plist"
  if launchctl print "$gui/$label-executor" >/dev/null 2>&1; then
    launchctl bootout "$gui/$label-executor"
  fi
  launchctl bootstrap "$gui" "$executor_plist"
fi
