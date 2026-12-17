import Database from 'better-sqlite3';
import express from 'express';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { createManagedSmartHomeRegistry, createSmartHomeRouter, smartHomeConfigFromEnv } from './smart-home';
import { aliceControlId, onOff, progressSwitchId, SmartHomeStore } from './smart-home-store';
import { AskService, AskStore } from './asks';
import { TelegramClient } from './telegram';
import { VoiceService } from './voice/voice.service';

const token = 'mcp-only-token-for-tests';
const redirectUri = 'https://social.yandex.net/broker/redirect';
const endpoint = 'https://switch.example.com/hook?key=hidden-in-url';
const authorization = { Authorization: `Bearer ${token}` };
const outbound = jest.fn(async (_request: unknown) => 204);

let directory: string;
let db: Database.Database;
let server: ReturnType<typeof createServer>;
let origin: string;
let asks: { store: AskStore; service: AskService };
let speak: jest.SpiedFunction<VoiceService['speak']>;

async function start() {
  db = new Database(join(directory, 'test.sqlite'));
  const app = express();
  const voice = new VoiceService();
  jest.spyOn(voice, 'stations').mockResolvedValue([
    { deviceId: 'office', room: 'Кабинет', label: 'Станция', host: '', port: 1961, platform: 'speaker' },
    { deviceId: 'office-two', room: 'Кабинет', label: 'Мини', host: '', port: 1961, platform: 'speaker' },
    { deviceId: 'kitchen', room: 'Кухня', label: 'Миди', host: '', port: 1961, platform: 'speaker' },
    { deviceId: 'salute:mini', room: 'Спальня', label: 'Бум', host: '', port: 1961, platform: 'speaker', provider: 'salute' },
  ]);
  speak = jest.spyOn(voice, 'speak').mockImplementation(async (_text, deviceId) =>
    ({ ok: true, detail: 'spoken', deviceId: deviceId ?? undefined, provider: deviceId?.startsWith('salute:') ? 'salute' : 'alice' }));
  const askStore = new AskStore(db);
  const telegram = { isConfigured: () => false } as TelegramClient;
  asks = { store: askStore, service: new AskService(askStore, telegram, 5000, voice) };
  const options = { db, outbound, voiceQuestions: { asks, voice } };
  app.use(createSmartHomeRouter({
    mcpToken: token,
    clientId: 'test-client',
    clientSecret: 'oauth-secret-for-tests',
    redirectUri,
    encryptionKey: Buffer.alloc(32, 57),
  }, options));
  server = createServer(app).listen(0, '127.0.0.1');
  await once(server, 'listening');
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

async function stop() {
  await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  db.close();
}

beforeEach(async () => {
  directory = mkdtempSync(join(tmpdir(), 'human4ai-smart-home-'));
  outbound.mockReset().mockResolvedValue(204);
  await start();
});

test('an off action from a bare Alice phrase reads the voice queue once', async () => {
  const registry = new SmartHomeStore(db, Buffer.alloc(32, 57), false);
  const { code: pairing } = registry.issuePairingCode();
  const flow = registry.beginLink('state', '');
  const { code } = registry.authorize(flow, pairing)!;
  const { access_token } = registry.issueTokens('authorization_code', code)!;
  const headers = { Authorization: `Bearer ${access_token}`, 'X-Request-Id': 'bare-queue' };
  for (let attempt = 0; attempt < 2; attempt++) {
    const response = await jsonRequest('/smart-home/v1.0/user/devices/action', headers, {
      payload: { devices: [{ id: aliceControlId('queue'), capabilities: [onOff(false)] }] },
    });
    expect(response.status).toBe(200);
  }
  expect(speak).toHaveBeenCalledTimes(1);
  expect(speak.mock.lastCall?.[0]).toBe('Очередь пуста.');
});

test('one Alice control set uses the global question delivered to Salute and replay never advances the queue', async () => {
  const registry = new SmartHomeStore(db, Buffer.alloc(32, 57), false);
  const { code: pairing } = registry.issuePairingCode();
  const flow = registry.beginLink('state', '');
  const { code } = registry.authorize(flow, pairing)!;
  const { access_token } = registry.issueTokens('authorization_code', code)!;
  const headers = { Authorization: `Bearer ${access_token}` };
  const discover = async () => (await (await fetch(`${origin}/smart-home/v1.0/user/devices`, {
    headers: { ...headers, 'X-Request-Id': 'voice-discovery' },
  })).json()).payload.devices as { id: string; name: string; room?: string }[];
  const devices = await discover();
  const names = [...Array.from({ length: 10 }, (_, index) => `Вариант ${index + 1}`),
    ...Array.from({ length: 10 }, (_, index) => `Вопрос ${index + 1}`),
    'Очередь вопросов', 'Повтор вопроса', 'Следующий вопрос', 'Пропуск вопроса'];
  expect(devices.map(device => device.name).sort()).toEqual([...names].sort());
  expect(devices.every(device => device.room === undefined)).toBe(true);

  const action = async (requestId: string, name: string, on = true) => {
    const id = devices.find(device => device.name === name)!.id;
    const response = await jsonRequest('/smart-home/v1.0/user/devices/action', {
      ...headers, 'X-Request-Id': requestId,
    }, { payload: { devices: [{ id, capabilities: [onOff(on)] }] } });
    expect(response.status).toBe(200);
    return (await response.json()).payload.devices[0].capabilities[0].state.action_result;
  };
  const first = asks.service.create({
    client: 'test', channel: 'voice', kind: 'text', question: 'Первый вопрос?', options: ['Да', 'Нет'], station: 'salute:mini',
  });
  const second = asks.service.create({
    client: 'test', channel: 'voice', kind: 'text', question: 'Второй вопрос?', options: ['Раз', 'Два'], station: 'salute:mini',
  });
  expect(await action('before-delivery', 'Вариант 1')).toMatchObject({ status: 'ERROR' });
  asks.service.speakHead();
  await Promise.resolve();
  await stop();
  await start();
  expect(await discover()).toEqual(devices);
  asks.service.speakHead();
  expect(speak).not.toHaveBeenCalled();
  expect(await action('list-options', 'Очередь вопросов')).toEqual({ status: 'DONE' });
  expect(speak.mock.lastCall?.[0]).toContain('Вариант 1: Раз');
  expect(await action('indexed', 'Вопрос 2', false)).toEqual({ status: 'DONE' });
  expect(speak.mock.lastCall?.[0]).toContain('Второй вопрос?');
  expect(speak.mock.lastCall?.[0]).toContain('Вариант 1: Раз');
  expect(await action('missing', 'Вопрос 10')).toEqual({ status: 'DONE' });
  expect(speak.mock.lastCall?.[0]).toContain('Такого вопроса нет. Вопрос 1: Первый вопрос?');
  expect(speak.mock.lastCall?.[0]).toContain('Вариант 1: Да');
  expect(await action('restore-second', 'Вопрос 2')).toEqual({ status: 'DONE' });
  for (const on of [false, true]) {
    expect(await action(`next-${on}`, 'Следующий вопрос', on)).toEqual({ status: 'DONE' });
    expect(speak.mock.lastCall?.[0]).toContain('Второй вопрос?');
    expect(speak.mock.lastCall?.[0]).toContain('Вариант 1: Раз');
    expect(asks.store.get(first.id)?.status).toBe('pending');
    expect(asks.store.get(second.id)?.status).toBe('pending');
  }
  expect(await action('select', 'Вариант 2', false)).toEqual({ status: 'DONE' });
  expect(asks.store.get(second.id)).toMatchObject({ status: 'answered', answer: 'Два' });
  expect(speak.mock.lastCall?.[0]).toContain('Ответ принят. Осталось 1 вопрос, вопрос 1: Первый вопрос?');
  expect(await action('select', 'Вариант 2', false)).toEqual({ status: 'DONE' });

  expect(await action('out-of-range', 'Вариант 10')).toMatchObject({ status: 'ERROR' });
  expect(await action('read-queue', 'Очередь вопросов', false)).toEqual({ status: 'DONE' });
  expect(speak).toHaveBeenLastCalledWith(expect.stringContaining('Первый вопрос?'), undefined, false, undefined, expect.any(Function));
  expect(await action('repeat', 'Повтор вопроса')).toEqual({ status: 'DONE' });
  expect(speak).toHaveBeenLastCalledWith(expect.stringContaining('Первый вопрос?'), undefined, false, undefined, expect.any(Function));
  expect(speak.mock.lastCall?.[0]).toContain('Вариант 1: Да');
  expect(asks.store.get(first.id)?.status).toBe('pending');
  expect(await action('skip', 'Пропуск вопроса')).toEqual({ status: 'DONE' });
  expect(asks.store.get(first.id)?.status).toBe('skipped');
  expect(speak.mock.lastCall?.[0]).toBe('Вопрос пропущен.');
  const silent = asks.service.create({
    client: 'test', channel: 'voice', kind: 'text', question: 'Тихий вопрос?', options: ['Да'], silent: true,
  });
  expect(await action('silent-queue', 'Очередь вопросов')).toEqual({ status: 'DONE' });
  expect(speak.mock.lastCall?.[0]).toBe('Очередь пуста.');
  expect(await action('silent-repeat', 'Повтор вопроса')).toMatchObject({ status: 'ERROR' });
  expect(await action('silent-skip', 'Пропуск вопроса')).toMatchObject({ status: 'ERROR' });
  expect(asks.store.get(silent.id)?.status).toBe('pending');
  asks.service.cancel(silent.id);
  expect(await action('empty-index', 'Вопрос 1')).toEqual({ status: 'DONE' });
  expect(speak.mock.lastCall?.[0]).toBe('Вопросов в очереди нет.');

  const legacy = asks.service.create({
    client: 'test', channel: 'voice', kind: 'text', question: 'Ранее озвученный вопрос?', options: ['Да'],
  });
  asks.store.update(legacy.id, { spokenAt: Date.now() });
  expect(await action('unconfirmed', 'Вариант 1')).toMatchObject({ status: 'ERROR' });
  expect(await action('repeat-unconfirmed', 'Повтор вопроса')).toEqual({ status: 'DONE' });
  expect(await action('confirmed', 'Вариант 1')).toEqual({ status: 'DONE' });
  expect(asks.store.get(legacy.id)).toMatchObject({ status: 'answered', answer: 'Да' });
  expect(outbound).not.toHaveBeenCalled();
});

test('a Yandex batch with multiple close commands rejects them and still reads the queue', async () => {
  const registry = new SmartHomeStore(db, Buffer.alloc(32, 57), false);
  const { code: pairing } = registry.issuePairingCode();
  const flow = registry.beginLink('state', '');
  const { code } = registry.authorize(flow, pairing)!;
  const { access_token } = registry.issueTokens('authorization_code', code)!;
  const headers = { Authorization: `Bearer ${access_token}`, 'X-Request-Id': 'group-on' };
  await fetch(`${origin}/smart-home/v1.0/user/devices`, { headers });
  const ask = asks.service.create({
    client: 'test', channel: 'voice', kind: 'text', question: 'Первый вопрос?', options: ['Да', 'Нет'], station: 'office',
  });
  asks.service.speakHead();
  await Promise.resolve();

  const ids = [aliceControlId(1), aliceControlId('skip'), aliceControlId('queue')];
  const action = async (devices: string[]) => {
    const response = await jsonRequest('/smart-home/v1.0/user/devices/action', headers, {
      payload: { devices: devices.map(id => ({ id, capabilities: [onOff(id !== ids[0])] })) },
    });
    expect(response.status).toBe(200);
    const body = await response.json();
    return body.payload.devices.map((device: { capabilities: { state: { action_result: unknown } }[] }) =>
      device.capabilities[0].state.action_result);
  };
  const invalid = { status: 'ERROR', error_code: 'INVALID_ACTION' };
  expect(await action(ids)).toEqual([invalid, invalid, { status: 'DONE' }]);
  expect(speak).toHaveBeenLastCalledWith(expect.stringContaining('Первый вопрос?'), undefined, false, undefined, expect.any(Function));
  expect(await action([ids[0]])).toEqual([invalid]);
  expect(asks.store.get(ask.id)?.status).toBe('pending');
});

afterEach(async () => {
  await stop();
  rmSync(directory, { recursive: true, force: true });
});

function jsonRequest(path: string, headers: Record<string, string>, body: unknown) {
  return fetch(`${origin}${path}`, {
    method: 'POST',
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

async function tool(name: string, args: object = {}) {
  const response = await jsonRequest('/mcp/smart-home', authorization, {
    jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args },
  });
  expect(response.status).toBe(200);
  return (await response.json()).result;
}

async function createSwitch() {
  const result = await tool('create_switch', {
    name: 'Свет',
    endpoint: { url: endpoint, method: 'POST', headers: { 'X-Key': 'hidden-header-value' }, json: { mode: 'hidden-json-value' } },
  });
  expect(result.structuredContent).toMatchObject({ on: false });
  expect(JSON.stringify(result)).not.toContain('hidden-');
  return result.structuredContent.id as string;
}

test('MCP authenticates separately, encrypts webhooks, and dispatches each new command while replaying a request across restart', async () => {
  expect((await jsonRequest('/mcp/smart-home', { Authorization: 'Bearer other' }, {
    jsonrpc: '2.0', id: 1, method: 'tools/list',
  })).status).toBe(401);
  const id = await createSwitch();
  for (const request_id of ['first', 'second']) {
    expect((await tool('set_state', { id, on: true, request_id })).structuredContent).toMatchObject({ status: 'DONE', on: true });
  }
  expect(outbound).toHaveBeenCalledTimes(2);
  expect(outbound.mock.calls[0][0]).toMatchObject({
    url: endpoint,
    method: 'POST',
    headers: { 'x-key': 'hidden-header-value' },
    json: { mode: 'hidden-json-value', on: true },
  });
  outbound.mockResolvedValueOnce(503);
  expect((await tool('set_state', { id, on: false, request_id: 'failure' })).structuredContent).toMatchObject({ status: 'ERROR', on: true });
  expect((await tool('get_switch', { id })).structuredContent).toMatchObject({ on: true });
  expect(JSON.stringify(await tool('history', { id }))).not.toContain('hidden-');

  await stop();
  expect(readFileSync(join(directory, 'test.sqlite')).includes(Buffer.from('hidden-'))).toBe(false);
  await start();
  expect((await tool('set_state', { id, on: true, request_id: 'second' })).structuredContent).toMatchObject({ status: 'DONE', on: true });
  expect(outbound).toHaveBeenCalledTimes(3);
});

test('Yandex account linking requires a one-use pairing code and refresh and unlink invalidate previous tokens', async () => {
  const setup = await tool('create_pairing_code');
  const pairing = setup.structuredContent.code;
  const oauth = {
    response_type: 'code', client_id: 'test-client', redirect_uri: redirectUri, state: 'opaque-state',
  };
  const authUrl = `${origin}/smart-home/oauth/authorize?${new URLSearchParams(oauth)}`;
  const invalidRedirect = await fetch(authUrl + '&redirect_uri=https%3A%2F%2Fother.example.org', { redirect: 'manual' });
  expect(invalidRedirect.status).toBe(400);
  const invalidState = await fetch(authUrl.replace('state=opaque-state', 'state='), { redirect: 'manual' });
  expect(invalidState.status).toBe(400);
  const login = await fetch(authUrl, { redirect: 'manual' });
  expect(login.status).toBe(200);
  const formAction = (response: Response) => response.headers.get('Content-Security-Policy')
    ?.split(';').map(directive => directive.trim()).find(directive => directive.startsWith('form-action '));
  expect(formAction(login)).toBe("form-action 'self'");
  const hiddenFlow = /name="flow" value="([^"]+)"/.exec(await login.text())?.[1];
  expect(hiddenFlow).toBeTruthy();
  const cookie = login.headers.get('Set-Cookie')?.split(';')[0];
  expect(cookie).toBeTruthy();
  const post = (url: string, body: Record<string, string>, withCookie = true) => fetch(url, {
    method: 'POST', redirect: 'manual', body: new URLSearchParams(body),
    headers: withCookie ? { Cookie: cookie! } : {},
  });
  const unbound = await post(authUrl, { flow: hiddenFlow!, pairing_code: pairing }, false);
  expect(unbound.status).toBe(400);
  expect(await unbound.text()).toContain('Форма привязки устарела');
  expect((await post(authUrl, { flow: 'wrong', pairing_code: pairing })).status).toBe(400);
  const retry = await post(authUrl, { flow: hiddenFlow!, pairing_code: 'incorrect' });
  expect(retry.status).toBe(400);
  expect(formAction(retry)).toBe("form-action 'self'");
  const linked = await post(authUrl, { flow: hiddenFlow!, pairing_code: pairing });
  expect(linked.status).toBe(200);
  expect(linked.headers.get('Location')).toBeNull();
  expect(linked.headers.get('Referrer-Policy')).toBe('no-referrer');
  const continuation = await linked.text();
  const userLink = /href="([^"]+)">Продолжить в Яндекс/.exec(continuation)?.[1];
  expect(userLink).toBeTruthy();
  expect(continuation).toContain(`http-equiv="refresh" content="0;url=${userLink}"`);
  const callback = new URL(userLink!.replace(/&amp;/g, '&'));
  expect(callback.origin + callback.pathname).toBe(redirectUri);
  expect(callback.searchParams.get('state')).toBe(oauth.state);
  expect((await post(authUrl, { flow: hiddenFlow!, pairing_code: pairing })).status).toBe(400);
  const oauthToken = (body: Record<string, string>) => post(`${origin}/smart-home/oauth/token`, {
    client_id: 'test-client', client_secret: 'oauth-secret-for-tests', ...body,
  });
  const exchange = { grant_type: 'authorization_code', code: callback.searchParams.get('code')! };
  expect((await oauthToken({ ...exchange, redirect_uri: 'https://other.example.org' })).status).toBe(400);
  const issued = await (await oauthToken({ ...exchange, redirect_uri: redirectUri })).json();
  expect(issued.token_type).toBe('Bearer');
  expect((await oauthToken({ ...exchange, redirect_uri: redirectUri })).status).toBe(400);
  const refreshed = await (await oauthToken({ grant_type: 'refresh_token', refresh_token: issued.refresh_token })).json();
  expect(refreshed.access_token).not.toBe(issued.access_token);

  const devices = (accessToken: string) => fetch(`${origin}/smart-home/v1.0/user/devices`, {
    headers: { Authorization: `Bearer ${accessToken}`, 'X-Request-Id': 'discovery' },
  });
  expect((await devices(token)).status).toBe(401);
  expect((await devices(issued.access_token)).status).toBe(401);
  const id = await createSwitch();
  new SmartHomeStore(db, Buffer.alloc(32, 57), false).ensureProgressSwitch('Гостиная');
  const discovery = await devices(refreshed.access_token);
  expect(discovery.status).toBe(200);
  const discovered = await discovery.json();
  expect(discovered.payload.devices).toEqual(expect.arrayContaining([
    expect.objectContaining({ id, type: 'devices.types.switch' }),
    expect.objectContaining({ id: progressSwitchId, name: 'Уведомления', room: 'Гостиная', type: 'devices.types.switch' }),
  ]));
  expect(JSON.stringify(discovered)).not.toContain('hidden-');

  const yandex = (path: string, requestId: string, body: unknown) => jsonRequest(`/smart-home/v1.0/user/${path}`, {
    Authorization: `Bearer ${refreshed.access_token}`, 'X-Request-Id': requestId,
  }, body);
  const action = async (requestId: string, on: boolean, switchId = id) => {
    const response = await yandex('devices/action', requestId, { payload: { devices: [{ id: switchId, capabilities: [onOff(on)] }] } });
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.request_id).toBe(requestId);
    return body.payload.devices[0].capabilities[0].state.action_result;
  };
  expect(await action('progress-on', true, progressSwitchId)).toEqual({ status: 'DONE' });
  const progress = await yandex('devices/query', 'check-progress', { devices: [{ id: progressSwitchId }] });
  expect((await progress.json()).payload.devices).toEqual([{ id: progressSwitchId, capabilities: [onOff(true)] }]);
  expect(await action('progress-off', false, progressSwitchId)).toEqual({ status: 'DONE' });
  expect(outbound).not.toHaveBeenCalled();
  expect(await action('switch-on-1', true)).toEqual({ status: 'DONE' });
  expect(await action('switch-on-1', true)).toEqual({ status: 'DONE' });
  expect(await action('switch-on-1', false)).toEqual({ status: 'ERROR', error_code: 'INVALID_ACTION' });
  expect(await action('switch-on-2', true)).toEqual({ status: 'DONE' });
  const query = await yandex('devices/query', 'query', { devices: [{ id }, { id: 'unknown-switch' }] });
  expect((await query.json()).payload.devices).toEqual([
    { id, capabilities: [onOff(true)] }, { id: 'unknown-switch', error_code: 'DEVICE_NOT_FOUND' },
  ]);
  expect(outbound).toHaveBeenCalledTimes(2);
  expect(outbound.mock.calls[0][0]).toMatchObject({ headers: { 'idempotency-key': expect.stringMatching(/^[0-9a-f]{64}$/) } });
  expect((await jsonRequest('/smart-home/v1.0/user/unlink', {
    Authorization: `Bearer ${refreshed.access_token}`, 'X-Request-Id': 'unlink',
  }, {})).status).toBe(200);
  expect((await devices(refreshed.access_token)).status).toBe(401);
  expect((await oauthToken({ grant_type: 'refresh_token', refresh_token: refreshed.refresh_token })).status).toBe(400);
});

