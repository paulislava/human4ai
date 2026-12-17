#!/usr/bin/env python3
"""Discover Yandex stations and save the selected device without exposing credentials."""
import argparse
import json
import os
from pathlib import Path
import re
import sys
import subprocess
import tempfile
from urllib.error import HTTPError, URLError
from urllib.request import HTTPRedirectHandler, Request, build_opener

IOT = 'https://api.iot.yandex.net/v1.0/user/info'
QUASAR = 'https://iot.quasar.yandex.ru/m/user/devices'


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def valid_device_id(value):
    return isinstance(value, str) and re.fullmatch(r'[A-Za-z0-9._:-]+', value) is not None


def request_json(url, headers):
    try:
        with build_opener(NoRedirect()).open(Request(url, headers=headers), timeout=15) as response:
            return response.status, json.load(response)
    except HTTPError as error:
        return error.code, {}
    except (OSError, URLError, ValueError):
        return 0, {}


def settings(path):
    text = Path(path).read_text(encoding='utf-8')
    values = {}
    for line in text.splitlines():
        key, sep, value = line.partition('=')
        if sep:
            values[key.strip()] = value.strip().strip('"\'')
    return text, values


def discover(path):
    _, values = settings(path)
    token = values.get('VOICE_YANDEX_TOKEN', '')
    if not token or not re.fullmatch(r'[A-Za-z0-9._~-]+', token):
        raise ValueError('Токен Яндекса отсутствует или имеет неверный формат.')
    aliases = {}
    for pair in values.get('VOICE_STATION_NAMES', '').split(','):
        key, sep, name = pair.partition(':')
        if sep and key.strip() and name.strip():
            aliases[key.strip()] = name.strip()
    headers = {'Authorization': 'OAuth ' + token}
    status, iot = request_json(IOT, headers)
    if status != 200 or not isinstance(iot, dict):
        iot = {}
    room_list = iot.get('rooms') if isinstance(iot.get('rooms'), list) else []
    rooms = {str(room['id']): str(room.get('name') or '') for room in room_list
             if isinstance(room, dict) and room.get('id') is not None}
    membership = {}
    for room in room_list:
        if isinstance(room, dict) and isinstance(room.get('devices'), list):
            for member in room['devices']:
                if isinstance(member, str):
                    membership[member] = str(room.get('name') or '')
    devices = iot.get('devices', []) if isinstance(iot.get('devices', []), list) else []
    metadata = {str(d['id']): d for d in devices if isinstance(d, dict) and d.get('id')}
    metadata_by_station = {d['quasar_info']['device_id']: d for d in devices
                           if isinstance(d, dict) and isinstance(d.get('quasar_info'), dict)
                           and isinstance(d['quasar_info'].get('device_id'), str)}
    fallback_status, fallback = request_json(QUASAR, headers)
    if fallback_status == 200 and isinstance(fallback, dict) and isinstance(fallback.get('devices'), list):
        devices = devices + fallback['devices']
    if not iot and fallback_status != 200:
        raise ValueError('Не удалось получить список устройств Яндекса.')
    found = {}
    for device in devices:
        if not isinstance(device, dict):
            continue
        info = device.get('quasar_info')
        if not isinstance(info, dict) or not info.get('device_id') or not info.get('platform'):
            continue
        device_id = info['device_id']
        if not valid_device_id(device_id):
            continue
        source = metadata.get(str(device.get('id'))) or metadata_by_station.get(device_id, {})
        types = (source.get('type'), device.get('type'))
        if any(isinstance(kind, str) and (kind == 'devices.types.hub' or kind.startswith('devices.types.hub.'))
               for kind in types):
            continue
        room_id = device.get('room') or device.get('room_id') or source.get('room') or source.get('room_id')
        room = (rooms.get(str(room_id), '') if room_id is not None else '') or membership.get(str(device.get('id')), '')
        name = str(source.get('name') or device.get('name') or device_id)
        item = {'deviceId': device_id, 'label': aliases.get(device_id, name), 'name': name, 'room': room}
        if device_id not in found or (room and not found[device_id]['room']):
            found[device_id] = item
    return sorted(found.values(), key=lambda item: (item['label'].casefold(), item['deviceId']))


