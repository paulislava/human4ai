import Database from 'better-sqlite3';
import axios from 'axios';
import { once } from 'node:events';
import fs from 'node:fs';
import { AskService, AskStore } from './asks';
import { config } from './config';
import { createServer } from './server';
import { TelegramClient } from './telegram';
import { VoiceService } from './voice/voice.service';

describe('доставка уведомлений на колонку и в Telegram', () => {
  const session = { thread_id: 'test:conversation', client: 'test-client' };
  const restToken = 'test-notice-rest';
  const oldMcpToken = config.mcp.token;
  const oldAlsoTelegram = config.voice.alsoTelegram;
  const oldStation = config.voice.station;
  const oldEnabled = process.env.VOICE_PROGRESS_ENABLED;
  let db: Database.Database;
  let server: ReturnType<ReturnType<typeof createServer>['listen']>;
  let voice: VoiceService;
  let topic: jest.SpyInstance;
  let send: jest.SpyInstance;
  let question: jest.SpyInstance;
  let service: AskService;
  let askId: string | undefined;

  async function start() {
    const store = new AskStore(db);
    service = new AskService(store, new TelegramClient(), 1_000, voice);
    const app = createServer({ db } as Parameters<typeof createServer>[0], {} as Parameters<typeof createServer>[1], { store, service }, voice);
    server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
  }

  beforeEach(async () => {
    config.mcp.token = 'test-notice';
    config.clientTokens.set(restToken, session.client);
    config.voice.alsoTelegram = true;
    config.voice.station = 'main';
    process.env.VOICE_PROGRESS_ENABLED = '1';
    const existsSync = fs.existsSync;
    jest.spyOn(fs, 'existsSync').mockImplementation((path) =>
      String(path).endsWith('/agent-notifications/muted') ? false : existsSync(path));
    jest.spyOn(TelegramClient.prototype, 'isConfigured').mockReturnValue(true);
    let nextTopic = 100;
    let nextMessage = 200;
    topic = jest.spyOn(TelegramClient.prototype, 'createTopic').mockImplementation(async () => ++nextTopic);
    send = jest.spyOn(TelegramClient.prototype, 'sendMessage').mockResolvedValue();
    question = jest.spyOn(TelegramClient.prototype, 'sendQuestion').mockImplementation(async () => ++nextMessage);
    db = new Database(':memory:');
    askId = undefined;
    voice = new VoiceService();
    jest.spyOn(voice, 'stations').mockResolvedValue([
      { deviceId: 'main', label: 'Миди', host: 'station', port: 1961, platform: 'speaker' },
    ]);
    jest.spyOn(voice, 'speak').mockResolvedValue({ ok: true, detail: 'Миди' });
    await start();
  });

  afterEach(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    if (askId) {
      service.cancel(askId);
      await service.run(askId);
    }
    db.close();
    config.mcp.token = oldMcpToken;
    config.clientTokens.delete(restToken);
    config.voice.alsoTelegram = oldAlsoTelegram;
    config.voice.station = oldStation;
    if (oldEnabled === undefined) delete process.env.VOICE_PROGRESS_ENABLED;
    else process.env.VOICE_PROGRESS_ENABLED = oldEnabled;
    jest.restoreAllMocks();
  });

  async function call(path: string, body: unknown, sessionId?: string) {
    return fetch(`http://127.0.0.1:${(server.address() as { port: number }).port}${path}`, {
      method: 'POST',
      headers: {
        authorization: 'Bearer test-notice',
        'x-token': restToken,
        'content-type': 'application/json',
        ...(sessionId ? { 'Mcp-Session-Id': sessionId } : {}),
      },
      body: JSON.stringify(body),
    });
  }

  async function mcp(name: string, args: Record<string, unknown>, sessionId?: string) {
    const response = await call('/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }, sessionId);
    expect(response.status).toBe(200);
    return (await response.json()).result;
  }

  it('отправляет в общий чат и заданную тему через REST и MCP', async () => {
    const a = await call('/api/telegram/send', { text: 'Тема', destination: 'topic', thread_id: 'rest-topic' });
    expect(a.status).toBe(200);
    expect(send).toHaveBeenCalledWith('Тема', 101);
    const b = await call('/api/telegram/send', { text: 'Общий', destination: 'chat' });
    expect(b.status).toBe(200);
    expect(send).toHaveBeenCalledWith('Общий', undefined);
    const m = await mcp('telegram_send', { ...session, destination: 'chat', text: 'MCP общий' }, '12345678-1234-1234-1234-123456789012');
    expect(m.isError).toBeUndefined();
    expect(send).toHaveBeenCalledWith('MCP общий', undefined);
    expect((await call('/api/telegram/send', { text: 'x', destination: 'topic' })).status).toBe(400);
  });

  it('явная тема не переходит в общий чат при отказе создания темы', async () => {
    topic.mockResolvedValue(null);
    const response = await call('/api/telegram/send', { text: 'Секретный контекст', destination: 'topic', thread_id: 'missing' });
    expect(response.status).toBe(502);
    expect(send).not.toHaveBeenCalled();
    const result = await mcp('telegram_send', { text: 'В теме', destination: 'topic', thread_id: 'other' });
    expect(result.isError).toBe(true);
    expect(send).not.toHaveBeenCalled();
  });

  it.each([
    ['ask_user', { question: 'Продолжить?', channel: 'telegram', wait: 0 }],
    ['notify_progress', { event_id: 'start', kind: 'stage', text: 'Начинаю работу' }],
    ['voice_say', { text: 'Голосовое сообщение' }],
    ['telegram_send', { text: 'Текстовое сообщение' }],
  ])('использует заголовок разговора при первом вызове %s', async (name, args) => {
    const first = await mcp(name, { ...session, ...args, thread_title: 'Настройка Telegram в Human4AI' });
    expect(first.isError).toBeUndefined();
    if (name === 'ask_user') askId = first.structuredContent.id;
    await mcp('telegram_send', { ...session, text: 'Готово', thread_title: 'Другое название' });
    expect(topic.mock.calls).toEqual([['Настройка Telegram в Human4AI']]);
    expect(send).toHaveBeenCalledWith('Готово', 101);
  });

  it.each(['\n', '\r\n', '\r'])('берёт первую строку запроса при отсутствии заголовка разговора (%j)', async (lineBreak) => {
    const first = await mcp('ask_user', {
      ...session, question: `Проверить доставку в Telegram?${lineBreak}Подробности о проверке.`, channel: 'telegram', wait: 0,
    });
    askId = first.structuredContent.id;
    await mcp('telegram_send', { ...session, text: 'Готово' });
    expect(topic.mock.calls).toEqual([['Проверить доставку в Telegram?']]);
    expect(send).toHaveBeenCalledWith('Готово', 101);
  });

  it('передаёт Telegram 128 символов заголовка, включая эмодзи', async () => {
    topic.mockRestore();
    const api = jest.spyOn(axios, 'post').mockResolvedValue({ data: { result: { message_thread_id: 101 } } });
    const fullTitle = '🛠'.repeat(128);

    const result = await mcp('telegram_send', { ...session, text: 'Готово', thread_title: fullTitle });
    expect(result.structuredContent).toMatchObject({ telegram: 'sent' });
    expect(api).toHaveBeenCalledWith(expect.stringMatching(/\/createForumTopic$/), expect.objectContaining({ name: fullTitle }), expect.any(Object));

    const tooLong = await mcp('telegram_send', { ...session, text: 'Готово', thread_title: fullTitle + '!' });
    expect(tooLong.isError).toBe(true);
    expect(api).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['/api/ask', { question: 'Продолжить?', channel: 'telegram' }],
    ['/api/voice/say', { text: 'Проверка' }],
  ])('принимает заголовок разговора в %s', async (path, args) => {
    const response = await call(path, { ...session, ...args, thread_title: 'Настройка интеграции' });
    expect(response.ok).toBe(true);
    if (path === '/api/ask') askId = (await response.json()).id;
    expect(topic.mock.calls).toEqual([['Настройка интеграции']]);
  });

  it('разделяет одну тему между первым параллельным вопросом, прогрессом, озвучкой и сообщением', async () => {
    let release!: (id: number) => void;
    const creation = new Promise<number>((resolve) => { release = resolve; });
    let started!: () => void;
    const creating = new Promise<void>((resolve) => { started = resolve; });
    topic.mockImplementation(() => { started(); return creation; });
    const ask = await mcp('ask_user', { ...session, question: 'Продолжить?', channel: 'telegram', wait: 0 });
    askId = ask.structuredContent.id;
    const progress = { ...session, event_id: 'build', kind: 'stage', text: 'Сборка готова' };
    const notifications = Promise.all([mcp('notify_progress', progress), mcp('notify_progress', progress)]);
    const message = mcp('telegram_send', { ...session, text: 'Итог тестов' });
    await creating;
    release(101);
    expect((await notifications).map(({ structuredContent }) => structuredContent)).toEqual(expect.arrayContaining([
      expect.objectContaining({ status: 'spoken', telegram: 'sent' }), { status: 'duplicate' },
    ]));
    expect((await message).structuredContent).toMatchObject({ telegram: 'sent' });
    for (const tool of ['alice_say', 'salute_say', 'voice_say']) {
      expect((await mcp(tool, { ...session, text: tool })).structuredContent).toMatchObject({ ok: true, telegram: 'sent' });
    }
    const rest = await call('/api/voice/say', { ...session, text: 'REST' });
    expect(await rest.json()).toMatchObject({ ok: true, telegram: 'sent' });
    expect((await mcp('notify_progress', progress)).structuredContent).toEqual({ status: 'duplicate' });
    expect(topic).toHaveBeenCalledTimes(1);
    expect(send.mock.calls).toEqual(expect.arrayContaining([
      ['Сборка готова', 101], ['Итог тестов', 101], ['alice_say', 101],
      ['salute_say', 101], ['voice_say', 101], ['REST', 101],
    ]));
    expect(send).toHaveBeenCalledTimes(6);
    expect(question.mock.calls.map(([args]) => args.threadId)).toEqual([101, 101]);
    expect(voice.speak).toHaveBeenCalledTimes(5);
  });

  it('не отправляет новый дубль при отказе колонки вне АФК и соблюдает явный запрет', async () => {
    jest.mocked(voice.speak).mockResolvedValueOnce({ ok: false, detail: 'колонка офлайн' });
    expect((await mcp('notify_progress', { ...session, event_id: 'failed', kind: 'result', text: 'Итог' })).structuredContent)
      .toMatchObject({ status: 'unavailable', telegram: 'disabled' });
    expect((await mcp('voice_say', { ...session, text: 'Только голос', also_telegram: false })).structuredContent)
      .toMatchObject({ ok: true, telegram: 'disabled' });
    expect((await mcp('notify_progress', { ...session, event_id: 'not-telegram', kind: 'result', text: 'Итог', also_telegram: false })).structuredContent)
      .toMatchObject({ status: 'spoken', telegram: 'disabled' });
    expect(send).not.toHaveBeenCalled();
    expect(topic).not.toHaveBeenCalled();
  });

  it('сохраняет доставку в Telegram при отказе колонки для прямой озвучки и прогресса в АФК', async () => {
    jest.mocked(voice.speak).mockResolvedValue({ ok: false, detail: 'колонка офлайн' });
    expect((await mcp('alice_say', { text: 'Проверка' })).structuredContent)
      .toMatchObject({ ok: false, telegram: 'sent' });
    const rest = await call('/api/voice/say', { text: 'Проверка REST' });
    expect(await rest.json()).toMatchObject({ ok: false, telegram: 'sent' });
    expect((await mcp('notify_progress', { ...session, event_id: 'afk-failure', afk: true, kind: 'result', text: 'АФК' })).structuredContent)
      .toMatchObject({ status: 'unavailable', telegram: 'sent' });
    expect((await mcp('notify_progress', { ...session, event_id: 'afk-disabled', afk: true, kind: 'result', text: 'Без копии', also_telegram: false })).structuredContent)
      .toMatchObject({ status: 'unavailable', telegram: 'disabled' });
    expect(send.mock.calls.map(([text]) => text)).toEqual(['Проверка', 'Проверка REST', 'АФК']);
  });

  it('проверяет заголовок при отключённом прогрессе и сохраняет активную тему сессии', async () => {
    const initialize = await call('/mcp', { jsonrpc: '2.0', id: 1, method: 'initialize' });
    const transportId = initialize.headers.get('Mcp-Session-Id')!;
    await mcp('telegram_send', { ...session, text: 'Начали' }, transportId);
    process.env.VOICE_PROGRESS_ENABLED = '0';

    const progress = { ...session, thread_id: 'separate-task', event_id: 'disabled', kind: 'result', text: 'Готово' };
    const invalid = await mcp('notify_progress', { ...progress, thread_title: {} }, transportId);
    expect(invalid).toMatchObject({ isError: true, content: [{ text: expect.stringContaining('thread_title') }] });
    const valid = await mcp('notify_progress', { ...progress, thread_title: 'Другая задача' }, transportId);
    expect(valid.structuredContent).toEqual({ status: 'disabled' });
    await mcp('telegram_send', { text: 'В активной теме' }, transportId);
    expect(send.mock.calls).toEqual([['Начали', 101], ['В активной теме', 101]]);
  });

  it('изолирует разные MCP-сессии без явно переданного thread_id', async () => {
    const initialize = () => call('/mcp', { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } });
    const first = (await initialize()).headers.get('Mcp-Session-Id');
    const second = (await initialize()).headers.get('Mcp-Session-Id');
    expect(first).toBeTruthy();
    expect(second).toBeTruthy();
    expect(first).not.toBe(second);
    await mcp('telegram_send', { text: 'Первый', client: 'Codex' }, first!);
    await mcp('voice_say', { text: 'Ещё из первого' }, first!);
    await mcp('telegram_send', { text: 'Второй' }, second!);
    expect(send.mock.calls).toEqual([['Первый', 101], ['Ещё из первого', 101], ['Второй', 102]]);
    expect(topic).toHaveBeenCalledTimes(2);
  });

  it('переиспользует явную тему для неявных вызовов той же MCP-сессии, пока тема однозначна', async () => {
    const initialize = await call('/mcp', { jsonrpc: '2.0', id: 1, method: 'initialize' });
    const transportId = initialize.headers.get('Mcp-Session-Id')!;
    await mcp('notify_progress', { ...session, event_id: 'started', kind: 'result', text: 'Начали' }, transportId);
    expect((await mcp('notify_progress', {
      ...session, thread_id: 'invalid-conversation', kind: 'invalid', text: 'Ошибочное событие',
    }, transportId)).isError).toBe(true);
    await mcp('voice_say', { text: 'Голос' }, transportId);
    await mcp('telegram_send', { text: 'Сообщение' }, transportId);
    const ask = await mcp('ask_user', { question: 'Продолжить?', channel: 'telegram', wait: 0 }, transportId);
    askId = ask.structuredContent.id;
    await mcp('telegram_send', { ...session, thread_id: 'another-conversation', text: 'Другая тема' }, transportId);
    await mcp('telegram_send', { text: 'Тема транспорта' }, transportId);
    expect(question.mock.calls.map(([args]) => args.threadId)).toEqual([101, 101]);
    expect(send.mock.calls).toEqual([
      ['Начали', 101], ['Голос', 101], ['Сообщение', 101], ['Другая тема', 102], ['Тема транспорта', 103],
    ]);
  });

  it('привязывает первый явный ID к уже созданной теме транспорта и сохраняет привязку после перезапуска', async () => {
    const initialize = await call('/mcp', { jsonrpc: '2.0', id: 1, method: 'initialize' });
    const transportId = initialize.headers.get('Mcp-Session-Id')!;
    await mcp('telegram_send', { text: 'Без ID' }, transportId);
    await mcp('notify_progress', { ...session, event_id: 'explicit', kind: 'result', text: 'С явным ID' }, transportId);

    await new Promise<void>((resolve) => server.close(() => resolve()));
    await start();

    await mcp('telegram_send', { text: 'После перезапуска' }, transportId);
    await mcp('telegram_send', { ...session, text: 'С явным ID без сессии' });
    expect(topic).toHaveBeenCalledTimes(1);
    expect(send.mock.calls).toEqual([
      ['Без ID', 101], ['С явным ID', 101], ['После перезапуска', 101], ['С явным ID без сессии', 101],
    ]);
  });

  it('сохраняет идемпотентность прогресса при привязке явного ID к сессии', async () => {
    const initialize = await call('/mcp', { jsonrpc: '2.0', id: 1, method: 'initialize' });
    const transportId = initialize.headers.get('Mcp-Session-Id')!;
    const progress = { event_id: 'original', kind: 'result', text: 'Готово' };
    expect((await mcp('notify_progress', progress, transportId)).structuredContent)
      .toMatchObject({ status: 'spoken', telegram: 'sent' });
    await mcp('telegram_send', { ...session, text: 'Привязка' }, transportId);
    expect((await mcp('notify_progress', progress, transportId)).structuredContent).toEqual({ status: 'duplicate' });
    await mcp('telegram_send', { ...session, thread_id: 'second', text: 'Другой разговор' }, transportId);
    expect((await mcp('notify_progress', progress, transportId)).structuredContent).toEqual({ status: 'duplicate' });
    expect(send.mock.calls).toEqual([['Готово', 101], ['Привязка', 101], ['Другой разговор', 102]]);
    expect(voice.speak).toHaveBeenCalledTimes(1);
  });

  it('переиспользует ещё создающуюся тему транспорта при первом явном thread_id', async () => {
    const initialize = await call('/mcp', { jsonrpc: '2.0', id: 1, method: 'initialize' });
    const transportId = initialize.headers.get('Mcp-Session-Id')!;
    let creating!: () => void;
    const started = new Promise<void>((resolve) => { creating = resolve; });
    let release!: (id: number) => void;
    const creation = new Promise<number>((resolve) => { release = resolve; });
    topic.mockImplementation(() => { creating(); return creation; });
    const first = mcp('telegram_send', { text: 'Начали' }, transportId);
    await started;
    let speaking!: () => void;
    const spoken = new Promise<void>((resolve) => { speaking = resolve; });
    jest.mocked(voice.speak).mockImplementationOnce(async () => {
      speaking();
      return { ok: true, detail: 'Миди' };
    });
    const second = mcp('notify_progress', { ...session, event_id: 'AFK', kind: 'result', text: 'Привязка' }, transportId);
    await spoken;
    release(101);
    await Promise.all([first, second]);
    await mcp('telegram_send', { ...session, text: 'В той же теме' });
    expect(topic).toHaveBeenCalledTimes(1);
    expect(send.mock.calls).toEqual(expect.arrayContaining([
      ['Начали', 101], ['Привязка', 101], ['В той же теме', 101],
    ]));
  });

  it('пересоздаёт удалённую тему и не повторяет сообщение после потери ответа', async () => {
    expect((await mcp('telegram_send', { ...session, text: 'Первое' })).structuredContent)
      .toMatchObject({ telegram: 'sent' });
    send.mockRejectedValueOnce(Object.assign(new Error('Bad request'), {
      isAxiosError: true,
      response: { status: 400, data: { description: 'Bad Request: message thread not found' } },
    }));
    expect((await mcp('telegram_send', { ...session, text: 'В новое место' })).structuredContent)
      .toMatchObject({ telegram: 'sent' });
    send.mockRejectedValueOnce(new Error('Socket closed'));
    const log = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    expect((await mcp('telegram_send', { ...session, text: 'Результат неизвестен' })).isError).toBe(true);
    expect(log).toHaveBeenCalledTimes(1);
    expect(topic).toHaveBeenCalledTimes(2);
    expect(send.mock.calls).toEqual([
      ['Первое', 101], ['В новое место', 101], ['В новое место', 102], ['Результат неизвестен', 102],
    ]);
  });

  it('сохраняет адрес назначения при таймауте создания темы', async () => {
    topic.mockRestore();
    const api = jest.spyOn(axios, 'post').mockRejectedValue(new Error('Socket timed out'));
    const log = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    expect((await mcp('telegram_send', { ...session, text: 'Только в тему' })).isError).toBe(true);
    expect(api).toHaveBeenCalledTimes(1);
    expect(api.mock.calls[0][0]).toMatch(/\/createForumTopic$/);
    expect(send).not.toHaveBeenCalled();
    expect(log).toHaveBeenCalled();
  });

  it('не переносит вопрос с указанной темой в общий чат при таймауте создания темы', async () => {
    topic.mockRestore();
    const api = jest.spyOn(axios, 'post').mockRejectedValue(new Error('Socket timed out'));
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const ask = await mcp('ask_user', { ...session, channel: 'telegram', question: 'Только в тему?', wait: 0.15 });
    askId = ask.structuredContent.id;
    expect(ask.structuredContent).toMatchObject({ status: 'failed' });
    expect(api).toHaveBeenCalledTimes(1);
    expect(question).not.toHaveBeenCalled();
  });
});
