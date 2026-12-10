import importlib.util
import os
import runpy
import sys
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch


SCRIPT = Path(__file__).resolve().parents[1] / 'plugins' / 'human4ai-control' / 'scripts' / 'alice_say.py'


def load_script(runtime):
    with patch.dict(os.environ, {'ASSISTANT_RUNTIME': str(runtime)}, clear=True):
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
