import importlib.util
import json
import os
from pathlib import Path
import tempfile
import threading
import urllib.request
import urllib.error
import io
import contextlib
import time
import unittest
from unittest.mock import patch

SCRIPT = Path(__file__).resolve().parents[1] / 'scripts/setup-credentials.py'

def load():
    spec = importlib.util.spec_from_file_location('setup_credentials', SCRIPT)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module

class CredentialTests(unittest.TestCase):
    def test_telegram_requests_proxy_when_the_network_returns_a_block_page(self):
        app = load()
        with patch.object(app, 'request_json', return_value=(451, {})):
            with self.assertRaises(app.TelegramProxyRequired):
                app.validate_credential('telegram', '12345:fixtureBot')

    def test_telegram_proxy_defaults_match_runtime(self):
        app = load()
        self.assertEqual(app.validate_proxy('http://proxy.example'), 'http://proxy.example:3128')
        self.assertEqual(app.validate_proxy('http://proxy.example:80'), 'http://proxy.example:80')
        self.assertEqual(app.validate_proxy('https://proxy.example'), 'https://proxy.example:443')
        self.assertEqual(app.validate_proxy('socks5h://proxy.example'), 'socks5h://proxy.example:1080')

    def test_docker_rejects_host_loopback_proxy(self):
        app = load()
        proxy = 'socks5h://127.0.0.1:1080'
        self.assertEqual(app.validate_proxy(proxy), proxy)
        with self.assertRaisesRegex(app.TelegramProxyRequired, 'Docker'):
            app.validate_proxy(proxy, docker=True)

    def test_browser_asks_for_proxy_after_network_failure_and_saves_only_after_validation(self):
        app = load()
        with tempfile.TemporaryDirectory() as directory, \
             patch.object(app, 'build_opener') as opener, \
             patch.object(app, 'request_telegram_proxy', create=True) as proxied, \
             patch.object(app.secrets, 'token_urlsafe', return_value='proxy-test-nonce'):
            opener.return_value.open.side_effect = urllib.error.URLError('fixture offline')
            proxied.side_effect = [
                (401, {}),
                (200, {'ok': True, 'result': {'is_bot': True}}),
            ]
            env_file = Path(directory) / '.env'
            output = io.StringIO()
            completed = []

            def run():
                with contextlib.redirect_stdout(output):
                    completed.append(app.serve('telegram', env_file, open_browser=False, timeout=3))

            thread = threading.Thread(target=run, daemon=True)
            thread.start()
            for _ in range(100):
                if output.getvalue():
                    break
                time.sleep(0.01)
            origin = output.getvalue().strip().split()[-1].rsplit('/', 1)[0]
            headers = {'Content-Type': 'application/json', 'Origin': origin, 'X-Setup-Nonce': 'proxy-test-nonce'}

            def submit(**values):
                request = urllib.request.Request(origin + '/submit',
                    data=json.dumps({'credential': '12345:fixtureBot', **values}).encode(), headers=headers)
                try:
                    response = urllib.request.urlopen(request)
                except urllib.error.HTTPError as error:
                    response = error
                with response:
                    return response.code, json.load(response)

            status, failure = submit()
            self.assertEqual(status, 400)
            self.assertTrue(failure.get('proxyRequired'), failure)
            self.assertFalse(env_file.exists())
            self.assertEqual(submit(proxy='socks5h://proxy.example:1080')[0], 400)
            self.assertFalse(env_file.exists())
            self.assertEqual(submit(proxy='socks5h://proxy.example:1080')[0], 200)
            thread.join(4)
            self.assertEqual(completed, [True])
            self.assertEqual(proxied.call_count, 2)
            self.assertEqual(env_file.read_text().splitlines(), [
                'TELEGRAM_CAPTCHA_BOT_TOKEN=12345:fixtureBot', 'TELEGRAM_PROXY=socks5h://proxy.example:1080'])
            self.assertEqual(env_file.stat().st_mode & 0o777, 0o600)

    def test_yandex_form_links_to_oauth_and_keeps_telegram_separate(self):
        from html.parser import HTMLParser
        from urllib.parse import parse_qs, urlsplit

        class LinkParser(HTMLParser):
            def __init__(self):
                super().__init__()
                self.links = []

            def handle_starttag(self, tag, attrs):
                if tag == 'a':
                    self.links.append(dict(attrs))

        app = load()
        yandex, telegram = LinkParser(), LinkParser()
        yandex.feed(app.page('yandex', 'fixture'))
        telegram.feed(app.page('telegram', 'fixture'))
        link, = yandex.links
        location = urlsplit(link['href'])
        self.assertEqual((location.hostname, location.path), ('oauth.yandex.ru', '/authorize'))
        self.assertEqual(parse_qs(location.query)['response_type'], ['token'])
        self.assertTrue(parse_qs(location.query)['client_id'][0])
        self.assertEqual(link['target'], '_blank')
        self.assertIn('noreferrer', link['rel'].split())
        self.assertEqual(telegram.links, [])

    def test_yandex_url_extracts_token_and_validates_glagol(self):
        app = load()
        responses = [
            (200, {'devices': [{'name': 'гостиная', 'quasar_info': {'device_id': 'station', 'platform': 'speaker'}}]}),
            (200, {'token': 'connection-secret'}),
        ]
        with patch.object(app, 'request_json', side_effect=responses) as request:
            token = app.validate_credential('yandex', 'https://music.yandex.ru/#access_token=test-token&expires_in=10')
        self.assertEqual(token, 'test-token')
        self.assertEqual(request.call_count, 2)
        self.assertIn('device_id=station', request.call_args.args[0])

    def test_yandex_uses_quasar_metadata_when_iot_returns_no_station_ids(self):
        app = load()
        responses = [
            (200, {'devices': []}),
            (200, {'devices': [{'quasar_info': {'device_id': 'fixture-id', 'platform': 'fixture'}}]}),
            (200, {'token': 'proof'}),
        ]
        with patch.object(app, 'request_json', side_effect=responses) as request:
            self.assertEqual(app.validate_credential('yandex', 'fixture-token'), 'fixture-token')
        self.assertEqual(request.call_count, 3)
        self.assertIn('iot.quasar.yandex.ru', request.call_args_list[1].args[0])

    def test_yandex_rejects_saving_when_glagol_cannot_be_verified(self):
        app = load()
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / '.env'
            path.write_text('VOICE_YANDEX_TOKEN=old\n')
            with patch.object(app, 'request_json', side_effect=[(200, {'devices': []}), (200, {'devices': []})]):
                with self.assertRaisesRegex(app.ValidationError, 'Glagol'):
                    app.store_validated(path, 'yandex', 'fixture-token')
            self.assertEqual(path.read_text(), 'VOICE_YANDEX_TOKEN=old\n')

    def test_invalid_credentials_never_update_env(self):
        app = load()
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / '.env'
            path.write_text('VOICE_YANDEX_TOKEN=old\nKEEP=value\n')
            with patch.object(app, 'request_json', return_value=(403, {})):
                with self.assertRaises(app.ValidationError):
                    app.store_validated(path, 'yandex', 'bad-token')
            self.assertEqual(path.read_text(), 'VOICE_YANDEX_TOKEN=old\nKEEP=value\n')

    def test_valid_telegram_persists_atomically_with_private_permissions(self):
        app = load()
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / '.env'
            path.write_text('KEEP=value\nTELEGRAM_CAPTCHA_BOT_TOKEN=old\n')
            with patch.object(app, 'request_json', return_value=(200, {'ok': True, 'result': {'is_bot': True}})):
                app.store_validated(path, 'telegram', '12345:abcdef')
            self.assertEqual(path.read_text(), 'KEEP=value\nTELEGRAM_CAPTCHA_BOT_TOKEN=12345:abcdef\n')
            self.assertEqual(path.stat().st_mode & 0o777, 0o600)

    def test_form_submits_secrets_in_post_body_even_without_javascript(self):
        from html.parser import HTMLParser

        class FormParser(HTMLParser):
            forms = []

            def handle_starttag(self, tag, attrs):
                if tag == 'form':
                    self.forms.append(dict(attrs))

        parser = FormParser()
        parser.feed(load().page('yandex', 'fixture'))
        self.assertEqual(len(parser.forms), 1)
        self.assertEqual(parser.forms[0].get('method', 'get').lower(), 'post')
        self.assertEqual(parser.forms[0].get('action'), '/submit')

    def test_browser_form_requires_nonce_and_keeps_token_out_of_response(self):
        app = load()
        with tempfile.TemporaryDirectory() as directory, \
             patch.object(app, 'request_json', return_value=(200, {'ok': True, 'result': {'is_bot': True}})), \
             patch.object(app.secrets, 'token_urlsafe', return_value='test-nonce'):
            output = io.StringIO()
            results = []
            def run():
                with contextlib.redirect_stdout(output):
                    results.append(app.serve('telegram', Path(directory) / '.env', open_browser=False, timeout=5))
            thread = threading.Thread(target=run)
            thread.start()
            for _ in range(100):
                if output.getvalue():
                    break
                time.sleep(0.01)
            url = output.getvalue().strip().split()[-1]
            origin = url.rsplit('/', 1)[0]
            with urllib.request.urlopen(url) as response:
                page = response.read().decode()
                self.assertIn('Подключить Telegram', page)
            data = json.dumps({'credential': '12345:secret-value'}).encode()
            unauthorized = urllib.request.Request(origin + '/submit', data=data,
                headers={'Content-Type': 'application/json', 'Origin': origin})
            with self.assertRaises(urllib.error.HTTPError) as error:
                urllib.request.urlopen(unauthorized)
            self.assertEqual(error.exception.code, 403)
            self.assertFalse((Path(directory) / '.env').exists())
            authorized = urllib.request.Request(origin + '/submit', data=data,
                headers={'Content-Type': 'application/json', 'Origin': origin, 'X-Setup-Nonce': 'test-nonce'})
            with urllib.request.urlopen(authorized) as response:
                self.assertNotIn(b'secret-value', response.read())
            thread.join(3)
            self.assertEqual(results, [True])
            self.assertNotIn('secret-value', output.getvalue())

    def test_invalid_oauth_origin_rejected(self):
        app = load()
        with self.assertRaises(app.ValidationError):
            app.validate_credential('yandex', 'https://attacker.invalid/#access_token=secret')

if __name__ == '__main__':
    unittest.main()
