import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[1]


class NpmSetupTests(unittest.TestCase):
    def test_upgrade_stages_new_package_and_stops_verified_old_daemon(self):
        result, trace = self.run_setup(use_checkout=False)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(trace, ['npm install archive', 'new --status', 'new --stop', 'codex mcp add'])

    def test_clean_install_uses_package_from_current_checkout(self):
        result, trace = self.run_setup(use_checkout=True)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(trace, ['npm ci', 'npm pack', 'npm install archive', 'new --status', 'new --stop', 'codex mcp add'])

    def test_npm_voice_discovery_keeps_the_selected_station(self):
        result, trace = self.run_setup(use_checkout=False, with_voice=True)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(trace[:3], ['discover', 'selected station-2', 'stations discovered'])
        self.assertIn('standalone CLI config', trace)

    def test_salute_only_guides_setup_without_yandex_discovery(self):
        result, trace = self.run_setup(use_checkout=False, with_salute=True)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertNotIn('discover', trace)
        self.assertIn('docs/SALUTE.md', result.stdout)

    def run_setup(self, *, use_checkout, with_voice=False, with_salute=False):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            state = root / 'state'
            tools = root / 'bin'
            cli = root / 'plugins/human4ai-control/scripts'
            script = root / 'scripts/setup-npm-mcp.sh'
            old = state / 'npm-runtime/node_modules/.bin/human4ai-mcp'
            trace = root / 'trace'
            for path in (tools, cli, script.parent, old.parent):
                path.mkdir(parents=True)
            shutil.copyfile(ROOT / 'scripts/setup-npm-mcp.sh', script)
            (root / 'src').mkdir()
            package = root / 'packages/human4ai-mcp'
            package.mkdir(parents=True)
            for name in ('package.json', 'package-lock.json', 'tsconfig.json'):
                (root / name).write_text('{}')
            for name in ('package.json', 'tsconfig.json', 'bin.js', 'daemon.js', 'README.md'):
                (package / name).write_text('fixture')
            (root / 'src/index.ts').write_text('fixture checkout')
            archive = root / 'manual.tgz'
            archive.touch()
            if with_salute:
                (state / '.env').write_text('VOICE_PROVIDERS=salute\n')
            if with_voice:
                (state / '.env').write_text('VOICE_YANDEX_TOKEN=fixture\nVOICE_STATION=station-2\n')
            (cli / 'install-cli.sh').write_text('''if grep -q '^VOICE_YANDEX_TOKEN=' "$HUMAN4AI_HOME/.env"; then
  [ "$1" = "--station-config=$HUMAN4AI_HOME/.env" ] || exit 2
  [ "$2" = "--voice-env-file=$HUMAN4AI_HOME/.env" ] || exit 3
  grep -q '^VOICE_STATION=station-2$' "$HUMAN4AI_HOME/.env" && echo 'selected station-2' >> "$TRACE"
  grep -q '^VOICE_STATIONS=station-1:127.0.0.1:1961:speaker$' "$HUMAN4AI_HOME/.env" && echo 'stations discovered' >> "$TRACE"
  echo 'standalone CLI config' >> "$TRACE"
fi
''')
            old.write_text('#!/bin/sh\nprintf "old %s\\n" "$*" >> "$TRACE"\n')
            old.chmod(0o700)
            for tool, body in {
                'node': '''case "$1" in
*/find-stations.mjs)
  echo discover >> "$TRACE"
  printf '%s\n' 'VOICE_STATIONS=station-1:127.0.0.1:1961:speaker' 'VOICE_STATION=station-1' ;;
esac
exit 0''',
                'npm': '''case "$1" in
  ci)
    [ -f "$3/src/index.ts" ] || exit 5
    printf 'npm ci\n' >> "$TRACE"
    exit 0 ;;
  pack)
    [ "$2" = "--silent" ] || exit 8
    [ -f "$5/bin.js" ] || exit 6
    touch "$4/human4ai-fixture.tgz"
    printf 'npm pack\n' >> "$TRACE"
    printf 'human4ai-fixture.tgz\n'
    exit 0 ;;
esac
case "$6" in
  /*.tgz) [ -f "$6" ] || exit 7; printf 'npm install archive\n' >> "$TRACE" ;;
  *) printf 'npm install registry\n' >> "$TRACE" ;;
esac
mkdir -p "$3/node_modules/.bin"
cat > "$3/node_modules/.bin/human4ai-mcp" <<'BIN'
#!/bin/sh
printf 'new %s\n' "$*" >> "$TRACE"
BIN
chmod 700 "$3/node_modules/.bin/human4ai-mcp"''',
                'codex-proxy': 'printf "codex %s\\n" "$1 $2" >> "$TRACE"',
            }.items():
                path = tools / tool
                path.write_text('#!/bin/sh\n' + body + '\n')
                path.chmod(0o700)
            args = ['bash', str(script)]
            if not use_checkout:
                args.append(f'--package={archive}')
            result = subprocess.run(
                args, text=True, capture_output=True, timeout=10,
                env={**os.environ, 'PATH': str(tools) + ':' + os.environ['PATH'],
                     'HUMAN4AI_HOME': str(state), 'TRACE': str(trace)},
            )
            return result, trace.read_text().splitlines() if trace.exists() else []
