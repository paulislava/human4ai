#!/usr/bin/env python3
"""Local, one-use credential form for the Human4AI installer."""
import argparse
import html
import json
import os
from pathlib import Path
import re
import secrets
import tempfile
import time
from http.server import BaseHTTPRequestHandler, HTTPServer
from urllib.error import HTTPError
from urllib.parse import parse_qs, urlencode, urlsplit
from urllib.request import HTTPRedirectHandler, Request, build_opener
import webbrowser


class ValidationError(Exception):
    pass


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def request_json(url, headers=None):
    request = Request(url, headers=headers or {})
    try:
        with build_opener(NoRedirect()).open(request, timeout=15) as response:
            return response.status, json.load(response)
    except HTTPError as error:
        return error.code, {}
    except (OSError, ValueError):
        raise ValidationError('Не удалось связаться с сервисом. Проверьте сеть.')


def _stations(value):
    if isinstance(value, dict):
        info = value.get('quasar_info')
        if isinstance(info, dict) and info.get('device_id') and info.get('platform'):
            yield info
        for item in value.values():
            yield from _stations(item)
    elif isinstance(value, list):
        for item in value:
            yield from _stations(item)


def validate_credential(kind, value):
    value = value.strip()
    if kind == 'telegram':
        if not re.fullmatch(r'[0-9]+:[A-Za-z0-9_-]+', value):
            raise ValidationError('Проверьте формат токена Telegram-бота.')
        status, payload = request_json('https://api.telegram.org/bot' + value + '/getMe')
        if (status != 200 or not isinstance(payload, dict) or not payload.get('ok')
                or not isinstance(payload.get('result'), dict) or not payload['result'].get('is_bot')):
            raise ValidationError('Telegram не подтвердил токен бота.')
        return value

    if value.startswith('https://'):
        parsed = urlsplit(value)
        if parsed.netloc not in ('music.yandex.ru', 'oauth.yandex.ru') or not parsed.fragment:
            raise ValidationError('Вставьте полный URL Яндекса с access_token.')
        tokens = parse_qs(parsed.fragment).get('access_token', [])
        if len(tokens) != 1:
            raise ValidationError('В URL не найден единственный access_token.')
        value = tokens[0]
    if not re.fullmatch(r'[A-Za-z0-9._~-]+', value):
        raise ValidationError('Проверьте токен Яндекса или полный OAuth URL.')
    headers = {'Authorization': 'OAuth ' + value}
    status, payload = request_json('https://api.iot.yandex.net/v1.0/user/info', headers)
    if status != 200:
        raise ValidationError('Яндекс не подтвердил доступ к устройствам.')
    station = next(_stations(payload), None)
    if not station:
        status, payload = request_json('https://iot.quasar.yandex.ru/m/user/devices', headers)
        if status == 200:
            station = next(_stations(payload), None)
    if not station:
        raise ValidationError('Яндекс подтвердил доступ к Умному дому, но не удалось найти колонку для проверки Glagol.')
    query = urlencode({'device_id': station['device_id'], 'platform': station['platform']})
    status, response = request_json('https://quasar.yandex.net/glagol/token?' + query, headers)
    if status != 200 or not isinstance(response, dict) or not response.get('token'):
        raise ValidationError('Яндекс подтвердил устройства, но Glagol отклонил токен.')
    return value


def store_validated(path, kind, value):
    token = validate_credential(kind, value)
    key = 'TELEGRAM_CAPTCHA_BOT_TOKEN' if kind == 'telegram' else 'VOICE_YANDEX_TOKEN'
    path = Path(path)
    previous = path.read_text(encoding='utf-8') if path.exists() else ''
    lines = [line for line in previous.splitlines() if not line.startswith(key + '=')]
    lines.append(key + '=' + token)
    fd, name = tempfile.mkstemp(prefix='.human4ai-', dir=str(path.parent))
    try:
        os.fchmod(fd, 0o600)
        with os.fdopen(fd, 'w', encoding='utf-8') as stream:
            stream.write('\n'.join(lines) + '\n')
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(name, path)
    finally:
        if os.path.exists(name):
            os.unlink(name)


def yandex_oauth_url(env_file=None):
    client_id = '23cabbbdc6cd418abb4b39c32c41195d'
    if env_file and Path(env_file).is_file():
        for line in Path(env_file).read_text(encoding='utf-8').splitlines():
            if line.startswith('YANDEX_OAUTH_CLIENT_ID='):
                configured = line.partition('=')[2].strip()
                if re.fullmatch(r'[a-zA-Z0-9_-]+', configured):
                    client_id = configured
                break
    return 'https://oauth.yandex.ru/authorize?' + urlencode({
        'response_type': 'token', 'client_id': client_id,
    })


