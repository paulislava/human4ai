#!/usr/bin/env bash
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
state="${HUMAN4AI_HOME:-$HOME/.human4ai}"
port="${HUMAN4AI_PORT:-3217}"
channels=""
chat_id=""
agent_name=""
address_form=""
package_spec=""

for arg in "$@"; do
  case "$arg" in
    --credentials-browser=*) channels="${arg#*=}" ;;
    --chat-id=*) chat_id="${arg#*=}" ;;
    --voice-agent-name=*) agent_name="${arg#*=}" ;;
    --voice-agent-address-form=*) address_form="${arg#*=}" ;;
    --package=*) package_spec="${arg#*=}" ;;
    --help|-h)
      printf '%s\n' 'bash scripts/setup-npm-mcp.sh [--credentials-browser=telegram,yandex] [--chat-id=ID] [--voice-agent-name=ИМЯ] [--voice-agent-address-form=ФОРМА] [--package=/path/to/archive.tgz]'
      exit 0
      ;;
    *) printf 'Неизвестный аргумент: %s\n' "$arg" >&2; exit 1 ;;
  esac
done
case "$channels" in
  ""|telegram|yandex|telegram,yandex|yandex,telegram) ;;
  *) printf '%s\n' 'Укажите telegram, yandex или оба канала через запятую.' >&2; exit 1 ;;
esac
case "$package_spec" in
  ""|@paulislava/human4ai-mcp) ;;
  /*.tgz)
    if [ ! -f "$package_spec" ]; then
      printf '%s\n' 'Локальный npm-архив не найден.' >&2
      exit 1
    fi
    ;;
  *) printf '%s\n' 'Передайте абсолютный путь к локальному npm-архиву.' >&2; exit 1 ;;
esac
if [ -n "$chat_id" ] && [[ ! "$chat_id" =~ ^-?[0-9]+$ ]]; then
  printf '%s\n' 'chat_id должен быть целым числом.' >&2
  exit 1
fi
node -e 'process.exit(Number(process.versions.node.split(".")[0]) < 22 ? 1 : 0)' ||
  { printf '%s\n' 'Для автономного npm MCP нужен Node.js 22 или новее.' >&2; exit 1; }
codex_cli="$(command -v codex-proxy || command -v codex)" ||
  { printf '%s\n' 'Установите Codex CLI.' >&2; exit 1; }

for value in "$agent_name" "$address_form"; do
  case "$value" in
    *$'\n'*|*$'\r'*|*'#'*) printf '%s\n' 'Недопустимое имя или форма обращения.' >&2; exit 1 ;;
  esac
done
(umask 077; mkdir -p "${CODEX_HOME:-$HOME/.codex}")
(umask 077; mkdir -p "$state")
state="$(cd "$state" && pwd)"
config="$state/.env"
(umask 077; touch "$config")
chmod 600 "$config"
if [[ ",$channels," == *,telegram,* ]] && ! grep -q '^TELEGRAM_CAPTCHA_BOT_TOKEN=.' "$config"; then
  python3 "$root/scripts/setup-credentials.py" --kind telegram --env-file "$config"
fi
if [[ ",$channels," == *,yandex,* ]] && ! grep -q '^VOICE_YANDEX_TOKEN=.' "$config"; then
  python3 "$root/scripts/setup-credentials.py" --kind yandex --env-file "$config"
fi

save_setting() {
  local key="$1" value="$2" temp_config
  [ -n "$value" ] || return 0
  temp_config="$(mktemp "$state/.env.XXXXXX")"
  sed "/^${key}=/d" "$config" > "$temp_config"
  printf '%s=%s\n' "$key" "$value" >> "$temp_config"
  mv "$temp_config" "$config"
}
save_setting TELEGRAM_CHAT_ID "$chat_id"
save_setting HUMAN4AI_VOICE_NPM_PORT "$port"
save_setting VOICE_AGENT_NAME "$agent_name"
save_setting VOICE_AGENT_ADDRESS_FORM "$address_form"

if grep -q '^VOICE_PROVIDERS=.*salute' "$config"; then
  printf '%s\n' 'Настройте Салют по docs/SALUTE.md; затем выберите колонки через scripts/setup-stations.py.'
fi
if { ! grep -q '^VOICE_PROVIDERS=' "$config" || grep -Eq '^VOICE_PROVIDERS=([^,]*,)*alice(,|$)' "$config"; } && grep -q '^VOICE_YANDEX_TOKEN=.' "$config" && ! grep -q '^VOICE_STATIONS=.' "$config"; then
  if found="$(node "$root/scripts/find-stations.mjs" --env)"; then
    while IFS= read -r line; do
      case "$line" in
        VOICE_STATIONS=*) save_setting VOICE_STATIONS "${line#*=}" ;;
      esac
    done <<< "$found"
  fi
fi
bash "$root/plugins/human4ai-control/scripts/install-cli.sh" \
  --station-config="$config" --voice-env-file="$config"
runtime="$state/npm-runtime"
previous="$runtime/node_modules/.bin/human4ai-mcp"
if [ -s "$runtime/current" ]; then
  read -r previous < "$runtime/current"
fi
mkdir -p "$runtime"
release="$(mktemp -d "$runtime/release.XXXXXX")"

pack_checkout() (
  build="$(mktemp -d "$runtime/.build.XXXXXX")"
  trap 'rm -rf -- "$build"' EXIT
  package="$build/packages/human4ai-mcp"
  mkdir -p "$package"
  cp "$root/package.json" "$root/package-lock.json" "$root/tsconfig.json" "$build/"
  cp -R "$root/src" "$build/src"
  cp "$root/packages/human4ai-mcp/"{package.json,tsconfig.json,bin.js,daemon.js,README.md} "$package/"
  npm ci --prefix "$build" --include=dev --ignore-scripts --no-audit --no-fund >&2
  archive="$(npm pack --silent --pack-destination "$release" "$package")"
  test -f "$release/$archive"
  printf '%s/%s\n' "$release" "$archive"
)

if [ -z "$package_spec" ]; then
  package_spec="$(pack_checkout)"
fi
npm install --prefix "$release" --no-fund --no-audit "$package_spec"
binary="$release/node_modules/.bin/human4ai-mcp"
if [ ! -x "$binary" ]; then
  printf '%s\n' 'npm-пакет не установил команду human4ai-mcp.' >&2
  exit 1
fi
if HUMAN4AI_HOME="$state" HUMAN4AI_PORT="$port" "$binary" --status >/dev/null 2>&1; then
  HUMAN4AI_HOME="$state" HUMAN4AI_PORT="$port" "$binary" --stop
elif [ -x "$previous" ] && HUMAN4AI_HOME="$state" HUMAN4AI_PORT="$port" "$previous" --status >/dev/null 2>&1; then
  printf '%s\n' 'Новая команда не распознала запущенный Human4AI. Подключение сохранено.' >&2
  exit 1
fi
"$codex_cli" mcp add human4ai --env "HUMAN4AI_HOME=$state" --env "HUMAN4AI_PORT=$port" \
  -- "$binary"
current="$(mktemp "$runtime/.current.XXXXXX")"
printf '%s\n' "$binary" > "$current"
mv "$current" "$runtime/current"
if grep -q '^TELEGRAM_CAPTCHA_BOT_TOKEN=.' "$config" && ! grep -q '^TELEGRAM_CHAT_ID=.' "$config"; then
  printf 'Добавьте TELEGRAM_CHAT_ID для своего бота в %s перед запуском MCP.\n' "$config"
fi
