#!/usr/bin/env python3
"""Check chat skill discovery in a new Codex profile with only this plugin installed."""
from http.server import BaseHTTPRequestHandler, HTTPServer
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import threading
from queue import Queue

ROOT = Path(__file__).resolve().parents[1]
EXPECTED = {
    'human4ai-control:human4ai-setup': (
        'Хотите начать настройку?',
        'Да — начать настройку с нуля',
        'Нет — подключить к серверу',
        'AskUserQuestion',
        'request_user_input',
        'VOICE_PROGRESS_INTERVAL_MINUTES',
    ),
    'human4ai-control:human4ai-mcp': ('Подключение можно начать из чата', 'notify_progress'),
    'human4ai-control:human4ai-control': ('notify_progress', 'silent:true'),
}
received = Queue()
QUESTION = {
    'id': 'setup_mode',
    'header': 'Human4AI',
    'question': 'Хотите начать настройку?',
    'options': [
        {'label': 'Да', 'description': 'Начать настройку с нуля.'},
        {'label': 'Нет', 'description': 'Подключить к серверу.'},
    ],
}


class ModelStub(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_POST(self):
        if self.path == '/mcp':
            self.send_error(401)
            return
        prompt = json.loads(self.rfile.read(int(self.headers['Content-Length'])))
        received.put(prompt)
        install_requested = any(
            block.get('text') == 'Установи плагин https://github.com/paulislava/human4ai'
            for item in prompt['input'] if item.get('role') == 'user'
            for block in item.get('content', [])
        )
        if install_requested:
            answer = next((item for item in prompt['input']
                           if item.get('type') == 'function_call_output'
                           and item.get('call_id') == 'call_setup'), None)
            if answer is None:
                item = {
                    'type': 'function_call', 'id': 'fc_setup', 'call_id': 'call_setup',
                    'name': 'request_user_input',
                    'arguments': json.dumps({'questions': [QUESTION]}, ensure_ascii=False),
                    'status': 'completed',
                }
            else:
                item = {
                    'type': 'message', 'id': 'msg_setup', 'role': 'assistant',
                    'status': 'completed', 'content': [{'type': 'output_text', 'text': 'Выбор принят.'}],
                }
            self.respond_with_item(item)
            return
        self.send_response(400)
        self.send_header('Content-Type', 'application/json')
        self.end_headers()
        self.wfile.write(b'{"error":{"message":"Test completed after skill injection","type":"invalid_request_error"}}')


    def respond_with_item(self, item):
        response = {'id': 'resp_' + item['id'], 'object': 'response',
                    'model': 'gpt-5.4', 'created_at': 0, 'output': [], 'status': 'in_progress'}
        events = [
            ('response.created', {'response': response}),
            ('response.output_item.added', {'output_index': 0, 'item': item}),
            ('response.output_item.done', {'output_index': 0, 'item': item}),
            ('response.completed', {'response': {**response, 'status': 'completed', 'output': [item]}}),
        ]
        self.send_response(200)
        self.send_header('Content-Type', 'text/event-stream')
        self.end_headers()
        for event, data in events:
            self.wfile.write(('event: ' + event + '\ndata: ' + json.dumps({'type': event, **data}) + '\n\n').encode())

def request(process, request_id, method, params):
    process.stdin.write(json.dumps({'id': request_id, 'method': method, 'params': params}) + '\n')
    process.stdin.flush()
    for line in process.stdout:
        message = json.loads(line)
        if message.get('id') == request_id:
            if 'error' in message:
                raise RuntimeError(message['error'])
            return message['result']
    raise RuntimeError(f'Codex app-server closed before {method}')


with tempfile.TemporaryDirectory() as temporary:
    root = Path(temporary)
    market = root / 'market'
    catalog_dir = market / '.agents/plugins'
    catalog_dir.mkdir(parents=True)
    shutil.copyfile(ROOT / '.agents/plugins/marketplace.json', catalog_dir / 'marketplace.json')
    shutil.copytree(ROOT / 'plugins/human4ai-control', market / 'plugins/human4ai-control')
    home = root / 'home'
    project = root / 'empty-project'
    for path in (home, project):
        path.mkdir()
    codex_home = home / '.codex'
    codex_home.mkdir()
    env = {**os.environ, 'HOME': str(home), 'CODEX_HOME': str(codex_home), 'HUMAN4AI_TEST_KEY': 'test-only'}
    command = ['codex-proxy']
    with HTTPServer(('127.0.0.1', 0), ModelStub) as model:
        threading.Thread(target=model.serve_forever, daemon=True).start()
        port = model.server_port
        # No service credentials exist in a new profile.
        env.pop('HUMAN4AI_PRODUCTION_MCP_TOKEN', None)
        env.pop('HUMAN4AI_MCP_TOKEN', None)
        subprocess.run(command + ['plugin', 'marketplace', 'add', str(market)], env=env, cwd=project, check=True)
        subprocess.run(command + ['plugin', 'add', 'human4ai-control@human4ai'], env=env, cwd=project, check=True)
        app_server = command + ['app-server', '--listen', 'stdio://',
                                '-c', 'model_provider="skill-test"',
                                '-c', 'model_providers.skill-test.name="Skill test"',
                                '-c', f'model_providers.skill-test.base_url="http://127.0.0.1:{port}/v1"',
                                '-c', 'model_providers.skill-test.wire_api="responses"',
                                '-c', 'model_providers.skill-test.env_key="HUMAN4AI_TEST_KEY"']
        with subprocess.Popen(app_server,
                          env=env, cwd=project, text=True,
                          stdin=subprocess.PIPE, stdout=subprocess.PIPE) as process:
            try:
                request(process, 1, 'initialize', {'clientInfo': {'name': 'human4ai-test', 'version': '1'},
                         'capabilities': {'experimentalApi': True}})
                process.stdin.write('{"method":"initialized"}\n')
                process.stdin.flush()
                result = request(process, 2, 'skills/list', {'cwds': [str(project)], 'forceReload': True})
                installed = {
                    skill['name']: skill for directory in result['data']
                    for skill in directory['skills']
                    if Path(skill['path']).is_relative_to((codex_home / 'plugins/cache').resolve())
                }
                missing = EXPECTED.keys() - installed.keys()
                if missing:
                    raise SystemExit('Навыки плагина недоступны в Codex: ' + ', '.join(sorted(missing)))
                cases = [
                    ('human4ai-control:human4ai-setup', 'Да'),
                    ('human4ai-control:human4ai-setup', 'Нет'),
                    ('human4ai-control:human4ai-mcp', None),
                    ('human4ai-control:human4ai-control', None),
                ]
                for index, (name, choice) in enumerate(cases):
                    markers = EXPECTED[name]
                    thread = request(process, 10 + index * 2, 'thread/start',
                                     {'cwd': str(project), 'ephemeral': True, 'model': 'gpt-5.4'})
                    message = ('Установи плагин https://github.com/paulislava/human4ai'
                               if name.endswith(':human4ai-setup') else 'Подключи меня к работающему Human4AI')
                    request(process, 11 + index * 2, 'turn/start', {
                        'threadId': thread['thread']['id'],
                        **({'collaborationMode': {'mode': 'plan', 'settings': {'model': 'gpt-5.4'}}} if choice else {}),
                        'input': [
                            {'type': 'text', 'text': message, 'text_elements': []},
                            {'type': 'skill', 'name': name, 'path': installed[name]['path']},
                        ],
                    })
                    choices = Queue()

                    def drain_turn_events():
                        for response in process.stdout:
                            data = json.loads(response)
                            if data.get('method') == 'item/tool/requestUserInput':
                                choices.put(data)
                                process.stdin.write(json.dumps({
                                    'id': data['id'],
                                    'result': {'answers': {'setup_mode': {'answers': [choice]}}},
                                }) + '\n')
                                process.stdin.flush()
                            if data.get('method') == 'turn/completed':
                                return
                    events = threading.Thread(target=drain_turn_events, daemon=True)
                    events.start()
                    prompt = received.get(timeout=15)
                    if choice:
                        native_prompt = choices.get(timeout=15)
                        questions = native_prompt['params']['questions']
                        assert len(questions) == 1, native_prompt
                        assert {key: questions[0][key] for key in QUESTION} == QUESTION, native_prompt
                        continuation = received.get(timeout=15)
                        result = next(item['output'] for item in continuation['input']
                                      if item.get('type') == 'function_call_output'
                                      and item.get('call_id') == 'call_setup')
                        assert json.loads(result)['answers']['setup_mode']['answers'] == [choice]
                        print('Встроенный выбор Codex:', choice)
                    events.join(timeout=15)
                    assert not events.is_alive(), 'Test turn did not finish'
                    payload = json.dumps(prompt, ensure_ascii=False)
                    missing_markers = [marker for marker in markers if marker not in payload]
                    if missing_markers:
                        raise AssertionError(f'Codex did not inject {name} instructions: {missing_markers}')
                    print('Начат ход Codex с навыком:', name)
            finally:
                process.terminate()
