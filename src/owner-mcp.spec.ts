import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import type { CaptchaOrchestrator } from './orchestrator';

const owner = 'a1'.repeat(32);
const legacy = {
  '/mcp': 'legacy-questions-for-tests',
  '/mcp/codex-status': 'legacy-status-read-token-for-tests',
  '/mcp/plans': 'legacy-plans-mcp-token-for-tests',
  '/mcp/smart-home': 'legacy-smart-home-mcp-token-for-tests',
};
const collector = 'codex-snapshot-collector-token-for-tests';
const executor = 'c3'.repeat(32);
const rest = 'human4ai-rest-client-for-tests';
const oauthClient = 'yandex-client-for-tests';
const oauthSecret = 'yandex-oauth-secret-for-tests';
const catalogs = [
  { path: '/mcp', names: ['ask_user', 'wait_answer', 'cancel_ask', 'alice_say', 'salute_say', 'voice_say', 'telegram_send', 'stations_list', 'ocr', 'wait_ci', 'queue_status', 'notify_progress'] },
  { path: '/mcp/codex-status', names: ['codex_status'] },
  { path: '/mcp/plans', names: ['show_plan', 'stage_plan'] },
  { path: '/mcp/smart-home', names: [
    'create_pairing_code', 'list_switches', 'get_switch', 'create_switch', 'update_switch',
    'delete_switch', 'set_state', 'reset_state', 'history',
  ] },
] as const;

async function start(ownerToken?: string, { plansEnabled = true } = {}) {
  const savedEnv = process.env;
  process.env = {
    ...savedEnv,
    DOTENV_CONFIG_PATH: '/dev/null',
    PUBLIC_URL: 'https://human4ai.example',
    MCP_TOKEN: legacy['/mcp'],
    CODEX_STATUS_READ_TOKEN: legacy['/mcp/codex-status'],
    CODEX_PLAN_MCP_TOKEN: plansEnabled ? legacy['/mcp/plans'] : '',
    CODEX_STATUS_MAC_TOKEN: collector,
    CODEX_STATUS_DESKTOP_TOKEN: '',
    CODEX_STATUS_LIVING_TOKEN: '',
    CODEX_STATUS_OFFICE_TOKEN: '',
    CODEX_PLAN_EXECUTION_TOKEN: plansEnabled ? executor : '',
    CLIENT_TOKENS: `${rest}:rest-test`,
    TELEGRAM_CAPTCHA_BOT_TOKEN: '',
    SMART_HOME_MCP_TOKEN: legacy['/mcp/smart-home'],
    SMART_HOME_YANDEX_CLIENT_ID: oauthClient,
    SMART_HOME_YANDEX_CLIENT_SECRET: oauthSecret,
    SMART_HOME_YANDEX_REDIRECT_URI: '',
    SMART_HOME_YANDEX_SKILL_ID: '',
    SMART_HOME_YANDEX_DIALOGS_TOKEN: '',
    SMART_HOME_ENCRYPTION_KEY: Buffer.alloc(32, 18).toString('base64'),
  };
  delete process.env.HUMAN4AI_OWNER_MCP_TOKEN;
  if (ownerToken !== undefined) process.env.HUMAN4AI_OWNER_MCP_TOKEN = ownerToken;
  jest.resetModules();

  const { createServer } = require('./server') as typeof import('./server');
  const { TaskStore } = require('./db') as typeof import('./db');
  const { AskStore, AskService } = require('./asks') as typeof import('./asks');
  const { TelegramClient } = require('./telegram') as typeof import('./telegram');
  const { VoiceService } = require('./voice/voice.service') as typeof import('./voice/voice.service');
  const store = new TaskStore(':memory:');
  const voice = new VoiceService();
  jest.spyOn(voice, 'stations').mockResolvedValue([]);
  const askStore = new AskStore(store.db);
  const telegram = new TelegramClient();
  let app: ReturnType<typeof createServer>;
  try {
    app = createServer(store, {} as CaptchaOrchestrator, {
      store: askStore,
      service: new AskService(askStore, telegram, 1000, voice),
    }, voice);
  } catch (error) {
    store.db.close();
    process.env = savedEnv;
    throw error;
  }
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const request = (path: string, token?: string, init: RequestInit = {}) => {
    const headers = new Headers(init.headers);
    if (token) headers.set('Authorization', `Bearer ${token}`);
    return fetch(base + path, { ...init, headers, redirect: 'manual' });
  };
  const rpc = (path: string, token?: string, tool?: string) => request(path, token, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(tool
      ? { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: tool, arguments: {} } }
      : { jsonrpc: '2.0', id: 1, method: 'tools/list' }),
  });

  return { request, rpc, async close() {
    try {
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    } finally {
      app.locals.closeCodexStatus?.();
      store.db.close();
      process.env = savedEnv;
    }
  } };
}

