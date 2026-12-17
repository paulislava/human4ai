import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[1]


class StartBridgeTests(unittest.TestCase):
    def run_setup(self, mode, url=None, *, existing_service=False):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            for name in ('start.sh', '.env.example'):
                shutil.copyfile(ROOT / name, root / name)
            (root / 'bin').mkdir()
            (root / 'client').mkdir()
            for name, source in {
                'docker': '''echo docker "$@" >> "$TRACE_FILE"
if [ "$*" = "compose ps --status running --quiet" ] && [ "$EXISTING_SERVICE" = 1 ]; then
    echo existing-container
fi''',
                "curl": 'echo health >> "$TRACE_FILE"; echo ok',
                'python3': '''echo prepare "$@" >> "$TRACE_FILE"
case "$*" in *setup-credentials.py*) exit 1 ;; esac''',
                'node': 'echo node "$@" >> "$TRACE_FILE"; echo 12345',
            }.items():
                path = root / 'bin' / name
                path.write_text('#!/bin/sh\n' + source + '\n')
                path.chmod(0o755)
            (root / 'client/install-service.sh').write_text(
                '#!/bin/bash\necho install "$@" >> "$TRACE_FILE"\n'
            )
            trace = root / 'calls'
            args = [
                'bash', str(root / 'start.sh'), '--non-interactive', '--skip-mcp',
                '--skip-service', '--skip-stations', '--port=44020', f'--voice-bridge={mode}',
            ]
            if url:
                args.append(f'--public-url={url}')
            if existing_service:
                args += ['--telegram-token=testing', '--credentials-browser=yandex']
            result = subprocess.run(args, cwd=root, text=True, capture_output=True, env={
                **os.environ, 'PATH': str(root / 'bin') + ':' + os.environ['PATH'],
                'TRACE_FILE': str(trace),
                'EXISTING_SERVICE': '1' if existing_service else '0',
            }, timeout=15)
            reads = trace.read_text().splitlines() if trace.exists() else []
            config = root / '.env'
            if config.exists():
                reads.extend(line for line in config.read_text().splitlines()
                             if line.startswith('VOICE_BRIDGE_ENABLED='))
            return result, reads

    def test_current_machine_uses_direct_connection_even_with_legacy_local_flag(self):
        for mode in ('local', 'off'):
            with self.subTest(mode=mode):
                result, trace = self.run_setup(mode)
                self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
                self.assertIn('docker compose up -d --build', trace)
                self.assertIn('health', trace)
                self.assertIn('VOICE_BRIDGE_ENABLED=false', trace)
                self.assertFalse(any(line.startswith(('prepare ', 'install ')) for line in trace))

    def test_remote_prepares_private_config_without_starting_local_service(self):
        result, trace = self.run_setup('remote', 'https://human4ai.example')
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        prepare = next(line for line in trace if line.startswith('prepare '))
        self.assertIn('--server-url https://human4ai.example', prepare)
        self.assertNotIn('--same-host', prepare)
        self.assertIn('VOICE_BRIDGE_ENABLED=true', trace)
        self.assertFalse(any(line.startswith('install ') for line in trace))

    def test_cancelled_yandex_form_keeps_existing_docker_service_running(self):
        result, trace = self.run_setup('off', existing_service=True)
        self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
        self.assertTrue(any('setup-credentials.py --kind yandex' in line for line in trace))
        self.assertFalse(any(line.startswith(('docker compose stop', 'node ')) for line in trace), trace)
