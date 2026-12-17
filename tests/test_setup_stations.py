import importlib.util
import json
import os
import subprocess
import sys
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

SCRIPT = Path(__file__).resolve().parents[1] / 'scripts/setup-stations.py'
spec = importlib.util.spec_from_file_location('setup_stations', SCRIPT)
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)


class StationSetupTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.env = Path(self.tmp.name) / '.env'
        self.env.write_text('VOICE_YANDEX_TOKEN=secret-token\nVOICE_STATION_NAMES=id1:Моя колонка\nOTHER=keep\n', encoding='utf-8')

    def test_set_providers_and_standalone_notifications(self):
        module.providers(self.env, ['salute'])
        module.progress_enabled(self.env, False)
        _, values = module.settings(self.env)
        self.assertEqual(values['VOICE_PROVIDERS'], 'salute')
        self.assertEqual(values['VOICE_PROGRESS_ENABLED'], '0')
        result = subprocess.run([sys.executable, str(SCRIPT), '--env-file', str(self.env), 'providers'], capture_output=True, text=True)
        self.assertEqual(result.returncode, 0, result.stderr)
        module.progress_enabled(self.env, True)
        _, values = module.settings(self.env)
        self.assertEqual(values['VOICE_PROVIDERS'], '')
        self.assertEqual(values['VOICE_PROGRESS_ENABLED'], '1')

    def test_unified_inventory_and_selection_preserve_existing_default(self):
        with self.env.open('a', encoding='utf-8') as stream:
            stream.write('VOICE_PROVIDERS=alice,salute\nVOICE_STATION=id1\nSALUTE_TOKEN_FILE=/private/token\n')
        alice = [{'deviceId': 'id1', 'label': 'Миди', 'name': 'Миди', 'room': 'Зал'}]
        salute = [{'id': 'abc', 'name': 'Салют', 'roomName': 'Кухня'}]
        with patch.object(module, 'discover', return_value=alice), patch.object(module, 'salute_inventory', return_value=salute):
            stations = module.inventory(self.env)
        self.assertEqual([x['deviceId'] for x in stations], ['id1', 'salute:abc'])
        self.assertTrue(stations[0]['default'])
        self.assertEqual(stations[1]['room'], 'Кухня')
        module.choose(self.env, 'salute:abc', stations)
        _, values = module.settings(self.env)
        self.assertEqual(values['VOICE_STATION'], 'salute:abc')

    def test_room_override_preserves_explicit_no_room_and_other_settings(self):
        module.room_override(self.env, 'salute:123', 'Кухня #1')
        module.room_override(self.env, 'id1', None)
        _, values = module.settings(self.env)
        self.assertEqual(json.loads(values['VOICE_STATION_ROOM_OVERRIDES']),
                         {'salute:123': 'Кухня #1', 'id1': None})
        self.assertEqual(values['OTHER'], 'keep')

    def test_shortcuts_bind_only_discovered_speaker_home_and_six_distinct_scenarios(self):
        speakers = [{'id': 'mini', 'homeId': 'home-1', 'name': 'Мини'}]
        ids = {name: 'id-' + name for name in ('yes', 'no', 'skip', 'queue', *('option' + str(i) for i in range(1, 11)))}
        with patch.object(module, 'salute_inventory', return_value=speakers), \
             patch.object(module, 'salute_cli', return_value={'homeId': 'home-1', 'accountId': 'owner', 'scenarioIds': ids}) as cli:
            module.setup_shortcuts(self.env, 'salute:mini')
        cli.assert_called_once_with(unittest.mock.ANY, ['shortcuts', 'home-1', 'mini'])
        _, values = module.settings(self.env)
        self.assertEqual(json.loads(values['SALUTE_SHORT_ANSWERS']), {
            'homeId': 'home-1', 'accountId': 'owner', 'deviceId': 'salute:mini', 'scenarios': ids,
        })
        before = self.env.read_bytes()
        with patch.object(module, 'salute_inventory', return_value=speakers), \
             patch.object(module, 'salute_cli', return_value={'homeId': 'home-1', 'scenarioIds': ids}):
            with self.assertRaisesRegex(ValueError, 'Сценарии подготовлены'):
                module.setup_shortcuts(self.env, 'salute:mini')
        self.assertEqual(self.env.read_bytes(), before)

    def test_notifications_command_preserves_settings_and_replaces_choices(self):
        with self.env.open('a', encoding='utf-8') as stream:
            stream.write('VOICE_PROGRESS_LEVEL=minimal\nVOICE_PROGRESS_INTERVAL_MINUTES=0\n')
        for level, interval in [('detailed', '5'), ('maximum', '30')]:
            result = subprocess.run([sys.executable, str(SCRIPT), '--env-file', str(self.env),
                                     'notifications', level, interval], capture_output=True, text=True)
            self.assertEqual(result.returncode, 0, result.stderr)
            text, values = module.settings(self.env)
            self.assertEqual(values['VOICE_PROGRESS_LEVEL'], level)
            self.assertEqual(values['VOICE_PROGRESS_INTERVAL_MINUTES'], interval)
            self.assertEqual(values['VOICE_YANDEX_TOKEN'], 'secret-token')
            self.assertEqual(values['OTHER'], 'keep')
            self.assertEqual(text.count('VOICE_PROGRESS_LEVEL='), 1)
            self.assertEqual(text.count('VOICE_PROGRESS_INTERVAL_MINUTES='), 1)
            self.assertEqual(os.stat(self.env).st_mode & 0o777, 0o600)

    def test_notifications_rejects_invalid_values_without_changes(self):
        before = self.env.read_bytes()
        for level, interval in [('verbose', '15'), ('normal', '10'), ('normal', '15\nOTHER=bad')]:
            result = subprocess.run([sys.executable, str(SCRIPT), '--env-file', str(self.env),
                                     'notifications', level, interval], capture_output=True, text=True)
            self.assertNotEqual(result.returncode, 0)
            self.assertEqual(self.env.read_bytes(), before)

    def test_notifications_replace_failure_preserves_original(self):
        before = self.env.read_bytes()
        with patch.object(module.os, 'replace', side_effect=OSError('failed')):
            with self.assertRaises(OSError):
                module.notifications(self.env, 'normal', '15')
        self.assertEqual(self.env.read_bytes(), before)
        self.assertEqual(list(Path(self.tmp.name).iterdir()), [self.env])

    def test_list_uses_room_ids_deduplicates_and_aliases(self):
        data = {'rooms': [{'id': 'r1', 'name': 'Кухня'}], 'devices': [
            {'name': 'Станция', 'room': 'r1', 'quasar_info': {'device_id': 'id1', 'platform': 'speaker'}},
            {'name': 'Станция', 'room': 'r1', 'quasar_info': {'device_id': 'id1', 'platform': 'speaker'}},
            {'name': 'Лампа', 'id': 'other'}]}
        with patch.object(module, 'request_json', return_value=(200, data)):
            result = module.discover(self.env)
        self.assertEqual(result, [{'deviceId': 'id1', 'label': 'Моя колонка', 'name': 'Станция', 'room': 'Кухня'}])
        self.assertNotIn('secret-token', json.dumps(result, ensure_ascii=False))

    def test_fallback_merges_iot_room_and_choose_preserves_settings(self):
        iot = {'rooms': [{'id': 'r1', 'name': 'Кухня'}], 'devices': [{'id': 'iot-id', 'name': 'Станция', 'room': 'r1'}]}
        quasar = {'devices': [{'id': 'iot-id', 'name': 'Станция', 'quasar_info': {'device_id': 'id1', 'platform': 'speaker'}}, {'quasar_info': {'device_id': 'id2', 'platform': 'speaker'}, 'name': 'Другая'}]}
        with patch.object(module, 'request_json', side_effect=[(200, iot), (200, quasar)]):
            stations = module.discover(self.env)
        self.assertEqual(next(item for item in stations if item['deviceId'] == 'id1')['room'], 'Кухня')
        module.choose(self.env, 'id1', stations)
        text = self.env.read_text(encoding='utf-8')
        self.assertIn('VOICE_STATION=id1\n', text)
        self.assertIn('VOICE_STATION_NAMES=id1:Моя колонка\n', text)
        self.assertIn('OTHER=keep\n', text)
        rooms = next(line.partition('=')[2] for line in text.splitlines() if line.startswith('VOICE_STATION_ROOMS='))
        self.assertEqual(json.loads(rooms), {'id1': 'Кухня'})
        self.assertEqual(os.stat(self.env).st_mode & 0o777, 0o600)
        before = self.env.read_bytes()
        with self.assertRaises(ValueError):
            module.choose(self.env, 'Моя колонка', stations)
        self.assertEqual(self.env.read_bytes(), before)


    def test_room_membership_null_rooms_and_safe_dotenv_json(self):
        data = {'rooms': [{'id': 'r', 'name': 'Комната #1', 'devices': ['iot-id']}],
                'devices': [{'id': 'iot-id', 'name': 'Станция', 'quasar_info': {'device_id': 'id1', 'platform': 'speaker'}}]}
        with patch.object(module, 'request_json', return_value=(200, data)):
            stations = module.discover(self.env)
        self.assertEqual(stations[0]['room'], 'Комната #1')
        module.choose(self.env, 'id1', stations)
        line = next(line for line in self.env.read_text(encoding='utf-8').splitlines() if line.startswith('VOICE_STATION_ROOMS='))
        self.assertNotIn('#', line)
        self.assertEqual(json.loads(line.partition('=')[2]), {'id1': 'Комната #1'})
        data['rooms'] = None
        with patch.object(module, 'request_json', return_value=(200, data)):
            self.assertEqual(module.discover(self.env)[0]['room'], '')

    def test_room_serialization_avoids_dotenv_and_compose_expansion(self):
        name = 'Комната #1 ${HOME}\u2028следующая строка'
        module.choose(self.env, 'id1', [{'deviceId': 'id1', 'room': name}])
        line = next(line for line in self.env.read_text(encoding='utf-8').splitlines()
                    if line.startswith('VOICE_STATION_ROOMS='))
        self.assertNotIn('$', line)
        self.assertNotIn('#', line)
        self.assertEqual(json.loads(line.partition('=')[2]), {'id1': name})

    def test_rejects_unsafe_device_id_and_redirect(self):
        data = {'devices': [{'quasar_info': {'device_id': 'id\nOTHER=bad', 'platform': 'speaker'}}]}
        with patch.object(module, 'request_json', return_value=(200, data)):
            self.assertEqual(module.discover(self.env), [])
        with self.assertRaises(ValueError):
            module.choose(self.env, 'id\nOTHER=bad', [{'deviceId': 'id\nOTHER=bad', 'room': ''}])
        redirect = module.NoRedirect()
        self.assertIsNone(redirect.redirect_request(None, None, 302, '', {}, 'https://example.com'))


    def test_excludes_hub_even_when_quasar_omits_type(self):
        iot = {'devices': [
            {'id': 'hub', 'type': 'devices.types.hub.yandex.saturn', 'quasar_info': {'device_id': 'hub-id', 'platform': 'saturn'}},
            {'id': 'speaker', 'type': 'devices.types.smart_speaker.yandex.station', 'name': 'Станция', 'quasar_info': {'device_id': 'speaker-id', 'platform': 'station'}},
        ]}
        quasar = {'devices': [
            {'id': 'hub', 'quasar_info': {'device_id': 'hub-id', 'platform': 'saturn'}},
            {'id': 'unknown', 'quasar_info': {'device_id': 'unknown-id', 'platform': 'speaker'}},
        ]}
        with patch.object(module, 'request_json', side_effect=[(200, iot), (200, quasar)]):
            result = module.discover(self.env)
        self.assertEqual({item['deviceId'] for item in result}, {'speaker-id', 'unknown-id'})


if __name__ == '__main__':
    unittest.main()
