import contextlib
import importlib.util
import io
import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

PATH = Path(__file__).resolve().parents[1] / 'scripts/yandex-device-flow.py'
spec = importlib.util.spec_from_file_location('device_flow', PATH)
m = importlib.util.module_from_spec(spec)
spec.loader.exec_module(m)


class DeviceFlowTests(unittest.TestCase):
    def test_authorize_polls_and_saves_even_when_glagol_forbidden(self):
        calls = []
        def request(url, data=None, token=None):
            calls.append((url, data, token))
            if url.endswith('/device/code'):
                return 200, {'device_code': 'DEVICE_SECRET', 'user_code': 'CODE', 'expires_in': 60, 'interval': 1}
            if url.endswith('/token') and 'oauth.yandex.ru' in url:
                if sum('oauth.yandex.ru/token' in c[0] for c in calls) == 1:
                    return 400, {'error': 'authorization_pending'}
                return 200, {'access_token': 'ACCESS_SECRET', 'refresh_token': 'REFRESH_SECRET'}
            if url.endswith('/user/info'):
                return 200, {'devices': [{'name': 'Кухня', 'quasar_info': {'device_id': 'station-id', 'platform': 'yandexstation'}}]}
            return 403, {'error': 'SECRET_ERROR'}
        with tempfile.TemporaryDirectory() as directory, patch.object(m, 'request_json', side_effect=request), patch.object(m.time, 'sleep'), patch.dict(os.environ, {'YANDEX_OAUTH_CLIENT_SECRET': 'CLIENT_SECRET'}):
            path = Path(directory) / 'token.json'
            output = io.StringIO()
            with contextlib.redirect_stdout(output), contextlib.redirect_stderr(output):
                result = m.main(['--output', str(path)])
            self.assertEqual(result, 0)
            self.assertEqual(json.loads(path.read_text())['refresh_token'], 'REFRESH_SECRET')
            self.assertEqual(path.stat().st_mode & 0o777, 0o600)
            self.assertNotIn('CLIENT_SECRET', path.read_text())
            self.assertIn('403', output.getvalue())
            self.assertIn('Кухня', output.getvalue())
            for secret in ('DEVICE_SECRET', 'ACCESS_SECRET', 'REFRESH_SECRET', 'CLIENT_SECRET', 'SECRET_ERROR'):
                self.assertNotIn(secret, output.getvalue())
            self.assertEqual(calls[0][1]['scope'], 'iot:view iot:control')
            self.assertEqual(calls[0][1]['client_id'], '548110f5d5f143aeac97cc85598423b2')
            self.assertEqual(calls[1][1]['grant_type'], 'device_code')

    def test_check_reports_forbidden_and_rejects_ambiguous_name(self):
        data = {'devices': [{'name': 'Кухня', 'quasar_info': {'device_id': i, 'platform': 'p'}} for i in ('a', 'b')]}
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / 'token.json'
            path.write_text(json.dumps({'access_token': 'SECRET'}))
            with patch.object(m, 'request_json', return_value=(200, data)), contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(io.StringIO()):
                self.assertNotEqual(m.main(['--check', str(path), '--station', 'Кухня']), 0)
            with patch.object(m, 'request_json', side_effect=[(200, data), (403, {})]), contextlib.redirect_stdout(io.StringIO()) as output:
                self.assertNotEqual(m.main(['--check', str(path), '--station', 'a']), 0)
                self.assertIn('403', output.getvalue())
                self.assertNotIn('SECRET', output.getvalue())

    def test_check_uses_quasar_station_metadata_after_iot_probe(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / 'token.json'
            path.write_text(json.dumps({'access_token': 'SECRET'}))
            responses = [(200, {'devices': []}), (200, {'devices': [{'name': 'Зал', 'quasar_info': {'device_id': 'station', 'platform': 'p'}}]}), (200, {'token': 'GLAGOL_SECRET'})]
            with patch.object(m, 'request_json', side_effect=responses) as request, contextlib.redirect_stdout(io.StringIO()) as output:
                self.assertEqual(m.main(['--check', str(path)]), 0)
                self.assertIn('Зал', output.getvalue())
                self.assertNotIn('GLAGOL_SECRET', output.getvalue())
                self.assertIn('iot.quasar.yandex.ru', request.call_args_list[1].args[0])

    def test_expired_code_never_writes_file(self):
        with tempfile.TemporaryDirectory() as directory, patch.dict(os.environ, {'YANDEX_OAUTH_CLIENT_SECRET': 'secret'}), patch.object(m, 'request_json', return_value=(200, {'device_code':'d', 'user_code':'u', 'expires_in': 0, 'interval': 1})), contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(io.StringIO()):
            path = Path(directory) / 'token.json'
            self.assertNotEqual(m.main(['--output', str(path)]), 0)
            self.assertFalse(path.exists())

if __name__ == '__main__':
    unittest.main()
