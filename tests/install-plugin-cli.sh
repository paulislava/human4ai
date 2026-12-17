#!/usr/bin/env bash
set -euo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"
sandbox="$(mktemp -d)"
trap 'rm -rf "$sandbox"' EXIT
export HOME="$sandbox/home" ZDOTDIR="$sandbox/home"
mkdir -p "$HOME" "$sandbox/bin" "$sandbox/checkout/plugins"
cp "$root/start.sh" "$sandbox/checkout/"
cp -R "$root/skills" "$sandbox/checkout/"
cp -R "$root/plugins/human4ai-control" "$sandbox/checkout/plugins/"
printf '#!/bin/sh\nexit 0\n' > "$sandbox/bin/codex"
cat > "$sandbox/bin/glab" <<'MOCK'
#!/bin/sh
case "$*" in
  *projects/group%2Frepo/pipelines/10/bridges*) printf '[]' ;;
  *projects/group%2Frepo/pipelines/10*) printf '{"id":10,"status":"success"}' ;;
  *) exit 1 ;;
esac
MOCK
cat > "$sandbox/bin/gh" <<'MOCK'
#!/bin/sh
case "$*" in
  *repos/acme/project/actions/runs/42*) printf '{"id":42,"status":"completed","conclusion":"success"}' ;;
  *) exit 1 ;;
esac
MOCK
chmod +x "$sandbox/bin/"{codex,glab,gh}
export PATH="$sandbox/bin:$PATH" SHELL="$(command -v zsh)"
export HUMAN4AI_CI_DIR="$sandbox/state"
bash "$sandbox/checkout/start.sh" --only-agents --non-interactive --agents=codex \
    --public-url=https://human4ai.example --mcp-token=test-install-token
rm -rf "$sandbox/checkout"
zsh -ic '
    set -eu
    for cmd in alice-say salute-say voice-say human4ai-ci-track human4ai-ci-status; do
        test "$(command -v "$cmd")" = "$HOME/.local/bin/$cmd" || {
            echo "Команда $cmd отсутствует в PATH чистой установки" >&2
            exit 1
        }
    done
    test "$HUMAN4AI_MCP_URL" = https://human4ai.example/mcp
    for cmd in alice-say salute-say voice-say; do
        "$cmd" --help | grep -F "$cmd"
    done
    for url in https://gitlab.example/group/repo/-/pipelines/10 https://github.com/acme/project/actions/runs/42; do
        id="$(human4ai-ci-track start --url "$url" --poll-ms 50 | python3 -c "import json,sys; print(json.load(sys.stdin)[\"id\"])")"
        human4ai-ci-status "$id" --wait-ms 300000 | python3 -c "import json,sys; result=json.load(sys.stdin); assert result[\"status\"] == \"success\", result"
        printf "%s: success\n" "$url"
    done
    test -f "$HOME/.codex/skills/human4ai-control/SKILL.md"
'
bash -c '
    set -eu
    . "$HOME/.profile"
    test "$HUMAN4AI_MCP_URL" = https://human4ai.example/mcp
    test "$(command -v alice-say)" = "$HOME/.local/bin/alice-say"
'
