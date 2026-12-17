import Database from 'better-sqlite3';
import { randomUUID, timingSafeEqual } from 'node:crypto';
import express, { NextFunction, Request, Response } from 'express';
import { hasOwnerMcpBearer } from './owner-mcp-auth';
import type { SaluteSmartHome } from './salute/runtime';
import { callSaluteSmartHomeTool, saluteSmartHomeTools } from './salute/smart-home-tools';
import { capabilityType, digest, isAliceControl, onOff, progressSwitchId, SmartHomeStore } from './smart-home-store';
import { type AliceQuestionControlsOptions, createAliceQuestionControls } from './smart-home-alice';
import { InputError, object, parseWebhooks, sendWebhook, Webhook, WebhookSender } from './smart-home-webhook';

const base = '/smart-home';
const authorizePath = `${base}/oauth/authorize`;
const mcpPath = '/mcp/smart-home';
const ownerId = 'human4ai-owner';
const yandexRedirect = 'https://social.yandex.net/broker/redirect';
const flowCookie = '__Host-human4ai-smart-home';
const json = express.json({ limit: '40kb' });
const form = express.urlencoded({ extended: false, limit: '5kb', parameterLimit: 16 });

export interface SmartHomeConfig {
  databasePath?: string;
  mcpToken: string;
  clientId?: string;
  clientSecret?: string;
  redirectUri: string;
  encryptionKey: Buffer;
  callback?: { skillId: string; token: string };
}

export function smartHomeConfigFromEnv(env: NodeJS.ProcessEnv, databasePath?: string): SmartHomeConfig | undefined {
  const mcpToken = env.SMART_HOME_MCP_TOKEN;
  const clientId = env.SMART_HOME_YANDEX_CLIENT_ID;
  const clientSecret = env.SMART_HOME_YANDEX_CLIENT_SECRET;
  const redirectUri = env.SMART_HOME_YANDEX_REDIRECT_URI || yandexRedirect;
  const encodedKey = env.SMART_HOME_ENCRYPTION_KEY;
  const skillId = env.SMART_HOME_YANDEX_SKILL_ID;
  const callbackToken = env.SMART_HOME_YANDEX_DIALOGS_TOKEN;
  if (![mcpToken, clientId, clientSecret, encodedKey, skillId, callbackToken].some(Boolean)) return undefined;
  if (!mcpToken || mcpToken.length < 24 || Boolean(clientId) !== Boolean(clientSecret) ||
      (clientSecret && clientSecret.length < 24) || mcpToken === clientSecret || mcpToken === env.MCP_TOKEN ||
      !encodedKey || !/^[A-Za-z0-9+/]{43}=$/.test(encodedKey) ||
      Buffer.from(encodedKey, 'base64').length !== 32 || redirectUri !== yandexRedirect ||
      Boolean(skillId) !== Boolean(callbackToken) || (skillId && (!clientId || !/^[\w-]{1,100}$/.test(skillId)))) {
    throw new Error('Некорректная конфигурация SMART_HOME_*');
  }
  return {
    databasePath,
    mcpToken,
    clientId,
    clientSecret,
    redirectUri,
    encryptionKey: Buffer.from(encodedKey, 'base64'),
    ...(skillId && callbackToken ? { callback: { skillId, token: callbackToken } } : {}),
  };
}

function sameSecret(actual: unknown, expected: string): boolean {
  return typeof actual === 'string' && actual.length <= 2048 &&
    timingSafeEqual(Buffer.from(digest(actual), 'hex'), Buffer.from(digest(expected), 'hex'));
}

function scalar(value: unknown, max = 128): value is string {
  return typeof value === 'string' && Boolean(value.length) && value.length <= max && !/[\u0000-\u001f\u007f]/.test(value);
}

function switchText(value: unknown, name: string) {
  if (typeof value !== 'string' || !scalar(value.trim(), 80)) throw new InputError(`Укажите ${name} длиной до 80 символов`);
  return value.trim();
}

function technicalId(value: unknown): value is string {
  return typeof value === 'string' && /^[a-zA-Z0-9_.:-]{1,128}$/.test(value);
}

function bearer(req: Request): string | undefined {
  return /^Bearer ([^\s,]{1,2048})$/i.exec(req.get('Authorization') ?? '')?.[1];
}