test('managed enrollment keeps the existing device and its state when configuration is unchanged', async () => {
  expect(typeof createManagedSmartHomeRegistry).toBe('function');
  const registry = createManagedSmartHomeRegistry({ encryptionKey: Buffer.alloc(32, 57) }, db);
  const device = { key: 'example-display', name: 'Демонстрация', room: 'Лаборатория', endpoint: { url: endpoint, method: 'GET' as const } };
  const added = registry.upsert(device);
  expect(added).toMatchObject({ name: 'Демонстрация', room: 'Лаборатория', on: false });
  expect((await tool('set_state', { id: added.id, on: true })).isError).toBe(true);
  expect(outbound).not.toHaveBeenCalled();
  const store = new SmartHomeStore(db, Buffer.alloc(32, 57), false);
  expect(await store.action(added.id, true, 'yandex', 'enrollment-on', outbound)).toMatchObject({ status: 'DONE' });
  const unchanged = registry.upsert(device);
  expect(unchanged).toMatchObject({ id: added.id, on: true });
  const renamed = registry.upsert({ ...device, name: 'Лампа статуса' });
  expect(renamed).toMatchObject({ id: added.id, name: 'Лампа статуса', on: true });
  const replaced = registry.upsert({ ...device, endpoint: { ...device.endpoint, query: { v: 2 } } });
  expect(replaced).toMatchObject({ id: added.id, on: false });
  expect((await tool('list_switches')).structuredContent.switches).toHaveLength(0);
});


