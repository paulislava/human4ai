import os
from pathlib import Path
import subprocess
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[1]


class TelegramChatIdTests(unittest.TestCase):
    def test_proxy_and_token_are_passed_to_curl_without_process_arguments(self):
        with tempfile.TemporaryDirectory() as directory:
            curl = Path(directory) / 'curl'
            script = Path(directory) / 'scripts/telegram-chat-id.mjs'
            script.parent.mkdir()
            script.write_bytes((ROOT / 'scripts/telegram-chat-id.mjs').read_bytes())
            (Path(directory) / '.env').write_text(
                'TELEGRAM_PROXY=socks5h://proxy-user:fixture-proxy@proxy.example:1080\n')
            curl.write_text('''#!/bin/sh
case "$*" in
  *fixture-proxy*|*fixtureBot*) exit 9 ;;
esac
config="$(cat)"
case "$config" in
  *'proxy = "socks5h://proxy-user:fixture-proxy@proxy.example:1080"'*) ;;
  *) exit 10 ;;
esac
case "$config" in
  *'/bot12345:fixtureBot/getMe'*) echo '{"ok":true,"result":{"username":"fixture_bot"}}' ;;
  *'/bot12345:fixtureBot/getUpdates?'*) echo '{"ok":true,"result":[{"update_id":1,"message":{"chat":{"id":777}}}]}' ;;
  *) exit 11 ;;
esac
''')
            curl.chmod(0o700)
            env = {
                **os.environ, 'PATH': directory + os.pathsep + os.environ['PATH'],
                'TELEGRAM_CAPTCHA_BOT_TOKEN': '12345:fixtureBot',
                'TELEGRAM_PROXY': 'socks5h://obsolete-proxy.example:1080',
            }
            result = subprocess.run(
                ['node', str(script), '--wait=2'],
                capture_output=True, text=True, timeout=5, env=env,
            )
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertEqual(result.stdout.strip(), '777')
            self.assertNotIn('fixture-proxy', result.stderr)
            self.assertNotIn('fixtureBot', result.stderr)
