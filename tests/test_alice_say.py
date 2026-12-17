from contextlib import redirect_stdout
import importlib.util
import io
import os
import runpy
import sys
from pathlib import Path
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch


SCRIPT = Path(__file__).resolve().parents[1] / 'plugins' / 'human4ai-control' / 'scripts' / 'alice_say.py'


def script_environment(runtime):
    return {'ASSISTANT_RUNTIME': str(runtime), 'XDG_CONFIG_HOME': str(runtime)}


def load_script(runtime):
    with patch.dict(os.environ, script_environment(runtime), clear=True):
        spec = importlib.util.spec_from_file_location('alice_say', SCRIPT)
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        return module


class AliceSayTests(unittest.TestCase):
    def test_config_selection_and_remote_number_delivery(self):
        with tempfile.TemporaryDirectory() as directory:
            Path(directory, 'config').write_text(
                'YANDEX_TOKEN=test-token\nHUMAN4AI_TOKEN=test-human\nSTATION_NAMES=id-1:Кухня\n', encoding='utf-8'
            )
            app = load_script(directory)
            self.assertEqual(app.YANDEX_TOKEN, 'test-token')
            with patch.object(app, 'remote_stations', return_value=[{'deviceId': 'id-1', 'label': 'Кухня'}]), \
                 patch.object(app, 'notify_station', return_value=False) as local, \
                 patch.object(app, 'notify_human4ai', return_value=True) as remote:
                self.assertTrue(app.say_with_target('Привет', '1'))
                local.assert_called_once_with('Привет', device_id='id-1')
                remote.assert_called_once_with('Привет', station='id-1')

    def test_shared_default_is_resolved_on_human4ai_without_local_playback(self):
        with tempfile.TemporaryDirectory() as directory:
            Path(directory, 'config').write_text(
                'HUMAN4AI_TOKEN=test-human\nSTATION_ID=old-local-default\n', encoding='utf-8'
            )
            app = load_script(directory)
            with patch.object(app, 'notify_station') as local, \
                 patch.object(app, 'notify_human4ai', return_value=True) as remote:
                self.assertTrue(app.say_with_target('Привет'))
                local.assert_not_called()
                remote.assert_called_once_with('Привет', station=None)

    def test_shared_default_does_not_retry_on_another_station(self):
        with tempfile.TemporaryDirectory() as directory:
            Path(directory, 'config').write_text('HUMAN4AI_TOKEN=test-human\n', encoding='utf-8')
            app = load_script(directory)
            with patch.object(app, 'notify_station') as local, \
                 patch.object(app, 'notify_human4ai', return_value=False):
                self.assertFalse(app.say_with_target('Привет'))
                local.assert_not_called()

    def test_session_override_is_used_by_alice_say_and_explicit_device_wins(self):
        with tempfile.TemporaryDirectory() as directory:
            app = load_script(directory)
            with patch.dict(os.environ, {'HUMAN4AI_STATION': 'гостиная'}), \
                 patch.object(app, 'resolve_device_arg', side_effect=lambda value: 'id-' + value) as resolve, \
                 patch.object(app, 'notify_station', return_value=True) as local:
                self.assertTrue(app.say_with_target('Привет'))
                self.assertTrue(app.say_with_target('Привет', 'кабинет'))
                self.assertEqual([call.args[0] for call in resolve.call_args_list], ['гостиная', 'кабинет'])
                self.assertEqual([call.kwargs['device_id'] for call in local.call_args_list], ['id-гостиная', 'id-кабинет'])

    def test_mcp_token_used_when_rest_token_not_configured(self):
        with tempfile.TemporaryDirectory() as directory:
            Path(directory, 'config').write_text('HUMAN4AI_MCP_TOKEN=test-mcp\n', encoding='utf-8')
            app = load_script(directory)
            with patch.object(app._S, 'post') as post, patch.object(app, 'notify_station') as local:
                post.return_value.json.return_value = {'result': {'structuredContent': {'ok': True}}}
                self.assertTrue(app.say_with_target('Привет'))
                local.assert_not_called()
                self.assertEqual(post.call_args.args[0], app.HUMAN4AI_URL + '/mcp')
                self.assertEqual(post.call_args.kwargs['headers']['Authorization'], 'Bearer test-mcp')
                self.assertEqual(post.call_args.kwargs['json']['params']['arguments']['text'], 'Привет')
                self.assertNotIn('station', post.call_args.kwargs['json']['params']['arguments'])

    def test_remote_voice_cli_forwards_session_thread(self):
        with tempfile.TemporaryDirectory() as directory:
            app = load_script(directory)
            for token, mcp in [('HUMAN4AI_TOKEN', False), ('HUMAN4AI_MCP_TOKEN', True)]:
                with self.subTest(token=token), \
                     patch.object(app, token, 'test-token'), \
                     patch.dict(os.environ, {'HUMAN4AI_THREAD_ID': 'conversation-1'}), \
                     patch.object(app._S, 'post') as post:
                    post.return_value.json.return_value = (
                        {'result': {'structuredContent': {'ok': True}}} if mcp else {'ok': True}
                    )
                    self.assertTrue(app.notify_human4ai('Привет'))
                    payload = post.call_args.kwargs['json']
                    args = payload['params']['arguments'] if mcp else payload
                    self.assertEqual(args.get('thread_id'), 'conversation-1')

    def test_mcp_token_stays_paired_with_configured_endpoint(self):
        with tempfile.TemporaryDirectory() as directory:
            Path(directory, 'config').write_text(
                'HUMAN4AI_TOKEN=legacy-rest\nHUMAN4AI_URL=https://legacy.example\n'
                'HUMAN4AI_MCP_TOKEN=test-mcp\nHUMAN4AI_MCP_URL=https://custom.example/mcp\n',
                encoding='utf-8',
            )
            app = load_script(directory)
            with patch.object(app._S, 'post') as post:
                post.return_value.json.return_value = {'result': {'structuredContent': {'ok': True}}}
                self.assertTrue(app.say_with_target('Привет'))
                self.assertEqual(post.call_args.args[0], 'https://custom.example/mcp')
                self.assertEqual(post.call_args.kwargs['headers'], {'Authorization': 'Bearer test-mcp'})
                self.assertNotIn('also_telegram', post.call_args.kwargs['json']['params']['arguments'])

    def test_mcp_numeric_label_cannot_select_the_wrong_station(self):
        with tempfile.TemporaryDirectory() as directory:
            app = load_script(directory)
            with patch.object(app, 'HUMAN4AI_MCP_TOKEN', 'test-mcp'), \
                 patch.object(app, 'remote_stations', return_value=[{'label': ' 2 '}, {'label': 'Кухня'}]), \
                 patch.object(app, 'notify_human4ai') as notify:
                with self.assertRaises(SystemExit):
                    app.say_with_target('Привет', '1')
                notify.assert_not_called()

    def test_mcp_blank_label_does_not_fall_back_to_default(self):
        with tempfile.TemporaryDirectory() as directory:
            app = load_script(directory)
            with patch.object(app, 'HUMAN4AI_MCP_TOKEN', 'test-mcp'), \
                 patch.object(app, 'remote_stations', return_value=[{'label': '   '}]), \
                 patch.object(app, 'notify_human4ai') as notify:
                with self.assertRaises(SystemExit):
                    app.say_with_target('Привет', '1')
                notify.assert_not_called()

    def test_installed_cli_preserves_explicit_local_selection(self):
        with tempfile.TemporaryDirectory() as directory:
            app = load_script(directory)
            stations = [{'device_id': 'local-id', 'label': 'Кухня'}]
            with patch.object(app, 'HUMAN4AI_MCP_TOKEN', 'test-mcp'), \
                 patch.object(app, 'HUMAN4AI_MCP_URL', 'https://custom.example/mcp'), \
                 patch.object(app, 'YANDEX_TOKEN', 'test-yandex'), \
                 patch.object(app, 'remote_stations', return_value=[{'label': 'Гостиная'}]), \
                 patch.object(app, 'list_stations', return_value=stations), \
                 patch.object(app, 'notify_station', return_value=True) as local, \
                 patch.object(app, 'notify_human4ai') as remote:
                self.assertTrue(app.say_with_target('Привет', 'Кухня'))
                local.assert_called_once_with('Привет', device_id='local-id')
                remote.assert_not_called()

    def test_private_profile_routes_rooms_and_preserves_legacy_device_alias(self):
        with tempfile.TemporaryDirectory() as directory:
            profile = Path(directory, 'human4ai', 'stations.env')
            profile.parent.mkdir()
            profile.write_text(
                'VOICE_STATION=office-speaker # выбор настроен\n'
                'VOICE_STATION_ROOMS={"kitchen-speaker":"Кухня","office-speaker":"Кухня"}\n'
                'VOICE_STATION_NAMES=kitchen-speaker:Моя колонка\n',
                encoding='utf-8',
            )
            profile.chmod(0o600)
            Path(directory, 'config').write_text('STATION_NAMES=third-speaker:Старый алиас\n', encoding='utf-8')
            app = load_script(directory)
            with patch.object(app, '_discover_all', return_value={}), \
                 patch.object(app, 'notify_station', return_value=True) as local:
                self.assertTrue(app.say_with_target('Привет'))
                with self.assertRaisesRegex(SystemExit, 'неоднозначно'):
                    app.say_with_target('Привет', 'КУХНЯ')
                self.assertTrue(app.say_with_target('Привет', 'Моя колонка'))
                self.assertTrue(app.say_with_target('Привет', 'Старый алиас'))
                self.assertEqual(
                    [call.kwargs['device_id'] for call in local.call_args_list],
                    ['office-speaker', 'kitchen-speaker', 'third-speaker'],
                )

    def write_station_profile(self, directory, contents):
        profile = Path(directory, 'human4ai', 'stations.env')
        profile.parent.mkdir(exist_ok=True)
        profile.write_text(contents, encoding='utf-8')
        profile.chmod(0o600)
        return profile

    def test_npm_profile_uses_private_runtime_token_and_default_device(self):
        with tempfile.TemporaryDirectory() as directory:
            runtime_env = Path(directory, '.env # npm')
            marker = Path(directory, 'unexpected')
            runtime_env.write_text(
                f'VOICE_YANDEX_TOKEN="npm-yandex-token" # комментарий\n'
                f'HUMAN4AI_MCP_TOKEN=must-not-import\n'
                f'VOICE_STATION=must-not-import\n'
                f'UNRELATED=$(touch "{marker}")\n',
                encoding='utf-8',
            )
            runtime_env.chmod(0o600)
            self.write_station_profile(directory, f'HUMAN4AI_VOICE_ENV_FILE={runtime_env}\nVOICE_STATION=office\n')
            Path(directory, 'config').write_text('YANDEX_TOKEN=legacy-token\n', encoding='utf-8')

            app = load_script(directory)
            station = {'device_id': 'office', 'platform': 'yandexmini'}
            with patch.object(app, '_resolve_station', return_value=station) as resolve, \
                 patch.object(app._S, 'get') as get, \
                 patch.object(app, '_local_say', return_value=True) as say:
                get.return_value.ok = True
                get.return_value.json.return_value = {'token': 'glagol-fixture'}
                self.assertTrue(app.say_with_target('Привет'))
                resolve.assert_called_once_with('office')
                self.assertEqual(get.call_args.kwargs['headers']['Authorization'], 'Oauth npm-yandex-token')
                say.assert_called_once_with(station, 'glagol-fixture', 'Привет')
                self.assertFalse(marker.exists())

    def test_npm_runtime_token_requires_private_regular_file(self):
        with tempfile.TemporaryDirectory() as directory:
            public = Path(directory, 'public.env')
            public.write_text('VOICE_YANDEX_TOKEN=fixture-token\n', encoding='utf-8')
            public.chmod(0o644)
            private = Path(directory, 'private.env')
            private.write_text('VOICE_YANDEX_TOKEN=fixture-token\n', encoding='utf-8')
            private.chmod(0o600)
            symlink = Path(directory, 'symlink.env')
            symlink.symlink_to(private)
            pipe = Path(directory, 'pipe.env')
            os.mkfifo(pipe, mode=0o600)
            for runtime_env in (public, symlink, pipe, directory):
                with self.subTest(runtime_env=runtime_env):
                    self.write_station_profile(directory, f'HUMAN4AI_VOICE_ENV_FILE={runtime_env}\nVOICE_STATION=office\n')
                    app = load_script(directory)
                    with patch.object(app, '_resolve_station') as resolve:
                        self.assertFalse(app.say_with_target('Привет'))
                        resolve.assert_not_called()

    def test_npm_devices_online_lists_configured_cloud_and_lan_stations(self):
        with tempfile.TemporaryDirectory() as directory:
            runtime_env = Path(directory, '.env')
            runtime_env.write_text('VOICE_YANDEX_TOKEN=fixture-token\n', encoding='utf-8')
            runtime_env.chmod(0o600)
            self.write_station_profile(
                directory,
                f'HUMAN4AI_VOICE_ENV_FILE={runtime_env}\nVOICE_STATION=office\n'
                'VOICE_STATION_NAMES=office:Моя колонка\nVOICE_STATION_ROOMS={"office":"Кабинет"}\n',
            )
            lan_station = SimpleNamespace(
                properties={b'deviceId': b'lan', b'platform': b'yandexmini'},
                port=1961, parsed_addresses=lambda: ['192.0.2.1'],
            )
            fake_browser = SimpleNamespace(
                Zeroconf=lambda: SimpleNamespace(get_service_info=lambda *args, **kwargs: lan_station, close=lambda: None),
                ServiceBrowser=lambda zc, type_, listener: listener.add_service(zc, type_, 'lan-station'),
            )
            with patch.dict(os.environ, {**script_environment(directory), 'STATION_DISCOVER_TIMEOUT': '0'}, clear=True), \
                 patch.dict(sys.modules, {'zeroconf': fake_browser}), \
                 patch.object(sys, 'argv', [str(SCRIPT), '--devices-online']), \
                 patch('requests.Session') as session, redirect_stdout(io.StringIO()) as stdout:
                session.return_value.get.return_value.json.return_value = {
                    'devices': [{'name': 'Гостиная', 'quasar_info': {'device_id': 'hall', 'platform': 'yandexmidi'}}],
                }
                with self.assertRaises(SystemExit) as result:
                    runpy.run_path(str(SCRIPT), run_name='__main__')
                self.assertEqual(result.exception.code, 0)
                self.assertIn('Кабинет\n  3) Моя колонка · Алиса office', stdout.getvalue())
                self.assertIn('Гостиная · Алиса hall', stdout.getvalue())
                self.assertIn('yandexmini · Алиса lan', stdout.getvalue())
                self.assertNotIn('fixture-token', stdout.getvalue())
                session.return_value.post.assert_not_called()

    def test_http_configuration_never_uses_stale_npm_runtime_token(self):
        with tempfile.TemporaryDirectory() as directory:
            runtime_env = Path(directory, '.env')
            runtime_env.write_text('VOICE_YANDEX_TOKEN=stale-npm-token\n', encoding='utf-8')
            runtime_env.chmod(0o600)
            self.write_station_profile(directory, f'HUMAN4AI_VOICE_ENV_FILE={runtime_env}\n')
            Path(directory, 'config').write_text(
                'HUMAN4AI_MCP_TOKEN=fixture-mcp\nYANDEX_TOKEN=legacy-yandex-token\n', encoding='utf-8',
            )
            self.assertEqual(load_script(directory).YANDEX_TOKEN, 'legacy-yandex-token')

    def test_http_profile_matches_its_mcp_endpoint_before_using_default(self):
        with tempfile.TemporaryDirectory() as directory:
            Path(directory, 'config').write_text(
                'HUMAN4AI_MCP_TOKEN=fixture-mcp\nHUMAN4AI_MCP_URL=https://current.example/mcp\n',
                encoding='utf-8',
            )
            for url, expected in (('https://current.example/mcp', 'office'), ('https://old.example/mcp', None), ('', None)):
                with self.subTest(bound_endpoint=url):
                    self.write_station_profile(
                        directory,
                        f'HUMAN4AI_VOICE_MCP_URL={url}\nVOICE_STATION=office\nVOICE_STATION_ROOMS={{"office":"Кабинет"}}\n',
                    )
                    app = load_script(directory)
                    with patch.object(app, 'notify_human4ai', return_value=True) as remote:
                        self.assertTrue(app.say_with_target('Привет'))
                        remote.assert_called_once_with('Привет', station=expected)
                    self.assertEqual(app.STATION_ROOMS, {'office': 'Кабинет'} if expected else {})

    def test_mcp_station_details_route_rooms_and_keep_legacy_labels(self):
        with tempfile.TemporaryDirectory() as directory:
            Path(directory, 'config').write_text('HUMAN4AI_MCP_TOKEN=fixture-mcp\n', encoding='utf-8')
            app = load_script(directory)
            status = {
                'stations': ['Миди', 'Кабинет', 'Станция'],
                'station_details': [
                    {'deviceId': 'kitchen-speaker', 'label': 'Миди', 'room': 'Кухня'},
                    {'deviceId': 'hall-speaker', 'label': 'Кабинет'},
                    {'deviceId': 'office-speaker', 'label': 'Станция', 'room': 'Кабинет'},
                ],
            }
            with patch.object(app, '_mcp_call', return_value=status), \
                 patch.object(app, '_discover_all', return_value={}), \
                 patch.object(app, 'notify_human4ai', return_value=True) as remote:
                self.assertTrue(app.say_with_target('Привет', 'КУХНЯ'))
                self.assertTrue(app.say_with_target('Привет', 'кабинет'))
                self.assertEqual(
                    [call.kwargs['station'] for call in remote.call_args_list], ['kitchen-speaker', 'hall-speaker'],
                )

    def test_ambiguous_room_even_with_preferred_station_never_sends(self):
        with tempfile.TemporaryDirectory() as directory:
            Path(directory, 'config').write_text(
                'VOICE_STATION=a\nVOICE_STATION_ROOMS={"a":"Кухня","b":"Кухня"}\n', encoding='utf-8',
            )
            app = load_script(directory)
            with patch.object(app, '_discover_all', return_value={}), \
                 patch.object(app, 'notify_station') as local:
                with self.assertRaisesRegex(SystemExit, 'неоднозначно'):
                    app.say_with_target('Привет', 'КУХНЯ')
                local.assert_not_called()

    def test_help_does_not_send_notification(self):
        with tempfile.TemporaryDirectory() as directory:
            with patch.dict(os.environ, {'ASSISTANT_RUNTIME': directory}, clear=True), \
                 patch.object(sys, 'argv', [str(SCRIPT), '--help']), \
                 patch('requests.Session') as session:
                with self.assertRaises(SystemExit) as result:
                    runpy.run_path(str(SCRIPT), run_name='__main__')
                self.assertEqual(result.exception.code, 0)
                session.return_value.post.assert_not_called()

    def test_invalid_device_option_never_sends(self):
        for args in (['--device='], ['--device']):
            with self.subTest(args=args), tempfile.TemporaryDirectory() as directory:
                with patch.dict(os.environ, {'ASSISTANT_RUNTIME': directory, 'HUMAN4AI_TOKEN': 'test-token'}, clear=True), \
                     patch.object(sys, 'argv', [str(SCRIPT), *args]), \
                     patch('requests.Session') as session:
                    session.return_value.post.return_value.json.return_value = {'ok': True}
                    with self.assertRaises(SystemExit) as result:
                        runpy.run_path(str(SCRIPT), run_name='__main__')
                    self.assertNotEqual(result.exception.code, 0)
                    session.return_value.post.assert_not_called()

    def test_successful_local_delivery_does_not_repeat_remotely(self):
        with tempfile.TemporaryDirectory() as directory:
            app = load_script(directory)
            with patch.object(app, 'notify_station', return_value=True), \
                 patch.object(app, 'notify_human4ai') as remote:
                self.assertTrue(app.say_with_target('Привет'))
                remote.assert_not_called()


if __name__ == '__main__':
    unittest.main()