test('enables the MCP on its own and rejects a partial Yandex configuration', () => {
  const env = { SMART_HOME_MCP_TOKEN: token + '_extra', SMART_HOME_ENCRYPTION_KEY: Buffer.alloc(32, 57).toString('base64') };
  expect(smartHomeConfigFromEnv({})).toBeUndefined();
  expect(smartHomeConfigFromEnv(env)).toMatchObject({ mcpToken: env.SMART_HOME_MCP_TOKEN });
  expect(() => smartHomeConfigFromEnv({ ...env, SMART_HOME_YANDEX_CLIENT_ID: 'only-id' })).toThrow('SMART_HOME');
  expect(() => smartHomeConfigFromEnv({ ...env, MCP_TOKEN: env.SMART_HOME_MCP_TOKEN })).toThrow('SMART_HOME');
});

test('a managed switch can retire itself while its webhook is running', async () => {
  const registry = createManagedSmartHomeRegistry({ encryptionKey: Buffer.alloc(32, 57) }, db);
  const name = 'Подтвердить';
  const device = { key: 'plan-identifier:revision', name, endpoint: { url: endpoint } };
  const added = registry.upsert(device);
  outbound.mockImplementationOnce(async () => {
    expect(registry.remove(device.key)).toBe(true);
    return 204;
  });
  const store = new SmartHomeStore(db, Buffer.alloc(32, 57), false);
  const result = await store.action(added.id, true, 'yandex', 'confirmation', outbound);
  expect(result).toMatchObject({ status: 'DONE' });
  expect((await tool('list_switches')).structuredContent.switches).toEqual([]);
  expect(await store.action(added.id, true, 'yandex', 'confirmation-again', outbound)).toMatchObject({
    status: 'ERROR', error_code: 'DEVICE_NOT_FOUND',
  });
  expect(outbound).toHaveBeenCalledTimes(1);
});


