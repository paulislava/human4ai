import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[1]


class NpmSetupTests(unittest.TestCase):
    def test_upgrade_stages_new_package_and_stops_verified_old_daemon(self):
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
            (cli / 'install-cli.sh').write_text('exit 0\n')
            old.write_text('#!/bin/sh\nprintf "old %s\\n" "$*" >> "$TRACE"\n')
            old.chmod(0o700)
            for tool, body in {
                'node': 'exit 0',
                'npm': '''printf 'npm install\n' >> "$TRACE"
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
            result = subprocess.run(
                ['bash', str(script)], text=True, capture_output=True, timeout=10,
                env={**os.environ, 'PATH': str(tools) + ':' + os.environ['PATH'],
                     'HUMAN4AI_HOME': str(state), 'TRACE': str(trace)},
            )
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertEqual(trace.read_text().splitlines(),
                             ['npm install', 'new --status', 'new --stop', 'codex mcp add'])
