#!/usr/bin/env bash
set -euo pipefail

source_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
bin_dir="${HUMAN4AI_BIN_DIR:-$HOME/.local/bin}"
runtime_dir="${HUMAN4AI_CLI_DIR:-$HOME/.local/share/human4ai-control}"
python="$(command -v python3)" || { echo "Для alice-say нужен python3" >&2; exit 1; }
node -e 'process.exit(Number(process.versions.node.split(".")[0]) < 18 ? 1 : 0)' ||
  { echo "Для ожидания CI нужен Node.js 18+" >&2; exit 1; }

commands=(alice-say human4ai-ci-track human4ai-ci-status)
files=(alice-say ci-track.cjs ci-status.cjs)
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
printf 'Команды Human4AI установлены в %s\n' "$bin_dir"