const endpointSchema = {
  type: 'object',
  properties: {
    url: { type: 'string', description: 'Публичный HTTPS URL на порту 443' },
    method: { type: 'string', enum: ['GET', 'POST'], default: 'GET' },
    query: { type: 'object', additionalProperties: { type: ['string', 'number', 'boolean'] } },
    headers: { type: 'object', additionalProperties: { type: 'string' } },
    json: { description: 'Тело JSON для POST. При использовании endpoint передайте объект.' },
  },
  required: ['url'],
  additionalProperties: false,
};

const deviceIdSchema = { type: 'string', description: 'Идентификатор выключателя' };
const switchFields = {
  name: { type: 'string', minLength: 1, maxLength: 80 },
  room: { type: ['string', 'null'], minLength: 1, maxLength: 80 },
  endpoint: {
    ...endpointSchema,
    description: 'Один вебхук. Для GET поле on добавляется в URL, для POST — в JSON.',
  },
  on: { ...endpointSchema, description: 'Вебхук включения. Укажите вместе с off.' },
  off: { ...endpointSchema, description: 'Вебхук выключения. Укажите вместе с on.' },
};

function tool(name: string, description: string, properties: object, required: string[] = []) {
  return { name, description, inputSchema: { type: 'object', properties, required, additionalProperties: false } };
}

const tools = [
  tool('create_pairing_code', 'Создать одноразовый код привязки навыка Яндекс Умного дома.', {}),
  tool('list_switches', 'Вернуть выключатели и сохранённое состояние.', {}),
  tool('get_switch', 'Получить выключатель и сохранённое состояние.', { id: deviceIdSchema }, ['id']),
  tool('create_switch', 'Создать выключатель с вебхуком. Начальное состояние — выключено.', switchFields, ['name']),
  tool('update_switch', 'Изменить выключатель. Замена вебхука сбрасывает сохранённое состояние.', { id: deviceIdSchema, ...switchFields }, ['id']),
  tool('delete_switch', 'Удалить выключатель.', { id: deviceIdSchema }, ['id']),
  tool('set_state', 'Выполнить команду выключателя через вебхук. Для повторной доставки передайте прежний request_id.', {
    id: deviceIdSchema,
    on: { type: 'boolean' },
    request_id: { type: 'string', description: 'Идентификатор операции для защиты от повторной отправки' },
  }, ['id', 'on']),
  tool('reset_state', 'Сбросить сохранённое состояние выключателя на «выключено» без HTTP-запроса.', { id: deviceIdSchema }, ['id']),
  tool('history', 'Показать результаты отправки команд без реквизитов вебхуков.', {
    id: deviceIdSchema,
    limit: { type: 'integer', minimum: 1, maximum: 100, default: 30 },
  }),
];

function linkPage(flow: string, failure = false) {
  return `<!doctype html><html lang="ru"><meta charset="utf-8"><meta name="viewport" content="width=device-width">
<title>Подключение Human4AI к Яндекс Умному дому</title>
<h1>Подключение Human4AI</h1>
<p>Введите одноразовый код привязки, полученный через Human4AI.</p>
${failure ? '<p role="alert">Код недействителен или истёк.</p>' : ''}
<form action="${authorizePath}" method="post">
<input type="hidden" name="flow" value="${flow}">
<label>Код привязки <input name="pairing_code" required maxlength="16" type="password" autocomplete="one-time-code"></label>
<button type="submit">Подключить</button></form></html>`;
}

function continueLinkPage(url: URL) {
  const link = url.href.replaceAll('&', '&amp;');
  return `<!doctype html><html lang="ru"><meta charset="utf-8"><meta name="viewport" content="width=device-width">
<title>Продолжение привязки Human4AI</title>
<meta http-equiv="refresh" content="0;url=${link}">
<h1>Код принят</h1>
<p>Если переход не начался, продолжите в этой вкладке.</p>
<p><a href="${link}">Продолжить в Яндекс</a></p></html>`;
}

function oauthError(res: Response, error: string, status = 400) {
  return res.status(status).json({ error });
}

function requestId(req: Request): string | undefined {
  const value = req.get('X-Request-Id');
  return technicalId(value) ? value : undefined;
}

function yandexDeviceList(value: unknown): Record<string, unknown>[] {
  if (!Array.isArray(value) || value.length > 101) throw new InputError('Недопустимый список устройств');
  const devices = value.map(object);
  const ids = new Set<unknown>();
  for (const device of devices) {
    if (!technicalId(device.id) || ids.has(device.id)) throw new InputError('Недопустимый идентификатор устройства');
    ids.add(device.id);
  }
  return devices;
}

