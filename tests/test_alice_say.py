import importlib.util
import os
import runpy
import sys
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch


SCRIPT = Path(__file__).resolve().parents[1] / 'scripts' / 'alice_say.py'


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