def page(kind, nonce, env_file=None):
    title = 'Подключить Telegram' if kind == 'telegram' else 'Подключить Яндекс'
    label = 'Токен Telegram-бота' if kind == 'telegram' else 'OAuth URL или токен Яндекса'
    if kind == 'yandex':
        url = html.escape(yandex_oauth_url(env_file), quote=True)
        instruction = (f'<a href="{url}" target="_blank" rel="noopener noreferrer">Открыть Яндекс OAuth</a>'
                       ' и после выдачи токена скопировать полный адрес в эту форму.')
    else:
        instruction = 'Введите токен бота.'
    return f'''<!doctype html><html lang="ru"><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>{title} — Human4AI</title>
<style>
*{{box-sizing:border-box}} body{{margin:0;background:#100c20;color:#f7f5ff;
font:16px -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;min-height:100vh;
display:grid;place-items:center;padding:24px}}
main{{width:min(100%,480px);background:#201b32;border:1px solid #48415b;
border-radius:24px;padding:32px;box-shadow:0 18px 60px #0005}}
.brand{{font-size:14px;font-weight:800;letter-spacing:.07em;color:#c6ff4e}}
h1{{font-size:28px;margin:16px 0 10px}} p{{color:#c4bfd0;line-height:1.5}}
a{{color:#c6ff4e}} label{{display:block;margin:24px 0 8px;font-weight:600}} input{{width:100%;
border:1px solid #68617b;border-radius:12px;padding:14px;background:#100c20;
color:white;font:inherit}} button{{width:100%;border:0;border-radius:12px;
padding:14px;background:#c6ff4e;color:#141022;font:inherit;font-weight:700;
margin-top:18px;cursor:pointer}} button:disabled{{opacity:.5}} #message{{min-height:1.5em}}
</style><main><div class="brand">H4AI</div><h1>{title}</h1>
<p>{instruction}</p>
<form id="form" method="post" action="/submit"><label for="credential">{label}</label>
<input id="credential" name="credential" type="password" required autocomplete="off">
<button id="submit">Проверить и продолжить</button></form><p id="message" role="status"></p>
</main><script>
const form=document.querySelector('#form'), button=document.querySelector('#submit'),
message=document.querySelector('#message'), credential=document.querySelector('#credential');
form.addEventListener('submit',async event=>{{event.preventDefault();button.disabled=true;
message.textContent='Проверяем подключение…';
try{{const response=await fetch('/submit',{{method:'POST',headers:{{'Content-Type':'application/json',
'X-Setup-Nonce':'{html.escape(nonce)}'}},body:JSON.stringify({{credential:credential.value}})}});
const result=await response.json(); message.textContent=result.message;
if(response.ok){{credential.value='';form.hidden=true;}}else{{button.disabled=false;}}
}}catch(error){{message.textContent='Не удалось выполнить проверку. Повторите.';button.disabled=false;}}
}});
</script></html>'''


def serve(kind, env_file, *, open_browser=True, timeout=600):
    nonce = secrets.token_urlsafe(32)

    class Handler(BaseHTTPRequestHandler):
        timeout = 5

        def log_message(self, *_args):
            pass

        def respond(self, status, content_type, body):
            body = body.encode('utf-8')
            self.send_response(status)
            self.send_header('Content-Type', content_type)
            self.send_header('Cache-Control', 'no-store')
            self.send_header('X-Content-Type-Options', 'nosniff')
            self.send_header('Content-Length', str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def do_GET(self):
            if self.path != '/' + nonce:
                return self.respond(404, 'text/plain', 'Не найдено')
            return self.respond(200, 'text/html; charset=utf-8', page(kind, nonce, env_file))

        def do_POST(self):
            origin = 'http://127.0.0.1:' + str(self.server.server_port)
            if (self.path != '/submit' or self.headers.get('Origin') != origin
                    or not secrets.compare_digest(self.headers.get('X-Setup-Nonce', ''), nonce)):
                return self.respond(403, 'application/json', '{"message":"Доступ отклонён"}')
            try:
                length = int(self.headers.get('Content-Length', '0'))
                if not 0 < length <= 8192:
                    raise ValueError()
                payload = json.loads(self.rfile.read(length))
                if not isinstance(payload, dict) or not isinstance(payload.get('credential'), str):
                    raise ValueError()
                store_validated(env_file, kind, payload['credential'])
            except ValidationError as error:
                return self.respond(400, 'application/json', json.dumps({'message': str(error)}, ensure_ascii=False))
            except (ValueError, OSError):
                return self.respond(400, 'application/json', '{"message":"Не удалось сохранить данные"}')
            self.server.completed = True
            return self.respond(200, 'application/json', '{"message":"Подключение проверено. Можно закрыть эту вкладку."}')

    with HTTPServer(('127.0.0.1', 0), Handler) as server:
        server.timeout = 1
        server.completed = False
        url = f'http://127.0.0.1:{server.server_port}/{nonce}'
        print('Откройте окно настройки:', url, flush=True)
        if open_browser:
            webbrowser.open(url)
        deadline = time.monotonic() + timeout
        while not server.completed and time.monotonic() < deadline:
            server.handle_request()
        return server.completed


def main():
    parser = argparse.ArgumentParser()
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument('--kind', choices=('telegram', 'yandex'))
    mode.add_argument('--open-yandex-oauth', action='store_true')
    parser.add_argument('--env-file', required=True)
    parser.add_argument('--no-open', action='store_true')
    args = parser.parse_args()
    if args.open_yandex_oauth:
        url = yandex_oauth_url(args.env_file)
        print(url, flush=True)
        if not args.no_open:
            webbrowser.open(url)
        return 0
    return 0 if serve(args.kind, args.env_file, open_browser=not args.no_open) else 1


if __name__ == '__main__':
    raise SystemExit(main())
