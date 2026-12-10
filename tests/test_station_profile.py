import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[1]


class StationProfileTests(unittest.TestCase):
    @unittest.skipUnless(shutil.which('node'), 'Node.js is required by the installer')
    def test_cli_install_exports_selected_station_and_rooms_only(self):
        with tempfile.TemporaryDirectory() as temp:
            home = Path(temp)
            venv = home / '.local/share/human4ai-control/.venv/bin'
            venv.mkdir(parents=True)
            python = venv / 'python'
            python.write_text('#!/bin/sh\nexit 0\n')
            python.chmod(0o700)
            source = home / 'service.env'
            expected = 'VOICE_STATION=station-2\nVOICE_STATION_ROOMS={"station-2":"Гостиная"}\n'
            source.write_text('VOICE_YANDEX_TOKEN=fixture-secret\n' + expected, encoding='utf-8')
            result = subprocess.run(
                ['bash', str(ROOT / 'plugins/human4ai-control/scripts/install-cli.sh'),
                 '--station-config=' + str(source),
                 '--station-mcp-url=https://server.example/mcp'],
                env={**os.environ, 'HOME': str(home), 'ZDOTDIR': str(home),
                     'XDG_CONFIG_HOME': str(home / '.config')},
                text=True, capture_output=True, timeout=10,
            )
            self.assertEqual(result.returncode, 0, result.stderr)
            profile = home / '.config/human4ai/stations.env'
            self.assertEqual(profile.read_text(encoding='utf-8'),
                             expected + 'HUMAN4AI_VOICE_MCP_URL=https://server.example/mcp\n')
            self.assertEqual(profile.stat().st_mode & 0o777, 0o600)
            self.assertNotIn('fixture-secret', result.stdout + result.stderr)