def salute_cli(values, args):
    token_file = values.get('SALUTE_TOKEN_FILE', '')
    if not token_file:
        raise ValueError('Не настроен файл токенов Салюта.')
    env = os.environ.copy()
    env['SALUTE_TOKEN_FILE'] = token_file
    if values.get('SALUTE_CA_FILE'):
        env['SALUTE_CA_FILE'] = values['SALUTE_CA_FILE']
    cli = Path(__file__).resolve().parents[1] / 'dist/salute/setup-cli.js'
    result = subprocess.run(['node', str(cli), *args], env=env, capture_output=True, text=True, timeout=120, check=True)
    return json.loads(result.stdout)


def salute_inventory(values):
    data = salute_cli(values, ['inventory'])
    if not isinstance(data, list):
        raise ValueError('Неверный список устройств Салюта.')
    return data


def setup_shortcuts(path, device_id, account_id=None):
    if not valid_device_id(device_id) or not device_id.startswith('salute:'):
        raise ValueError('Выберите колонку Салют.')
    _, values = settings(path)
    speakers = salute_inventory(values)
    speaker = next((item for item in speakers if item.get('id') == device_id.removeprefix('salute:')), None)
    home = speaker and speaker.get('homeId')
    if not valid_device_id(home):
        raise ValueError('Не найден дом выбранной колонки.')
    result = salute_cli(values, ['shortcuts', home, speaker['id']])
    account = result.get('accountId') or account_id
    scenarios = result.get('scenarioIds', {})
    if not valid_device_id(account):
        raise ValueError('Сценарии подготовлены. Произнесите «Салют, ответ да» и повторите настройку для привязки аккаунта.')
    if (result.get('homeId') != home or set(scenarios) != {'yes', 'no', 'skip', 'queue', *(f'option{i}' for i in range(1, 11))}
            or not all(valid_device_id(value) for value in scenarios.values())
            or len(set(scenarios.values())) != len(scenarios)):
        raise ValueError('Сбер не подтвердил идентификаторы всех четырнадцати сценариев.')
    data = {'homeId': home, 'accountId': account, 'deviceId': device_id, 'scenarios': scenarios}
    save_settings(path, {'SALUTE_SHORT_ANSWERS': json.dumps(data, separators=(',', ':'))})


def inventory(path):
    _, values = settings(path)
    providers = values.get('VOICE_PROVIDERS', 'alice').split(',')
    if any(provider not in ('alice', 'salute', '') for provider in providers):
        raise ValueError('Неверный список провайдеров.')
    stations = discover(path) if 'alice' in providers else []
    if 'salute' in providers:
        for item in salute_inventory(values):
            device_id = 'salute:' + str(item['id'])
            if not valid_device_id(device_id):
                continue
            name = str(item.get('name') or device_id)
            stations.append({'deviceId': device_id, 'label': name, 'name': name, 'room': str(item.get('roomName') or '')})
    overrides = json.loads(values.get('VOICE_STATION_ROOM_OVERRIDES', '{}'))
    for item in stations:
        item['provider'] = 'salute' if item['deviceId'].startswith('salute:') else 'alice'
        item['providerRoom'] = item['room']
        if item['deviceId'] in overrides:
            item['room'] = overrides[item['deviceId']]
        item['default'] = item['deviceId'] == values.get('VOICE_STATION')
    return stations


def providers(path, selected):
    if len(selected) != len(set(selected)) or any(p not in ('alice', 'salute') for p in selected):
        raise ValueError('Неверный список провайдеров.')
    save_settings(path, {'VOICE_PROVIDERS': ','.join(selected)})


def choose(path, device_id, stations):
    if not valid_device_id(device_id) or not any(item['deviceId'] == device_id for item in stations):
        raise ValueError('Колонка с таким device ID не найдена.')
    rooms = {item['deviceId']: item.get('providerRoom', item['room']) for item in stations
             if item.get('providerRoom', item['room']) and item.get('provider') != 'salute'}
    encoded_rooms = json.dumps(rooms, separators=(',', ':')).replace('#', r'\u0023').replace('$', r'\u0024')
    save_settings(path, {'VOICE_STATION': device_id, 'VOICE_STATION_ROOMS': encoded_rooms})


