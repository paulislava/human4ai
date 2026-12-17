#!/usr/bin/env bash
set -euo pipefail

source_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
bin_dir="${HUMAN4AI_BIN_DIR:-$HOME/.local/bin}"
runtime_dir="${HUMAN4AI_CLI_DIR:-$HOME/.local/share/human4ai-control}"
station_config=""
station_mcp_url=""
voice_env_file=""
for arg in "$@"; do
  case "$arg" in
    --station-config=*) station_config="${arg#*=}" ;;
    --station-mcp-url=*) station_mcp_url="${arg#*=}" ;;
    --voice-env-file=*) voice_env_file="${arg#*=}" ;;
    *) printf '%s\n' 'Неизвестный аргумент установщика CLI.' >&2; exit 1 ;;
  esac
done
for value in "$station_mcp_url" "$voice_env_file"; do
  case "$value" in
    *$'\n'*|*$'\r'*) printf '%s\n' 'Адрес настроек должен занимать одну строку.' >&2; exit 1 ;;
  esac
done
if [[ -n "$station_config" && ! -r "$station_config" ]]; then
  printf '%s\n' 'Не удалось прочитать настройки колонок.' >&2
  exit 1
fi
python="$(command -v python3)" || { echo "Для alice-say нужен python3" >&2; exit 1; }
node -e 'process.exit(Number(process.versions.node.split(".")[0]) < 18 ? 1 : 0)' ||
  { echo "Для ожидания CI нужен Node.js 18+" >&2; exit 1; }

commands=(alice-say salute-say voice-say human4ai-ci-track human4ai-ci-status)
files=(alice-say alice-say alice-say ci-track.cjs ci-status.cjs)
for i in "${!commands[@]}"; do
  path="$bin_dir/${commands[i]}"
  if [[ -L "$path" ]]; then
    target="$(readlink "$path")"
    case "$target" in
      "$runtime_dir/${files[i]}"|*/human4ai/plugins/human4ai-control/scripts/"${files[i]}"|*/plugins/human4ai-control/scripts/"${files[i]}"|*/human4ai-control/alice-say/alice-say) continue ;;
    esac
  elif [[ ! -e "$path" ]]; then
    continue
  fi
  echo "Уже есть другая команда $path" >&2
  exit 1
done

mkdir -p "$runtime_dir/lib" "$bin_dir" "${ZDOTDIR:-$HOME}"
if [[ ! -x "$runtime_dir/.venv/bin/python" ]]; then
  "$python" -m venv "$runtime_dir/.venv"
fi
"$runtime_dir/.venv/bin/python" -m pip install --quiet --disable-pip-version-check \
  --requirement "$source_dir/alice-say-requirements.txt"
install -m 644 "$source_dir/alice_say.py" "$runtime_dir/alice_say.py"
install -m 644 "$source_dir/lib/ci-common.cjs" "$source_dir/lib/ci-worker.cjs" "$runtime_dir/lib/"
for i in "${!commands[@]}"; do
  install -m 755 "$source_dir/${files[i]}" "$runtime_dir/${files[i]}"
  ln -sfn "$runtime_dir/${files[i]}" "$bin_dir/${commands[i]}"
done

# Standard login and interactive startup files. Guard repeated sourcing.
add_path() {
  local profile="$1"
  if ! grep -Fq '# Human4AI CLI PATH' "$profile" 2>/dev/null; then
    cat >> "$profile" <<'PROFILE'

# Human4AI CLI PATH
case ":$PATH:" in
  *":$HOME/.local/bin:"*) ;;
  *) export PATH="$HOME/.local/bin:$PATH" ;;
esac
human4ai_mcp_env="${XDG_CONFIG_HOME:-$HOME/.config}/human4ai/mcp.sh"
if [ -r "$human4ai_mcp_env" ]; then
  . "$human4ai_mcp_env"
fi
unset human4ai_mcp_env
PROFILE
  fi
}

if [[ "$bin_dir" == "$HOME/.local/bin" ]]; then
  add_path "${ZDOTDIR:-$HOME}/.zshrc"
  add_path "$HOME/.bashrc"
  bash_login="$HOME/.profile"
  if [[ -f "$HOME/.bash_profile" ]]; then
    bash_login="$HOME/.bash_profile"
  elif [[ -f "$HOME/.bash_login" ]]; then
    bash_login="$HOME/.bash_login"
  fi
  add_path "$bash_login"
fi
if [[ -n "$station_config" ]] && { [[ -n "$voice_env_file" ]] || grep -q '^VOICE_STATION=.' "$station_config"; }; then
  profile_dir="${XDG_CONFIG_HOME:-$HOME/.config}/human4ai"
  mkdir -p "$profile_dir"
  tmp_profile="$(mktemp "$profile_dir/.stations.XXXXXX")"
  awk '/^VOICE_STATION(_NAMES|_ROOMS|_ROOM_OVERRIDES)?=/' "$station_config" > "$tmp_profile"
  if [[ -n "$station_mcp_url" ]]; then
    printf 'HUMAN4AI_VOICE_MCP_URL=%s\n' "$station_mcp_url" >> "$tmp_profile"
  fi
  if [[ -n "$voice_env_file" ]]; then
    printf 'HUMAN4AI_VOICE_ENV_FILE=%s\n' "$voice_env_file" >> "$tmp_profile"
  fi
  chmod 600 "$tmp_profile"
  mv "$tmp_profile" "$profile_dir/stations.env"
fi
printf 'Команды Human4AI установлены в %s\n' "$bin_dir"
