from pathlib import Path
import os
import json
import plistlib
import pwd
import subprocess
import tempfile
import sys
import unittest

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "client"))
from install_bridge_service import service_spec


class BridgeSetupTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.dir = Path(self.temp.name)
        self.server = self.dir / "server.env"
        self.client = self.dir / "bridge.env"
        self.server.write_text(
            'VOICE_CLIENT_TOKENS=other-client-token:remote\n'
            'VOICE_YANDEX_TOKEN=fixture-yandex-token\n'
            'VOICE_STATIONS=foreign:10.5.0.2:1961:yandexstation:foreign\n'
            'VOICE_STATION=living-room\n'
            'VOICE_STATION_NAMES=living-room:гостиная\n'
            "VOICE_STATION_ROOMS='{\"living-room\":\"Гостиная #1\"}'\n"
            'TELEGRAM_CAPTCHA_BOT_TOKEN=fixture-telegram\n'
            'MCP_TOKEN=fixture-mcp\n',
            encoding="utf-8",
        )

    def prepare_config(self, *args):
        return subprocess.run([
            "python3", str(ROOT / "client/prepare-bridge.py"),
            "--server-env", str(self.server),
            "--output", str(self.client),
            "--server-url", "https://human4ai.example/",
            *args,
        ], text=True, capture_output=True)

    def test_prepares_private_bridge_config_and_reuses_registration(self):
        original = self.server.read_text(encoding="utf-8")
        first = self.prepare_config()
        self.assertEqual(first.returncode, 0, first.stderr)
        first_server = self.server.read_text(encoding="utf-8")
        client = dict(line.split("=", 1) for line in self.client.read_text(encoding="utf-8").splitlines())
        token = client["HUMAN4AI_VOICE_CLIENT_TOKEN"]
        self.assertGreaterEqual(len(token), 32)
        client_id = client["HUMAN4AI_CLIENT_ID"]
        self.assertIn(f"VOICE_CLIENT_TOKENS=other-client-token:remote,{token}:{client_id}\n", first_server)
        self.assertIn(original.split("\n", 1)[1], first_server)
        self.assertEqual(client["HUMAN4AI_URL"], "https://human4ai.example")
        self.assertEqual(client["VOICE_YANDEX_TOKEN"], "fixture-yandex-token")
        self.assertEqual(json.loads(client["VOICE_STATION_ROOMS"]), {"living-room": "Гостиная #1"})
        self.assertNotIn("VOICE_STATIONS", client)
        self.assertNotIn("MCP_TOKEN", client)
        self.assertEqual(self.client.stat().st_mode & 0o777, 0o600)
        self.assertNotIn(token, first.stdout + first.stderr)
        second = self.prepare_config()
        self.assertEqual(second.returncode, 0, second.stderr)
        self.assertEqual(self.server.read_text(encoding="utf-8"), first_server)
        self.assertIn(token, self.client.read_text(encoding="utf-8"))

    def test_refuses_plain_http_to_remote_service_before_changing_configuration(self):
        before = self.server.read_bytes()
        result = self.prepare_config("--server-url", "http://10.0.0.2:4020")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("HTTPS", result.stderr)
        self.assertFalse(self.client.exists())
        self.assertEqual(self.server.read_bytes(), before)

    def test_default_ids_are_unique_per_bridge_config_path(self):
        self.assertEqual(self.prepare_config().returncode, 0)
        first = self.client.read_bytes()
        self.client = self.dir / "another-bridge.env"
        self.assertEqual(self.prepare_config().returncode, 0)
        second = self.client.read_bytes()
        first_id = next(line for line in first.splitlines() if line.startswith(b"HUMAN4AI_CLIENT_ID="))
        second_id = next(line for line in second.splitlines() if line.startswith(b"HUMAN4AI_CLIENT_ID="))
        self.assertNotEqual(first_id, second_id)
        self.assertEqual(self.prepare_config().returncode, 0)
        self.assertEqual(self.client.read_bytes(), second)

    def test_dry_run_produces_installable_system_service_plan_without_secrets(self):
        self.client.write_text(
            "HUMAN4AI_URL=https://human4ai.example\n"
            "HUMAN4AI_VOICE_CLIENT_TOKEN=fixture-bridge-token\n"
            "HUMAN4AI_CLIENT_ID=local-voice\n"
            "VOICE_YANDEX_TOKEN=fixture-yandex-token\n",
            encoding="utf-8",
        )
        self.client.chmod(0o600)
        for platform, service in (("linux", "systemd"), ("darwin", "launchd")):
            with self.subTest(platform=platform):
                result = subprocess.run(
                    ["bash", str(ROOT / "client/install-service.sh"),
                     "--config", str(self.client), "--dry-run", "--platform", platform],
                    text=True, capture_output=True,
                )
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertIn(service, result.stdout)
                self.assertNotIn("fixture-", result.stdout + result.stderr)

    def test_system_service_loads_private_configuration_and_drops_privileges(self):
        release = Path("/opt/human4ai-voice-bridge/releases/test")
        node = "/usr/bin/node"
        linux_path, linux = service_spec("linux", node, release)
        self.assertEqual(linux_path.parent, Path("/etc/systemd/system"))
        self.assertIn(b"DynamicUser=yes", linux)
        self.assertIn(b"EnvironmentFile=/opt/human4ai-voice-bridge/releases/test/.env", linux)
        self.assertIn(b"WantedBy=multi-user.target", linux)
        self.assertIn(b"ExecStart=/usr/bin/node /opt/human4ai-voice-bridge/releases/test/dist/voice/client.js", linux)

        mac_path, mac = service_spec("darwin", node, release, os.getuid() or pwd.getpwnam("nobody").pw_uid)
        self.assertEqual(mac_path.parent, Path("/Library/LaunchDaemons"))
        daemon = plistlib.loads(mac)
        self.assertNotEqual(daemon["UserName"], "root")
        self.assertEqual(daemon["ProgramArguments"], [node, str(release / "dist/voice/client.js")])
        self.assertEqual(daemon["EnvironmentVariables"]["DOTENV_CONFIG_PATH"], str(release / ".env"))
        self.assertTrue(daemon["KeepAlive"])
        self.assertTrue(daemon["RunAtLoad"])