test('dispatches separate GET and POST templates and resets saved state without dispatch', async () => {
  const result = await tool('create_switch', {
    name: 'Лампа',
    on: { url: 'https://switch.example.com/lamp-on', query: { speed: 3 } },
    off: { url: 'https://switch.example.com/lamp-off', method: 'POST', query: { fast: false }, json: { speed: 0 } },
  });
  const id = result.structuredContent.id;
  await tool('set_state', { id, on: true });
  await tool('set_state', { id, on: false });
  expect(outbound.mock.calls[0][0]).toMatchObject({
    url: 'https://switch.example.com/lamp-on', method: 'GET', query: { speed: 3 },
  });
  expect(outbound.mock.calls[1][0]).toMatchObject({
    url: 'https://switch.example.com/lamp-off', method: 'POST', query: { fast: false }, json: { speed: 0 },
  });
  await tool('set_state', { id, on: true });
  expect((await tool('reset_state', { id })).structuredContent).toMatchObject({ on: false });
  expect(outbound).toHaveBeenCalledTimes(3);
  expect((await tool('create_switch', {
    name: 'Зарезервированный заголовок',
    endpoint: { url: endpoint, headers: { 'Idempotency-Key': 'custom' } },
  })).isError).toBe(true);
});

test('persists notification changes and only settles the delivery revision that was sent', async () => {
  const key = Buffer.alloc(32, 57);
  let store = new SmartHomeStore(db, key, true);
  const flow = store.beginLink('state', '');
  const authorizationCode = store.authorize(flow, store.issuePairingCode().code)?.code;
  const access = store.issueTokens('authorization_code', authorizationCode!)!.access_token;
  const family = store.accessFamily(access)!;
  store.discovered(family);
  const device = store.create({ name: 'Лампа', room: null }, { endpoint: { url: endpoint, method: 'GET' } });
  const discovery = store.dueCallback()!;
  expect(discovery.kind).toBe('discovery');
  store.settleCallback(discovery, false);
  await store.action(device.id, true, 'mcp', 'one', outbound);
  const previous = store.dueCallback()!;
  expect(previous).toMatchObject({ kind: 'state', device_id: device.id, enabled: 1 });

  await stop();
  await start();
  store = new SmartHomeStore(db, key, true);
  expect(store.dueCallback()).toMatchObject({ revision: previous.revision });
  await store.action(device.id, false, 'mcp', 'two', outbound);
  store.settleCallback(previous, false);
  expect(store.dueCallback()).toMatchObject({ device_id: device.id, enabled: 0 });
  store.unlink(family);
  expect(store.dueCallback()).toBeUndefined();
});