function clientCredentials(req: Request): { clientId?: unknown; clientSecret?: unknown } {
  const basic = /^Basic ([a-z0-9+/=]{1,2048})$/i.exec(req.get('Authorization') ?? '');
  if (!basic) return { clientId: req.body?.client_id, clientSecret: req.body?.client_secret };
  if (req.body?.client_id !== undefined || req.body?.client_secret !== undefined) return {};
  try {
    const value = Buffer.from(basic[1], 'base64').toString('utf8');
    const colon = value.indexOf(':');
    if (colon < 1) return {};
    const decode = (part: string) => decodeURIComponent(part.replace(/\+/g, ' '));
    return { clientId: decode(value.slice(0, colon)), clientSecret: decode(value.slice(colon + 1)) };
  } catch {
    return {};
  }
}

type ManagedWebhook = Omit<Webhook, 'method'> & { method?: Webhook['method'] };

export function createManagedSmartHomeRegistry(config: Pick<SmartHomeConfig, 'encryptionKey' | 'callback'>, db: Database.Database) {
  const store = new SmartHomeStore(db, config.encryptionKey, Boolean(config.callback));
  return {
    ensureProgressSwitch: (room: string | null) => store.ensureProgressSwitch(room),
    progressEnabled: () => store.get(progressSwitchId)?.on === true,
    remove(key: string) {
      if (!technicalId(key)) throw new InputError('Недопустимый ключ выключателя');
      return store.removeManaged(key);
    },
    upsert(input: {
      key: string; name: string; room?: string | null;
      endpoint?: ManagedWebhook; on?: ManagedWebhook; off?: ManagedWebhook;
    }) {
      if (!technicalId(input.key)) throw new InputError('Недопустимый ключ выключателя');
      const webhooks = parseWebhooks(input);
      if (!webhooks) throw new InputError('Укажите вебхук');
      return store.upsertManaged(input.key, {
        name: switchText(input.name, 'название'),
        room: input.room == null ? null : switchText(input.room, 'комнату'),
      }, webhooks);
    },
  };
}