describe('общий ключ владельца Human4AI MCP', () => {
  let server: Awaited<ReturnType<typeof start>>;

  beforeAll(async () => { server = await start(owner); });
  afterAll(async () => { await server?.close(); });

  it.each(catalogs)('возвращает существующий каталог $path с общим ключом', async ({ path, names }) => {
    const legacyResponse = await server.rpc(path, legacy[path]);
    expect(legacyResponse.status).toBe(200);
    const legacyCatalog = await legacyResponse.json();
    expect(legacyCatalog.result.tools.map((tool: { name: string }) => tool.name).sort()).toEqual([...names].sort());

    const ownerResponse = await server.rpc(path, owner);
    expect(ownerResponse.status).toBe(200);
    expect(await ownerResponse.json()).toEqual(legacyCatalog);
  });

  it.each([
    { path: '/mcp', tool: 'queue_status', content: { pending: [], stations: [] } },
    { path: '/mcp/codex-status', tool: 'codex_status', content: { sessions: [] } },
    { path: '/mcp/smart-home', tool: 'list_switches', content: { switches: [] } },
  ])('выполняет $tool с общим ключом', async ({ path, tool, content }) => {
    const response = await server.rpc(path, owner, tool);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ result: { structuredContent: content } });
  });

  it.each(catalogs)('отклоняет неверные и чужие ключи в $path', async ({ path }) => {
    const otherLegacy = Object.entries(legacy).filter(([route]) => route !== path).map(([, token]) => token);
    for (const token of [undefined, 'b2'.repeat(32), ...otherLegacy, collector, executor, rest, oauthSecret]) {
      expect((await server.rpc(path, token)).status).toBe(401);
    }
  });

  it('сохраняет отдельную авторизацию REST, сбора статуса, очереди исполнения и OAuth', async () => {
    const queue = '/api/voice/queue';
    const status = '/api/codex/status';
    const snapshot = '/api/codex/snapshots/mac';
    const execution = '/api/codex/plans/execution';
    const oauth = '/smart-home/oauth/token';
    const xhr = { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: '{}' };
    const oauthRequest = (secret: string) => server.request(oauth, owner, {
      method: 'POST', body: new URLSearchParams({ client_id: oauthClient, client_secret: secret, grant_type: 'refresh_token' }),
    });

    expect((await server.request(queue, owner, { headers: { 'X-Token': owner } })).status).toBe(401);
    expect((await server.request(queue, undefined, { headers: { 'X-Token': rest } })).status).toBe(200);
    expect((await server.request(status, owner)).status).toBe(401);
    expect((await server.request(status, legacy['/mcp/codex-status'])).status).toBe(200);
    expect((await server.request(snapshot, owner, xhr)).status).toBe(401);
    expect((await server.request(snapshot, collector, xhr)).status).toBe(400);
    expect((await server.request(execution, owner)).status).toBe(401);
    expect((await server.request(execution, executor)).status).toBe(204);
    expect((await server.request('/smart-home/v1.0/user/devices', owner)).status).toBe(401);
    expect((await oauthRequest(owner)).status).toBe(401);
    const authorized = await oauthRequest(oauthSecret);
    expect(authorized.status).toBe(400);
    expect(await authorized.json()).toMatchObject({ error: 'invalid_grant' });
  });
});

it('при отсутствии общего ключа работают прежние ключи MCP', async () => {
  const server = await start();
  try {
    for (const { path } of catalogs) {
      expect((await server.rpc(path, legacy[path])).status).toBe(200);
      expect((await server.rpc(path, owner)).status).toBe(401);
    }
  } finally {
    await server.close();
  }
});

it('общий ключ не включает MCP планов без ключей планирования и исполнения', async () => {
  const server = await start(owner, { plansEnabled: false });
  try {
    expect((await server.rpc('/mcp/codex-status', owner)).status).toBe(200);
    expect((await server.rpc('/mcp/plans', legacy['/mcp/plans'])).status).toBe(401);
    expect((await server.rpc('/mcp/plans', owner)).status).toBe(401);
  } finally {
    await server.close();
  }
});

it.each([
  { reason: 'совпадает с ключом исполнения', key: executor },
  { reason: 'содержит заглавные буквы', key: 'D4'.repeat(32) },
  { reason: 'короче 64 символов', key: 'd4'.repeat(31) },
])('сервер отклоняет конфигурацию, если общий ключ $reason', async ({ key }) => {
  await expect(start(key).then(server => server.close())).rejects.toThrow(/HUMAN4AI_OWNER_MCP_TOKEN/);
});