test('answer targets the question most recently read by its Alice number', async () => {
  const registry = new SmartHomeStore(db, Buffer.alloc(32, 57), false);
  const { code: pairing } = registry.issuePairingCode();
  const flow = registry.beginLink('state', '');
  const { code } = registry.authorize(flow, pairing)!;
  const { access_token } = registry.issueTokens('authorization_code', code)!;
  const headers = { Authorization: `Bearer ${access_token}` };
  await fetch(`${origin}/smart-home/v1.0/user/devices`, { headers });
  const first = asks.service.create({ client: 'test', channel: 'voice', kind: 'text', question: 'Первый?', options: ['Да'] });
  const second = asks.service.create({ client: 'test', channel: 'voice', kind: 'text', question: 'Второй?', options: ['Нет'] });
  asks.service.speakHead();
  await Promise.resolve();
  const act = async (id: string, request: string) => {
    const response = await jsonRequest('/smart-home/v1.0/user/devices/action', { ...headers, 'X-Request-Id': request }, {
      payload: { devices: [{ id, capabilities: [onOff(true)] }] },
    });
    return (await response.json()).payload.devices[0].capabilities[0].state.action_result;
  };
  expect(await act(aliceControlId('question1'), 'read-first')).toEqual({ status: 'DONE' });
  expect(await act(aliceControlId(1), 'answer-read')).toEqual({ status: 'DONE' });
  expect(asks.store.get(first.id)).toMatchObject({ status: 'answered', answer: 'Да' });
  expect(asks.store.get(second.id)?.status).toBe('pending');
});
