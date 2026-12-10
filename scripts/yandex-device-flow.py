#!/usr/bin/env python3
"""Device authorization for the owner's Yandex OAuth application."""
import argparse
import getpass
import json
import os
from pathlib import Path
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request
import webbrowser

CLIENT_ID = '548110f5d5f143aeac97cc85598423b2'
OAUTH = 'https://oauth.yandex.ru'
IOT = 'https://api.iot.yandex.net/v1.0/user/info'
GLAGOL = 'https://quasar.yandex.net/glagol/token'


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


HTTP = urllib.request.build_opener(NoRedirect())


def request_json(url, data=None, token=None):
    headers = {'Accept': 'application/json'}
    body = None
    if data is not None:
        body = urllib.parse.urlencode(data).encode('utf-8')
        headers['Content-Type'] = 'application/x-www-form-urlencoded'
    if token:
        headers['Authorization'] = 'OAuth ' + token
    request = urllib.request.Request(url, data=body, headers=headers)
    try:
        with HTTP.open(request, timeout=15) as response:
            status, raw = response.status, response.read()
    except urllib.error.HTTPError as error:
        status, raw = error.code, error.read()
    try:
        result = json.loads(raw)
    except (ValueError, UnicodeDecodeError):
        result = {}
    return status, result if isinstance(result, dict) else {}


def save_token(path, token):
    path = Path(path).expanduser()
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, temporary = tempfile.mkstemp(prefix='.yandex-oauth-', dir=str(path.parent))
    try:
        os.fchmod(fd, 0o600)
        with os.fdopen(fd, 'w', encoding='utf-8') as stream:
            json.dump(token, stream, ensure_ascii=False)
            stream.write('\n')
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(temporary, path)
    finally:
        if os.path.exists(temporary):
            os.unlink(temporary)


def stations(node):
    found = []
    if isinstance(node, dict):
        info = node.get('quasar_info')
        if isinstance(info, dict) and info.get('device_id') and info.get('platform'):
            found.append({'id': str(info['device_id']), 'platform': str(info['platform']),
                          'name': str(node.get('name') or info['device_id']),
                          'iot_id': str(node.get('id') or '')})
        for value in node.values():
            found.extend(stations(value))
    elif isinstance(node, list):
        for value in node:
            found.extend(stations(value))
    return found


def probe(token, requested):
    status, data = request_json(IOT, token=token)
    print('IoT:', status)
    if status != 200:
        return False
    available = stations(data)
    if not available:
        status, data = request_json('https://iot.quasar.yandex.ru/m/user/devices', token=token)
        if status != 200:
            print('Список колонок:', status)
            return False
        available = stations(data)
    if requested:
        selected = [s for s in available if requested.casefold() in
                    (s['id'].casefold(), s['iot_id'].casefold(), s['name'].casefold())]
        if len(selected) != 1:
            print('Колонка не найдена или имя неоднозначно')
            return False
        station = selected[0]
    elif available:
        station = available[0]
    else:
        print('Колонка с идентификатором и платформой не найдена')
        return False
    print('Колонка:', station['name'])
    query = urllib.parse.urlencode({'device_id': station['id'], 'platform': station['platform']})
    status, result = request_json(GLAGOL + '?' + query, token=token)
    print('Glagol:', status, '(доступ запрещён)' if status == 403 else '')
    return status == 200 and bool(result.get('token'))


def main(argv=None):
    parser = argparse.ArgumentParser(description='Авторизация приложения Human4AI в Яндекс ID')
    group = parser.add_mutually_exclusive_group(required=True)
    group.add_argument('--output', help='Файл для OAuth JSON')
    group.add_argument('--check', help='Проверить существующий OAuth JSON')
    parser.add_argument('--scope', default='iot:view iot:control')
    parser.add_argument('--station', help='Имя или идентификатор колонки')
    parser.add_argument('--open', action='store_true', help='Открыть страницу ввода кода')
    args = parser.parse_args(argv)
    try:
        if args.check:
            with open(os.path.expanduser(args.check), encoding='utf-8') as stream:
                token = json.load(stream)['access_token']
            if not isinstance(token, str) or not token:
                raise ValueError('invalid token')
            return 0 if probe(token, args.station) else 1
        client_id = os.environ.get('YANDEX_OAUTH_CLIENT_ID') or CLIENT_ID
        secret = os.environ.get('YANDEX_OAUTH_CLIENT_SECRET') or getpass.getpass('Client secret: ')
        if not secret:
            raise ValueError('missing secret')
        status, device = request_json(OAUTH + '/device/code', {'client_id': client_id, 'scope': args.scope})
        if status != 200:
            if device.get('error') == 'invalid_scope':
                print('Запрошенное разрешение не выдано OAuth-приложению (invalid_scope)')
            print('Не удалось получить код авторизации. HTTP', status)
            return 1
        device_code = device['device_code']
        user_code = device['user_code']
        interval = max(1, int(device.get('interval', 5)))
        deadline = time.monotonic() + max(0, int(device['expires_in']))
        print('Откройте https://oauth.yandex.ru/device и введите код:', user_code, flush=True)
        if args.open:
            webbrowser.open('https://oauth.yandex.ru/device')
        while time.monotonic() + interval <= deadline:
            time.sleep(interval)
            if time.monotonic() >= deadline:
                break
            status, result = request_json(OAUTH + '/token', {'grant_type': 'device_code', 'code': device_code,
                                      'client_id': client_id, 'client_secret': secret})
            if status == 200 and result.get('access_token') and result.get('refresh_token'):
                save_token(args.output, {key: result[key] for key in ('access_token', 'refresh_token', 'expires_in', 'token_type', 'scope') if key in result})
                print('OAuth JSON сохранён')
                try:
                    probe(result['access_token'], args.station)
                except (OSError, ValueError):
                    print('Проверка доступа недоступна')
                return 0
            if result.get('error') == 'authorization_pending':
                continue
            if result.get('error') == 'slow_down':
                interval += 5
                continue
            print('Авторизация не завершена. HTTP', status)
            return 1
        print('Время действия кода истекло')
        return 1
    except (OSError, ValueError, KeyError, TypeError, EOFError):
        print('Не удалось выполнить авторизацию или проверку')
        return 1


if __name__ == '__main__':
    raise SystemExit(main())
