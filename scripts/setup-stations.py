#!/usr/bin/env python3
"""Discover Yandex stations and save the selected device without exposing credentials."""
import argparse
import json
import os
from pathlib import Path
import re
import sys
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


def choose(path, device_id, stations):
    if not valid_device_id(device_id) or not any(item['deviceId'] == device_id for item in stations):
        raise ValueError('Колонка с таким device ID не найдена.')
    rooms = {item['deviceId']: item['room'] for item in stations if item['room']}
    encoded_rooms = json.dumps(rooms, separators=(',', ':')).replace('#', r'\u0023').replace('$', r'\u0024')
    save_settings(path, {'VOICE_STATION': device_id, 'VOICE_STATION_ROOMS': encoded_rooms})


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
    sub.add_parser('choose').add_argument('device_id')
    notification_parser = sub.add_parser('notifications')
    notification_parser.add_argument('level', choices=('minimal', 'normal', 'detailed', 'maximum'))
    notification_parser.add_argument('interval_minutes', choices=('0', '5', '15', '30'))
    args = parser.parse_args()
    try:
        if args.command == 'notifications':
            notifications(args.env_file, args.level, args.interval_minutes)
        elif args.command == 'list':
            stations = discover(args.env_file)
            print(json.dumps(stations, ensure_ascii=False))
        else:
            stations = discover(args.env_file)
            choose(args.env_file, args.device_id, stations)
        return 0
    except (ValueError, OSError):
        print('Не удалось получить или сохранить настройки колонок.', file=sys.stderr)
        return 1


if __name__ == '__main__':
    raise SystemExit(main())