def room_override(path, device_id, room, reset=False):
    if not valid_device_id(device_id) or (room is not None and (not room.strip() or '\n' in room or '\r' in room)):
        raise ValueError('Неверная колонка или комната.')
    _, values = settings(path)
    overrides = json.loads(values.get('VOICE_STATION_ROOM_OVERRIDES', '{}'))
    if not isinstance(overrides, dict):
        raise ValueError('Неверные настройки комнат.')
    if reset:
        overrides.pop(device_id, None)
    else:
        overrides[device_id] = room
    encoded = json.dumps(overrides, separators=(',', ':')).replace('#', r'\u0023').replace('$', r'\u0024')
    save_settings(path, {'VOICE_STATION_ROOM_OVERRIDES': encoded})


def progress_enabled(path, enabled):
    save_settings(path, {'VOICE_PROGRESS_ENABLED': '1' if enabled else '0'})


def notifications(path, level, interval):
    if level not in ('minimal', 'normal', 'detailed', 'maximum') or interval not in ('0', '5', '15', '30'):
        raise ValueError('Неверные настройки уведомлений.')
    save_settings(path, {'VOICE_PROGRESS_LEVEL': level, 'VOICE_PROGRESS_INTERVAL_MINUTES': interval})


def save_settings(path, updates):
    path = Path(path)
    text, _ = settings(path)
    lines = [line for line in text.splitlines() if line.partition('=')[0].strip() not in updates]
    lines += [key + '=' + value for key, value in updates.items()]
    fd, temporary = tempfile.mkstemp(prefix='.stations-', dir=str(path.parent))
    try:
        os.fchmod(fd, 0o600)
        with os.fdopen(fd, 'w', encoding='utf-8') as stream:
            stream.write('\n'.join(lines) + '\n')
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(temporary, path)
    finally:
        if os.path.exists(temporary):
            os.unlink(temporary)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--env-file', required=True)
    sub = parser.add_subparsers(dest='command', required=True)
    sub.add_parser('list')
    provider_parser = sub.add_parser('providers')
    provider_parser.add_argument('selected', nargs='*')
    sub.add_parser('choose').add_argument('device_id')
    shortcut_parser = sub.add_parser('shortcuts')
    shortcut_parser.add_argument('device_id')
    shortcut_parser.add_argument('--account-id')
    progress_parser = sub.add_parser('progress')
    progress_parser.add_argument('enabled', choices=('on', 'off'))
    room_parser = sub.add_parser('room')
    room_parser.add_argument('device_id')
    room_group = room_parser.add_mutually_exclusive_group(required=True)
    room_group.add_argument('--name')
    room_group.add_argument('--no-room', action='store_true')
    room_group.add_argument('--auto', action='store_true')
    notification_parser = sub.add_parser('notifications')
    notification_parser.add_argument('level', choices=('minimal', 'normal', 'detailed', 'maximum'))
    notification_parser.add_argument('interval_minutes', choices=('0', '5', '15', '30'))
    args = parser.parse_args()
    try:
        if args.command == 'progress':
            progress_enabled(args.env_file, args.enabled == 'on')
        elif args.command == 'providers':
            providers(args.env_file, args.selected)
        elif args.command == 'room':
            room_override(args.env_file, args.device_id, args.name, reset=args.auto)
        elif args.command == 'notifications':
            notifications(args.env_file, args.level, args.interval_minutes)
        elif args.command == 'shortcuts':
            setup_shortcuts(args.env_file, args.device_id, args.account_id)
        elif args.command == 'list':
            stations = inventory(args.env_file)
            print(json.dumps(stations, ensure_ascii=False))
        else:
            stations = inventory(args.env_file)
            choose(args.env_file, args.device_id, stations)
        return 0
    except ValueError as error:
        print('Не удалось получить или сохранить настройки колонок.', file=sys.stderr)
        if str(error).startswith('Сценарии подготовлены.'):
            print(error, file=sys.stderr)
        return 1
    except (OSError, subprocess.SubprocessError, KeyError, TypeError):
        print('Не удалось получить или сохранить настройки колонок.', file=sys.stderr)
        return 1


if __name__ == '__main__':
    raise SystemExit(main())