export function createSmartHomeRouter(config: SmartHomeConfig, options: {
  salute?: SaluteSmartHome;
  db?: Database.Database;
  ownerMcpToken?: Buffer;
  outbound?: WebhookSender;
  notify?: WebhookSender;
  voiceQuestions?: AliceQuestionControlsOptions;
} = {}) {
  const router = express.Router();
  const db = options.db ?? new Database(config.databasePath ?? ':memory:');
  const store = new SmartHomeStore(db, config.encryptionKey, Boolean(config.callback));
  const outbound = options.outbound ?? sendWebhook;
  const { clientId, clientSecret } = config;
  const alice = clientId && clientSecret && options.voiceQuestions ? createAliceQuestionControls(options.voiceQuestions) : undefined;
  if (alice) store.registerAliceControls(alice.devices);
  const yandexTools = clientId && clientSecret ? tools : tools.filter(entry => entry.name !== 'create_pairing_code');
  const availableTools = options.salute ? [...yandexTools, ...saluteSmartHomeTools] : yandexTools;

  if (config.callback) {
    const { skillId, token } = config.callback;
    const notify = options.notify ?? sendWebhook;
    let draining = false;
    const flush = async () => {
      if (draining) return;
      if (!db.open) {
        clearInterval(timer);
        return;
      }
      const event = store.dueCallback();
      if (!event) return;
      draining = true;
      let retry = true;
      try {
        const payload = event.kind === 'discovery' ? { user_id: ownerId } : {
          user_id: ownerId,
          devices: [{ id: event.device_id, capabilities: [onOff(Boolean(event.enabled))] }],
        };
        const status = await notify({
          url: `https://dialogs.yandex.net/api/v1/skills/${skillId}/callback/${event.kind}`,
          method: 'POST',
          headers: { Authorization: `OAuth ${token}` },
          json: { ts: event.ts / 1000, payload },
        });
        retry = status === 429 || status >= 500 || status === 401;
      } catch {
        // Network errors are retried without logging the request.
      } finally {
        draining = false;
        if (db.open) store.settleCallback(event, retry);
      }
    };
    const timer = setInterval(() => {
      void flush().catch(() => console.error('[smart-home] Не удалось обработать очередь уведомлений'));
    }, 1500);
    timer.unref();
  }

  const inFlight = new Map<string, { id: string; on: boolean; result: ReturnType<SmartHomeStore['action']> }>();

  async function act(id: string, on: boolean, source: 'mcp' | 'yandex', key: string, hasAccess?: () => boolean) {
    const existing = inFlight.get(key);
    if (existing) return existing.on === on && existing.id === id ? existing.result : { status: 'ERROR', error_code: 'INVALID_ACTION' };
    if (inFlight.size >= 24) return { status: 'ERROR', error_code: 'DEVICE_BUSY' };
    const result = alice && hasAccess && isAliceControl(id)
      ? store.pulse(id, on, key, () => alice.act(id, hasAccess))
      : store.action(id, on, source, key, outbound);
    inFlight.set(key, { id, on, result });
    try {
      return await result;
    } finally {
      inFlight.delete(key);
    }
  }

  async function callTool(body: Record<string, unknown>) {
    const params = object(body.params);
    const name = availableTools.find(entry => entry.name === params.name);
    if (!name) throw new InputError('Неизвестный инструмент');
    const args = params.arguments === undefined ? {} : object(params.arguments);
    if (Object.keys(args).some(key => !Object.hasOwn(name.inputSchema.properties, key))) {
      throw new InputError('Неизвестный параметр инструмента');
    }
    if (options.salute && name.name.startsWith('salute_')) return callSaluteSmartHomeTool(name.name, args, options.salute);
    const id = args.id;
    if ((id !== undefined && !technicalId(id)) || (name.inputSchema.required.includes('id') && id === undefined)) {
      throw new InputError('Недопустимый идентификатор выключателя');
    }
    if (typeof id === 'string' && id.startsWith('managed-')) throw new InputError('Выключатель не найден');
    switch (name.name) {
      case 'create_pairing_code':
        return store.issuePairingCode();
      case 'list_switches':
        return { switches: store.list().filter(entry => !entry.id.startsWith('managed-')) };
      case 'get_switch': {
        const entry = store.get(id as string);
        if (!entry) throw new InputError('Выключатель не найден');
        return entry;
      }
      case 'create_switch': {
        const webhooks = parseWebhooks(args);
        if (!webhooks) throw new InputError('Укажите вебхук');
        return store.create({
          name: switchText(args.name, 'название'),
          room: args.room == null ? null : switchText(args.room, 'комнату'),
        }, webhooks);
      }
      case 'update_switch': {
        const entry = store.update(id as string, {
          name: args.name === undefined ? undefined : switchText(args.name, 'название'),
          room: args.room == null ? args.room : switchText(args.room, 'комнату'),
        }, parseWebhooks(args));
        if (!entry) throw new InputError('Выключатель не найден');
        return entry;
      }
      case 'delete_switch':
        return { deleted: store.delete(id as string) };
      case 'reset_state': {
        const entry = store.update(id as string, {}, undefined, true);
        if (!entry) throw new InputError('Выключатель не найден');
        return entry;
      }
      case 'set_state': {
        if (typeof args.on !== 'boolean') throw new InputError('Укажите on равным true или false');
        const key = args.request_id ?? randomUUID();
        if (!technicalId(key)) throw new InputError('Недопустимый request_id');
        return act(id as string, args.on, 'mcp', digest(`mcp:${key}`));
      }
      case 'history': {
        const limit = args.limit ?? 30;
        if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > 100) {
          throw new InputError('Лимит должен быть целым числом от 1 до 100');
        }
        return { operations: store.history(id as string | undefined, limit) };
      }
      default:
        throw new InputError('Неизвестный инструмент');
    }
  }

  function privateMcp(req: Request, res: Response, next: NextFunction) {
    const isOwner = req.method === 'POST' && hasOwnerMcpBearer(req, options.ownerMcpToken);
    if (!isOwner && !sameSecret(bearer(req), config.mcpToken)) {
      res.set('WWW-Authenticate', 'Bearer').sendStatus(401);
      return;
    }
    if (req.get('Origin')) {
      res.sendStatus(403);
      return;
    }
    res.set('Cache-Control', 'no-store');
    next();
  }

  router.get(mcpPath, privateMcp, (_req, res) => { res.set('Allow', 'POST').sendStatus(405); });
  router.post(mcpPath, privateMcp, json, async (req, res) => {
    const message = req.body;
    if (message?.jsonrpc !== '2.0' || typeof message.method !== 'string' ||
      (message.id != null && typeof message.id !== 'string' && typeof message.id !== 'number')) {
      res.status(400).json({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } });
      return;
    }
    const { method, id } = message;
    if (id === undefined || id === null) {
      res.sendStatus(202);
      return;
    }
    const reply = (result: object) => res.json({ jsonrpc: '2.0', id, result });
    if (method === 'initialize') {
      const supported = ['2024-11-05', '2025-03-26', '2025-06-18', '2025-11-25'];
      const requested = message.params?.protocolVersion;
      reply({
        protocolVersion: supported.includes(requested) ? requested : '2025-11-25',
        capabilities: { tools: {} },
        serverInfo: { name: 'human4ai-smart-home', version: '1.0.0' },
      });
    } else if (method === 'ping') reply({});
    else if (method === 'tools/list') reply({ tools: availableTools });
    else if (method === 'tools/call') {
      try {
        const data = await callTool(message);
        reply({ content: [{ type: 'text', text: JSON.stringify(data) }], structuredContent: data });
      } catch (error) {
        reply({
          isError: true,
          content: [{ type: 'text', text: error instanceof InputError ? error.message : 'Операция не выполнена' }],
        });
      }
    } else res.json({ jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found' } });
  });

  if (!clientId || !clientSecret) {
    router.use(handleError);
    return router;
  }

  router.use(`${base}/oauth`, (_req, res, next) => {
    res.set({
      'Cache-Control': 'no-store',
      'Content-Security-Policy': "default-src 'none'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
      'Referrer-Policy': 'no-referrer',
      'X-Content-Type-Options': 'nosniff',
    });
    next();
  });

  router.get(authorizePath, (req, res) => {
    const { client_id: requestedClient, redirect_uri: redirect, state, scope = '', response_type: responseType } = req.query;
    if (requestedClient !== clientId || redirect !== config.redirectUri || responseType !== 'code' ||
      !scalar(state, 512) || (scope !== '' && !scalar(scope, 256))) {
      oauthError(res, 'invalid_request');
      return;
    }
    const flow = store.beginLink(state, scope);
    res.cookie(flowCookie, flow, { secure: true, httpOnly: true, sameSite: 'strict', maxAge: 600_000, path: '/' });
    res.type('html').send(linkPage(flow));
  });

  router.post(authorizePath, form, (req, res) => {
    const flow = req.body?.flow;
    const pairingCode = req.body?.pairing_code;
    const cookie = req.get('Cookie')?.split(';').map(value => value.trim()).find(value => value.startsWith(`${flowCookie}=`))?.slice(flowCookie.length + 1);
    if (typeof flow !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(flow) || !sameSecret(cookie, flow)) {
      res.status(400).type('html').send(`<!doctype html><html lang="ru"><meta charset="utf-8">
<title>Привязка Human4AI</title><h1>Форма привязки устарела</h1>
<p>Вернитесь в «Дом с Алисой» и снова нажмите «Привязать к Яндексу».</p></html>`);
      return;
    }
    const authorized = typeof pairingCode === 'string' && /^[A-Za-z0-9_-]{16}$/.test(pairingCode.trim())
      ? store.authorize(flow, pairingCode.trim())
      : undefined;
    if (!authorized) {
      res.status(400).type('html').send(linkPage(flow, true));
      return;
    }
    const redirect = new URL(config.redirectUri);
    redirect.searchParams.set('code', authorized.code);
    redirect.searchParams.set('state', authorized.state);
    redirect.searchParams.set('client_id', clientId);
    if (authorized.scope) redirect.searchParams.set('scope', authorized.scope);
    res.clearCookie(flowCookie, { secure: true, httpOnly: true, sameSite: 'strict', path: '/' });
    res.type('html').send(continueLinkPage(redirect));
  });

  router.post(`${base}/oauth/token`, form, (req, res) => {
    const offered = clientCredentials(req);
    if (offered.clientId !== clientId || !sameSecret(offered.clientSecret, clientSecret)) {
      res.set('WWW-Authenticate', 'Basic realm="human4ai-smart-home"');
      oauthError(res, 'invalid_client', 401);
      return;
    }
    const grant = req.body?.grant_type;
    if (grant !== 'authorization_code' && grant !== 'refresh_token') {
      oauthError(res, 'unsupported_grant_type');
      return;
    }
    const credential = grant === 'authorization_code' ? req.body.code : req.body.refresh_token;
    if (typeof credential !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(credential) ||
      (req.body?.redirect_uri !== undefined && req.body.redirect_uri !== config.redirectUri)) {
      oauthError(res, 'invalid_grant');
      return;
    }
    const issued = store.issueTokens(grant, credential);
    if (issued) res.json(issued);
    else oauthError(res, 'invalid_grant');
  });

  router.head(`${base}/v1.0`, (_req, res) => { res.sendStatus(200); });
  const yandex = express.Router();
  router.use(`${base}/v1.0/user`, yandex);
  function authorizeProvider(req: Request, res: Response, next: NextFunction) {
    const access = bearer(req);
    const family = access && store.accessFamily(access);
    if (!family) {
      res.set('WWW-Authenticate', 'Bearer').sendStatus(401);
      return;
    }
    const id = requestId(req);
    if (!id) {
      res.sendStatus(400);
      return;
    }
    res.locals.family = family;
    res.locals.requestId = id;
    res.set('Cache-Control', 'no-store');
    next();
  }

  yandex.post('/unlink', authorizeProvider, (_req, res) => {
    store.unlink(res.locals.family);
    res.json({ request_id: res.locals.requestId });
  });

  yandex.get('/devices', authorizeProvider, (_req, res) => {
    const devices = store.list().filter(entry => alice || !isAliceControl(entry.id)).map(entry => ({
      id: entry.id, name: entry.name, ...(entry.room ? { room: entry.room } : {}),
      type: 'devices.types.switch',
      status_info: { reportable: false },
      capabilities: [{ type: capabilityType, retrievable: true, reportable: !isAliceControl(entry.id) && Boolean(config.callback) }],
    }));
    store.discovered(res.locals.family);
    res.json({ request_id: res.locals.requestId, payload: { user_id: ownerId, devices } });
  });

  yandex.post('/devices/query', json, authorizeProvider, (req, res) => {
    const devices = yandexDeviceList(req.body?.devices).map(({ id }) => {
      const entry = alice || !isAliceControl(id as string) ? store.get(id as string) : undefined;
      return entry ? { id, capabilities: [onOff(entry.on)] } : { id, error_code: 'DEVICE_NOT_FOUND' };
    });
    res.json({ request_id: res.locals.requestId, payload: { devices } });
  });

  yandex.post('/devices/action', json, authorizeProvider, async (req, res) => {
    const requested = yandexDeviceList(req.body?.payload?.devices).map(({ id, capabilities }) => {
      const cap = Array.isArray(capabilities) && capabilities.length === 1 ? capabilities[0] : undefined;
      const on = cap?.type === capabilityType && cap?.state?.instance === 'on' && typeof cap.state.value === 'boolean'
        ? cap.state.value as boolean : undefined;
      return { id, on, closes: on !== undefined && Boolean(alice?.isCloseControl(id as string)) };
    });
    const hasConflict = requested.filter(device => device.closes).length > 1;
    const devices = await Promise.all(requested.map(async ({ id, on, closes }) => {
      if (on === undefined) {
        return { id, action_result: { status: 'ERROR', error_code: 'INVALID_ACTION' } };
      }
      const key = digest(JSON.stringify(['yandex', res.locals.family, res.locals.requestId, id]));
      const hasAccess = () => store.accessFamily(bearer(req)!) === res.locals.family;
      const { status, error_code } = hasConflict && closes ? store.rejectPulse(id as string, on, key)
        : await act(id as string, on, 'yandex', key, hasAccess);
      return {
        id,
        capabilities: [{
          type: capabilityType,
          state: { instance: 'on', action_result: { status, ...(error_code ? { error_code } : {}) } },
        }],
      };
    }));
    res.json({ request_id: res.locals.requestId, payload: { devices } });
  });

  router.use(handleError);
  return router;
}

function handleError(error: unknown, _req: Request, res: Response, next: NextFunction) {
  if (res.headersSent) return next(error);
  const status = error instanceof InputError ? 400 : (error as { status?: number } | null)?.status;
  res.sendStatus(status === 413 || status === 400 || status === 415 ? status : 500);
}
