import Database from 'better-sqlite3';
import express from 'express';
import { AskService, AskStore } from './asks';
import { TelegramClient } from './telegram';
import { queuePage } from './voice/dialogue';
import { SPEECH_TEXT_LIMIT, VoiceService } from './voice/voice.service';
import { createAliceRouter } from './alice';
import * as progressModule from './voice/progress';
import { ProgressNotifications } from './voice/progress';
import { createMcpRouter } from './mcp';
import { config } from './config';
import { GitLabWaiter } from './gitlab';

/** Колонки в тестах нет: запоминаем, что «прозвучало». */
function fakeVoice() {
  const said: string[] = [];
  const voice = {
    isAvailable: () => true,
    stations: async () => [],
    phrase: (input: { question: string }) => `вопрос: ${input.question}`,
    speak: async (text: string) => {
      said.push(text);
      return { ok: true, detail: 'тест' };
    },
  } as unknown as VoiceService;

  return { voice, said };
}

function fakeTelegram() {
  const sent: string[] = [];
  const reactions: number[] = [];
  const deleted: number[] = [];
  const edited: Array<{ messageId: number; text: string }> = [];
  let nextMessageId = 100;

  const telegram = {
    isConfigured: () => true,
    createTopic: async () => null,
    closeTopic: async () => undefined,
    sendQuestion: async ({ text }: { text: string }) => {
      sent.push(text);
      return (nextMessageId += 1);
    },
    sendMessage: async (text: string) => { sent.push(text); },
    sendPoll: async () => ({ messageId: (nextMessageId += 1), pollId: `poll-${nextMessageId}` }),
    setReaction: async (messageId: number) => {
      reactions.push(messageId);
    },
    deleteMessage: async (messageId: number) => {
      deleted.push(messageId);
    },
    editMessageText: async (messageId: number, text: string) => {
      edited.push({ messageId, text });
    },
  } as unknown as TelegramClient;

  return { telegram, sent, reactions, deleted, edited };
}

function makeSetup(timeoutMs = 5_000) {
  const store = new AskStore(new Database(':memory:'));
  const { voice, said } = fakeVoice();
  const { telegram, sent, reactions, deleted, edited } = fakeTelegram();
  const service = new AskService(store, telegram, timeoutMs, voice);
  return { store, service, voice, said, sent, reactions, deleted, edited, asks: { store, service } };
}

/** Мини-сервер только с голосовыми роутерами — без капчи и её зависимостей. */
function makeApp(setup: ReturnType<typeof makeSetup>, gitlab?: GitLabWaiter, progress?: ProgressNotifications) {
  const app = express();
  app.use(express.json());
  app.use(createAliceRouter(setup.asks));
  app.use(createMcpRouter(setup.asks, setup.voice, gitlab, undefined, undefined, progress));
  return app;
}

/** Простой вызов роутера без сети: express как функция (req/res-заглушки). */
async function callJson(
  app: express.Express,
  method: 'GET' | 'POST',
  url: string,
  body?: unknown,
  headers: Record<string, string> = {},
): Promise<{ status: number; body: any }> {
  const http = await import('node:http');
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const port = (server.address() as { port: number }).port;

  try {
    const response = await fetch(`http://127.0.0.1:${port}${url}`, {
      method,
      headers: { 'content-type': 'application/json', ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await response.text();
    return { status: response.status, body: text ? JSON.parse(text) : null };
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

const SECRET = 'test-secret';
const MCP_TOKEN = 'test-mcp-token';

beforeEach(() => {
  config.voice.aliceSecret = SECRET;
  config.voice.allowedUsers = [];
  config.mcp.token = MCP_TOKEN;
  config.mcp.maxWaitMs = 2_000;
});

function utterance(text: string, extra: Record<string, unknown> = {}) {
  return {
    request: { command: text },
    session: { session_id: 's1', user: { user_id: 'u1' }, application: { application_id: 'a1' }, ...extra },
  };
}

describe('голосовой канал', () => {
  it('обращается к получателю перед вопросом', () => {
    const phrase = new VoiceService().phrase({ question: 'Продолжать?' });

    expect(phrase).toBe('Павел, Продолжать?');
  });

  it('озвучивает только новейший вопрос очереди', async () => {
    const setup = makeSetup();
    const second = setup.service.create({ client: 'beta', channel: 'voice', question: 'второй?' });
    const first = setup.service.create({ client: 'alpha', channel: 'voice', question: 'первый?' });

    void setup.service.run(first.id);
    void setup.service.run(second.id);
    await new Promise((resolve) => setTimeout(resolve, 30));

    expect(setup.said).toEqual(['вопрос: первый?']);
    expect(setup.store.voiceHead()!.id).toBe(first.id);
  });

  it('ответ голосом уходит новейшему вопросу, затем оставшемуся', async () => {
    const setup = makeSetup();
    const second = setup.service.create({ client: 'beta', channel: 'voice', question: 'второй?' });
    const first = setup.service.create({ client: 'alpha', channel: 'voice', question: 'первый?' });

    const running = Promise.all([setup.service.run(first.id), setup.service.run(second.id)]);
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(setup.service.answerVoiceHead('ответ первому')?.id).toBe(first.id);
    expect(setup.service.answerVoiceHead('ответ до озвучки')).toBeNull();
    setup.service.speakHead();
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(setup.service.answerVoiceHead('ответ второму')?.id).toBe(second.id);

    const [a, b] = await running;
    expect([a.status, a.answer]).toEqual(['answered', 'ответ первому']);
    expect([b.status, b.answer]).toEqual(['answered', 'ответ второму']);
  });

  it('телеграмные вопросы в голосовую очередь не попадают', async () => {
    const setup = makeSetup();
    setup.service.create({ client: 'alpha', question: 'в телеграм' });
    expect(setup.store.voicePending()).toHaveLength(0);
  });

  it('пропуск снимает вопрос и отдаёт клиенту skipped', async () => {
    const setup = makeSetup();
    const ask = setup.service.create({ client: 'alpha', channel: 'voice', question: 'пропустить?' });
    const running = setup.service.run(ask.id);
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(setup.service.skipVoiceHead()!.id).toBe(ask.id);
    expect((await running).status).toBe('skipped');
  });

  it('истёкшие вопросы не держат очередь', () => {
    const setup = makeSetup();
    // Срок задаём явно: голосовой вопрос по умолчанию живёт сутки, а не
    // defaultTimeoutMs — он ждёт, пока Павел подойдёт к колонке.
    setup.service.create({
      client: 'alpha',
      channel: 'voice',
      question: 'устарел?',
      timeoutMs: -1,
    });
    expect(setup.store.voiceHead()).toBeNull();
  });

  it('дублирует вопрос в Telegram и закрывается тем, кто ответил первым', async () => {
    const setup = makeSetup();
    const ask = setup.service.create({ client: 'alpha', channel: 'voice', question: 'мержить?' });
    const running = setup.service.run(ask.id);
    await new Promise((resolve) => setTimeout(resolve, 20));

    // Ушло и на колонку, и в Telegram — без инструкций по запуску навыка.
    expect(setup.said).toEqual(['вопрос: мержить?']);
    expect(setup.sent[0]).not.toContain('Алиса');
    expect(setup.sent[0]).not.toContain('ответить голосом');
    const messageId = setup.store.get(ask.id)!.telegramMessageId!;

    // Ответ реплаем в Telegram закрывает вопрос и убирает его из очереди.
    expect(setup.service.handleReply(messageId, 'да, мержь', 900)).toBe(true);
    expect((await running).answer).toBe('да, мержь');
    expect(setup.store.voiceHead()).toBeNull();
  });

  it.each(['reply', 'poll'])('после ответа в Telegram (%s) озвучивает следующий АФК-вопрос', (mode) => {
    const setup = makeSetup();
    const next = setup.service.create({ client: 'next', channel: 'voice', question: 'Следующий?' });
    const first = setup.service.create({ client: 'first', channel: 'voice', question: 'Первый?', options: ['Да', 'Нет'] });
    setup.store.update(first.id, { telegramMessageId: 100, telegramPollId: 'first-poll' });
    setup.service.speakHead();
    expect(setup.said).toEqual(['вопрос: Первый?']);
    const answer = mode === 'poll'
      ? () => setup.service.handlePollAnswer('first-poll', [0])
      : () => setup.service.handleReply(100, 'Да');
    expect(answer()).toBe(true);
    expect(answer()).toBe(true);
    expect(setup.store.voiceHead()?.id).toBe(next.id);
    expect(setup.said).toEqual(['вопрос: Первый?', 'вопрос: Следующий?']);
  });

  it('второй ответ на уже закрытый вопрос игнорируется', async () => {
    const setup = makeSetup();
    const ask = setup.service.create({ client: 'alpha', channel: 'voice', question: 'мержить?' });
    const running = setup.service.run(ask.id);
    await new Promise((resolve) => setTimeout(resolve, 20));

    // Быстрее оказался голос — реплай в Telegram приходит уже на закрытый вопрос.
    setup.service.answerVoiceHead('ответ голосом');
    const messageId = setup.store.get(ask.id)!.telegramMessageId!;
    expect(setup.service.handleReply(messageId, 'ответ реплаем', 901)).toBe(true);

    expect((await running).answer).toBe('ответ голосом');
  });

  it('ответ голосом помечает дубль в Telegram', async () => {
    const setup = makeSetup();
    const ask = setup.service.create({ client: 'alpha', channel: 'voice', question: 'мержить?' });
    void setup.service.run(ask.id);
    await new Promise((resolve) => setTimeout(resolve, 20));

    const messageId = setup.store.get(ask.id)!.telegramMessageId!;
    setup.service.answerVoiceHead('да');
    expect(setup.reactions).toContain(messageId);
  });

  it('по умолчанию голосовой вопрос живёт сутки', () => {
    const setup = makeSetup(60_000);
    const ask = setup.service.create({ client: 'alpha', channel: 'voice', question: 'долгий?' });
    expect(ask.expiresAt - ask.createdAt).toBe(24 * 60 * 60 * 1000);
  });
});

describe('вебхук навыка Алисы', () => {
  it('не подсказывает фразу активации, когда очередь пуста', async () => {
    const res = await callJson(
      makeApp(makeSetup()),
      'POST',
      `/alice/${SECRET}`,
      utterance('', { new: true }),
    );

    expect(res.body.response.text).not.toMatch(/ответь коду|запусти навык/i);
  });

  it('без секрета отдаёт 403', async () => {
    const app = makeApp(makeSetup());
    const res = await callJson(app, 'POST', '/alice/wrong', utterance('да'));
    expect(res.status).toBe(403);
  });

  it('срезает обёртку «ответь коду» и передаёт ответ первому', async () => {
    const setup = makeSetup();
    const app = makeApp(setup);
    const second = setup.service.create({ client: 'assistant', channel: 'voice', question: 'деплоить?' });
    const first = setup.service.create({ client: 'NoSmoke', channel: 'voice', question: 'мержить?' });
    void setup.service.run(first.id);
    void setup.service.run(second.id);
    await new Promise((resolve) => setTimeout(resolve, 20));

    const res = await callJson(app, 'POST', `/alice/${SECRET}`, utterance('алиса ответь коду да, мержь'));
    expect(res.body.response.text).toContain('Ответ принят.');
    expect(res.body.response.text).toContain('деплоить?');
    expect(setup.store.get(first.id)!.answer).toBe('да, мержь');
    expect(setup.store.get(second.id)!.status).toBe('pending');
  });

  it.each([
    ['алиса ответь коду да, мержь', 'да, мержь'],
    ['запусти навык ответь коду да', 'да'],
    ['алиса скажи коду нет', 'нет'],
    ['спроси у кода: давай', 'давай'],
    ['коду — обновляй', 'обновляй'],
    ['клоду да', 'да'],
    ['алиса скажи моему коду да', 'да'],
    ['запусти навык мой код обновляй', 'обновляй'],
    ['спроси у моего кода: готово', 'готово'],
    ['Алиса, передай моему агенту: да, мержь', 'да, мержь'],
    ['запусти навык Мой агент обновляй', 'обновляй'],
  ])('срезает обёртку в «%s»', async (utter, expected) => {
    const setup = makeSetup();
    const app = makeApp(setup);
    const ask = setup.service.create({ client: 'alpha', channel: 'voice', question: 'мержить?' });
    void setup.service.run(ask.id);
    await new Promise((resolve) => setTimeout(resolve, 20));

    await callJson(app, 'POST', `/alice/${SECRET}`, utterance(utter));
    expect(setup.store.get(ask.id)!.answer).toBe(expected);
  });

  it('повтор прямого обращения к Моему агенту не отвечает на следующий вопрос', async () => {
    const setup = makeSetup();
    const app = makeApp(setup);
    const second = setup.service.create({ client: 'beta', channel: 'voice', question: 'Второй?' });
    const first = setup.service.create({ client: 'alpha', channel: 'voice', question: 'Первый?' });
    const body = utterance('Передай моему агенту да', { new: true, message_id: 0 });
    await callJson(app, 'POST', `/alice/${SECRET}`, body);
    await callJson(app, 'POST', `/alice/${SECRET}`, body);
    expect(setup.store.get(first.id)?.answer).toBe('да');
    expect(setup.store.get(second.id)?.status).toBe('pending');
  });

  it('«повтори» читает вопрос, не списывая его', async () => {
    const setup = makeSetup();
    const app = makeApp(setup);
    const ask = setup.service.create({ client: 'alpha', channel: 'voice', question: 'что дальше?' });
    void setup.service.run(ask.id);
    await new Promise((resolve) => setTimeout(resolve, 20));

    const res = await callJson(app, 'POST', `/alice/${SECRET}`, utterance('ответь коду повтори'));
    expect(res.body.response.text).toContain('что дальше?');
    expect(setup.store.get(ask.id)!.status).toBe('pending');
  });

  it('ответ после чтения не переходит к новому вопросу после ответа в Telegram', async () => {
    const setup = makeSetup();
    const app = makeApp(setup);
    const second = setup.service.create({ client: 'beta', channel: 'voice', question: 'Второй?' });
    const first = setup.service.create({ client: 'alpha', channel: 'voice', question: 'Первый?' });
    setup.store.update(first.id, { telegramMessageId: 321 });

    const open = await callJson(app, 'POST', `/alice/${SECRET}`, utterance('', { message_id: 1, new: true }));
    expect(open.body.response.text).toContain('Первый?');
    setup.service.handleReply(321, 'ответ из Telegram');
    expect(setup.service.beginVoiceAnnouncement({ id: second.id, attempt: 0 })?.confirm()).toBe(true);

    const stale = await callJson(app, 'POST', `/alice/${SECRET}`, {
      ...utterance('да', { message_id: 2 }), state: { session: open.body.session_state },
    });
    expect(stale.body.response.text).toContain('уже закрыт');
    expect(setup.store.get(first.id)?.answer).toBe('ответ из Telegram');
    expect(setup.store.get(second.id)?.status).toBe('pending');
  });

  it('принимает новую реплику для вопроса, озвученного другим режимом после открытия навыка', async () => {
    const setup = makeSetup();
    const app = makeApp(setup);
    const other = setup.service.create({ client: 'beta', channel: 'voice', question: 'Какой фрукт?', options: ['Персик', 'Яблоко'] });
    const openQuestion = setup.service.create({ client: 'alpha', channel: 'voice', question: 'Какой цвет?', options: ['Красный', 'Синий'] });
    const opening = await callJson(app, 'POST', `/alice/${SECRET}`, utterance('', { message_id: 1, new: true }));
    expect(opening.body.session_state.dialogue.question.id).toBe(openQuestion.id);
    const externalAnnouncement = setup.service.beginVoiceAnnouncement({ id: other.id, attempt: 0 });
    expect(externalAnnouncement?.confirm({ provider: 'salute', deviceId: 'salute:speaker' })).toBe(true);

    const body = { ...utterance('вариант два', { message_id: 2 }), state: { session: opening.body.session_state } };
    const result = await callJson(app, 'POST', `/alice/${SECRET}`, body);

    expect(result.body.response.text).toMatch(/^Ответ принят\./);
    expect(setup.store.get(other.id)?.answer).toBe('Яблоко');
    const duplicate = await callJson(app, 'POST', `/alice/${SECRET}`, body);
    expect(duplicate.body.response.text).toContain('Сообщение уже обработано');
    expect(setup.store.get(openQuestion.id)?.status).toBe('pending');
  });

  it('читает ещё не озвученный вопрос после закрытия предыдущего и ждёт нового ответа', async () => {
    const setup = makeSetup();
    const app = makeApp(setup);
    const next = setup.service.create({ client: 'beta', channel: 'voice', question: 'Какой фрукт?', options: ['Персик', 'Яблоко'] });
    const first = setup.service.create({ client: 'alpha', channel: 'voice', question: 'Какой цвет?' });
    await callJson(app, 'POST', `/alice/${SECRET}`, utterance('повтори', { message_id: 1, new: true }));
    setup.store.update(first.id, { status: 'answered', answer: 'Из другого канала' });

    const response = await callJson(app, 'POST', `/alice/${SECRET}`, utterance('вариант два', { message_id: 2, new: true }));
    expect(response.body.response.text).toContain('Какой фрукт? Вариант 1: Персик, вариант 2: Яблоко');
    expect(setup.store.get(next.id)?.status).toBe('pending');
    await callJson(app, 'POST', `/alice/${SECRET}`, {
      ...utterance('вариант два', { message_id: 3 }), state: { session: response.body.session_state },
    });
    expect(setup.store.get(next.id)?.answer).toBe('Яблоко');
  });

  it.each(['повтори', 'следующий вопрос'])('«%s» читает вопрос и варианты с настроенным именем', async (command) => {
    const previous = config.voice.recipientName;
    config.voice.recipientName = ' Анна ';
    try {
      const setup = makeSetup();
      const ask = setup.service.create({ client: 'alpha', channel: 'voice', question: 'Что выбрать?', context: 'Контекст', options: ['персик', 'яблоко'] });
      const res = await callJson(makeApp(setup), 'POST', `/alice/${SECRET}`, utterance(command));
      expect(res.body.response.text).toBe('Анна, Что выбрать? Вариант 1: персик, вариант 2: яблоко');
      expect(setup.store.get(ask.id)!.status).toBe('pending');
    } finally {
      config.voice.recipientName = previous;
    }
  });

  it('«повтори» сохраняет оба варианта при длинном тексте вопроса', async () => {
    const setup = makeSetup();
    const question = 'Длинный вопрос ' + 'текст '.repeat(141) + '?';
    const options = ['персик '.repeat(15).trim(), 'яблоко '.repeat(15).trim()];
    const ask = setup.service.create({ client: 'alpha', channel: 'voice', question, options });

    const result = await callJson(makeApp(setup), 'POST', `/alice/${SECRET}`, utterance('повтори'));
    expect(result.body.response.text.length).toBeLessThanOrEqual(1024);
    expect(result.body.response.text).toContain('Длинный вопрос');
    expect(result.body.response.text).toContain('Вариант 1: ' + options[0]);
    expect(result.body.response.text).toContain('вариант 2: ' + options[1]);
    expect(setup.store.get(ask.id)?.status).toBe('pending');
  });

  it('«какие вопросы» перечисляет голосовую очередь, не списывая её', async () => {
    const setup = makeSetup();
    const app = makeApp(setup);
    const first = setup.service.create({ client: 'alpha', channel: 'voice', question: 'Первый?', options: ['Красный', 'Синий'] });
    setup.service.create({ client: 'alpha', channel: 'telegram', question: 'Телеграмный?' });
    const second = setup.service.create({ client: 'beta', channel: 'voice', question: 'Второй?' });

    const result = await callJson(app, 'POST', `/alice/${SECRET}`, utterance('какие вопросы'));
    expect(result.body.response.text).toBe('Вопрос 1: Первый? Вариант 1: Красный, вариант 2: Синий. Вопрос 2: Второй?');
    expect(result.body.response.text).not.toContain('Телеграмный?');
    expect(setup.store.voicePending().map(({ id }) => id)).toEqual([first.id, second.id]);
  });

  it.each(['вопрос 1', 'вопрос один', 'вопрос первый'])('«%s» читает запись очереди и принимает ответ на неё', async (command) => {
    const setup = makeSetup();
    const app = makeApp(setup);
    const first = setup.service.create({ client: 'alpha', channel: 'voice', question: 'Какой цвет?', options: ['Красный', 'Синий'] });
    const head = setup.service.create({ client: 'beta', channel: 'voice', question: 'Какой фрукт?', options: ['Персик', 'Яблоко'] });
    const current = await callJson(app, 'POST', `/alice/${SECRET}`, utterance('повтори', { message_id: 1 }));
    const lookup = await callJson(app, 'POST', `/alice/${SECRET}`, {
      ...utterance(command, { message_id: 2 }), state: { session: current.body.session_state },
    });

    expect(lookup.body.response.text).toBe('Вопрос 1: Какой цвет? Вариант 1: Красный, вариант 2: Синий.');
    expect(setup.store.get(first.id)?.status).toBe('pending');
    expect(setup.store.get(head.id)?.status).toBe('pending');
    await callJson(app, 'POST', `/alice/${SECRET}`, {
      ...utterance('вариант два', { message_id: 3 }), state: { session: lookup.body.session_state },
    });
    expect(setup.store.get(first.id)?.answer).toBe('Синий');
    expect(setup.store.get(head.id)?.status).toBe('pending');
  });

  it('«вопрос 11» сообщает об отсутствующем номере или пустой очереди', async () => {
    const setup = makeSetup();
    const app = makeApp(setup);
    const empty = await callJson(app, 'POST', `/alice/${SECRET}`, utterance('вопрос 11', { message_id: 1 }));
    expect(empty.body.response.text).toBe('Вопросов в очереди нет.');

    const first = setup.service.create({ client: 'alpha', channel: 'voice', question: 'Какой цвет?', options: ['Красный', 'Синий'] });
    const missing = await callJson(app, 'POST', `/alice/${SECRET}`, utterance('вопрос 11', { message_id: 2 }));
    expect(missing.body.response.text).toBe('Такого вопроса нет. Вопрос 1: Какой цвет? Вариант 1: Красный, вариант 2: Синий.');
    await callJson(app, 'POST', `/alice/${SECRET}`, {
      ...utterance('вариант один', { message_id: 3 }), state: { session: missing.body.session_state },
    });
    expect(setup.store.get(first.id)?.answer).toBe('Красный');
  });

  it('«сколько вопросов» предлагает прочитать очередь, а «да» читает её только в следующей реплике', async () => {
    const setup = makeSetup();
    const app = makeApp(setup);
    setup.service.create({ client: 'alpha', channel: 'voice', question: 'Первый?' });
    const head = setup.service.create({ client: 'beta', channel: 'voice', question: 'Второй?' });

    const count = await callJson(app, 'POST', `/alice/${SECRET}`, utterance('сколько вопросов', { message_id: 1 }));
    expect(count.body.response.text).toBe('В очереди 2. Прочитать вопросы?');

    const listing = await callJson(app, 'POST', `/alice/${SECRET}`, {
      ...utterance('да', { message_id: 2 }), state: { session: count.body.session_state },
    });
    expect(listing.body.response.text).toMatch(/Первый\?.*Второй\?/);
    expect(setup.store.get(head.id)?.status).toBe('pending');

    await callJson(app, 'POST', `/alice/${SECRET}`, {
      ...utterance('да', { message_id: 3 }), state: { session: count.body.session_state },
    });
    expect(setup.store.get(head.id)?.answer).toBe('да');
  });

  it('«нет» сразу после предложения прочитать очередь оставляет вопрос открытым', async () => {
    const setup = makeSetup();
    const app = makeApp(setup);
    const head = setup.service.create({ client: 'alpha', channel: 'voice', question: 'Первый?' });
    const count = await callJson(app, 'POST', `/alice/${SECRET}`, utterance('сколько вопросов', { message_id: 1 }));

    await callJson(app, 'POST', `/alice/${SECRET}`, {
      ...utterance('нет', { message_id: 2 }), state: { session: count.body.session_state },
    });
    expect(setup.store.get(head.id)?.status).toBe('pending');
  });

  it.each(['два', 'второй вариант', '2 вариант'])('«%s» выбирает второй вариант', async (answer) => {
    const setup = makeSetup();
    const ask = setup.service.create({ client: 'alpha', channel: 'voice', question: 'Что выбрать?', options: ['персик', 'яблоко'] });

    await callJson(makeApp(setup), 'POST', `/alice/${SECRET}`, utterance(answer));
    expect(setup.store.get(ask.id)?.answer).toBe('яблоко');
  });

  it('без вариантов «два» остаётся текстовым ответом', async () => {
    const setup = makeSetup();
    const ask = setup.service.create({ client: 'alpha', channel: 'voice', question: 'Какой текст?' });

    await callJson(makeApp(setup), 'POST', `/alice/${SECRET}`, utterance('два'));
    expect(setup.store.get(ask.id)?.answer).toBe('два');
  });

  it('срезает настроенное имя навыка «Ответь Смиту» и отвечает на новейший вопрос', async () => {
    const previous = config.voice.agentAddressForm;
    config.voice.agentAddressForm = 'Смиту';
    try {
      const setup = makeSetup();
      const app = makeApp(setup);
      const first = setup.service.create({ client: 'alpha', channel: 'voice', question: 'Первый?' });
      const second = setup.service.create({ client: 'Смит', channel: 'voice', question: 'Второй?' });

      const open = await callJson(app, 'POST', `/alice/${SECRET}`, utterance('ответь Смиту'));
      expect(open.body.response.text).toContain('Второй?');
      expect(setup.store.get(first.id)?.status).toBe('pending');

      const list = await callJson(app, 'POST', `/alice/${SECRET}`, utterance('Алиса, ответь Смиту, какие вопросы'));
      expect(list.body.response.text).toMatch(/Первый\?.*Второй\?/);

      await callJson(app, 'POST', `/alice/${SECRET}`, utterance('ответь Смиту: да'));
      expect(setup.store.get(second.id)?.answer).toBe('да');
      expect(setup.store.get(first.id)?.status).toBe('pending');

      await callJson(app, 'POST', `/alice/${SECRET}`, utterance('ответь Смитушке'));
      expect(setup.store.get(first.id)?.answer).toBe('ответь Смитушке');
    } finally {
      config.voice.agentAddressForm = previous;
    }
  });

  it('длинная очередь читается частями по запросу и укладывается в лимит Алисы', async () => {
    const setup = makeSetup();
    const app = makeApp(setup);
    const padding = 'длинное описание '.repeat(25);
    for (const marker of ['Один', 'Два', 'Три']) {
      setup.service.create({ client: 'alpha', channel: 'voice', question: `${marker} ${padding}?`, options: [`Вариант ${marker}`] });
    }

    const first = await callJson(app, 'POST', `/alice/${SECRET}`, utterance('какие вопросы', { message_id: 1 }));
    expect(first.body.response.text.length).toBeLessThanOrEqual(1024);
    expect(first.body.response.text).toMatch(/Один.*Чтобы продолжить список, скажите «продолжай»\./);
    expect(first.body.response.text).toContain('Вариант 1: Вариант Один');
    expect(first.body.response.text).not.toContain('Три');
    expect(first.body.session_state.dialogue.question.id).toBe(setup.store.voicePending()[1].id);

    const second = await callJson(app, 'POST', `/alice/${SECRET}`, {
      ...utterance('продолжай', { message_id: 2 }), state: { session: first.body.session_state },
    });
    expect(second.body.response.text).toContain('Вопрос 3: Три');
    expect(second.body.response.text).toContain('Вариант 1: Вариант Три');
    expect(second.body.response.text.length).toBeLessThanOrEqual(1024);
    expect(setup.store.voicePending()).toHaveLength(3);
  });

  it('длинная очередь без продолжения подсказывает, как прочитать оставшиеся вопросы', () => {
    const setup = makeSetup();
    const first = setup.service.create({ client: 'alpha', channel: 'voice', question: 'Первый ' + 'длинный текст '.repeat(180), options: ['Первый ответ', 'Второй ответ'] });
    setup.service.create({ client: 'alpha', channel: 'voice', question: 'Следующий вопрос ' + 'длинный текст '.repeat(30) });

    const result = queuePage(setup.store.voicePending(), false, 0, SPEECH_TEXT_LIMIT);

    expect(result.text.length).toBeLessThanOrEqual(SPEECH_TEXT_LIMIT);
    expect(result.text).toContain('Вариант 1: Первый ответ, вариант 2: Второй ответ.');
    expect(result.text).toMatch(/Остальные вопросы можно прочитать по номеру\.$/);
    expect(result.state).toEqual({ question: { id: first.id, attempt: 0 } });
  });

  it('длинный первый вопрос читается без разрыва суррогатной пары и с продолжением', async () => {
    const setup = makeSetup();
    const app = makeApp(setup);
    setup.service.create({ client: 'alpha', channel: 'voice', question: 'а'.repeat(899) + '😀' + 'я'.repeat(400) });
    setup.service.create({ client: 'alpha', channel: 'voice', question: 'Следующий ' + 'текст '.repeat(30) });

    const first = await callJson(app, 'POST', `/alice/${SECRET}`, utterance('какие вопросы', { message_id: 1 }));
    expect(first.status).toBe(200);
    expect(first.body.response.text.length).toBeLessThanOrEqual(1024);
    expect(first.body.response.text).not.toMatch(/[\uD800-\uDFFF]/u);
    expect(first.body.response.text).toContain('Чтобы продолжить список, скажите «продолжай».');

    const next = await callJson(app, 'POST', `/alice/${SECRET}`, {
      ...utterance('продолжай', { message_id: 2 }), state: { session: first.body.session_state },
    });
    expect(next.body.response.text).toContain('Следующий');
    expect(next.body.session_state.dialogue.question.id).toBe(setup.store.voicePending()[1].id);
  });

  it('продолжает список после озвученной позиции, закрытой в другом канале', async () => {
    const setup = makeSetup();
    const app = makeApp(setup);
    const padding = 'длинное описание '.repeat(25);
    const first = setup.service.create({ client: 'alpha', channel: 'voice', question: 'Начальный ' + padding });
    const cursor = setup.service.create({ client: 'alpha', channel: 'voice', question: 'Закрытый ' + padding });
    const next = setup.service.create({ client: 'alpha', channel: 'voice', question: 'Оставшийся ' + padding });

    const listing = await callJson(app, 'POST', `/alice/${SECRET}`, utterance('какие вопросы', { message_id: 1 }));
    expect(listing.body.session_state.dialogue.offer.cursor.questionId).toBe(cursor.id);

    setup.store.update(cursor.id, { status: 'answered', answer: 'Да' });
    const suffix = await callJson(app, 'POST', `/alice/${SECRET}`, {
      ...utterance('продолжай', { message_id: 2 }), state: { session: listing.body.session_state },
    });
    expect(suffix.body.response.text).toContain('Вопрос 2: Оставшийся');
    expect(suffix.body.response.text).not.toContain('Начальный');
    expect(setup.store.voicePending().map(({ id }) => id)).toEqual([first.id, next.id]);
  });

  it.each(['да', 'нет'])('«%s» отвечает последнему вопросу страницы очереди', async (answer) => {
    const setup = makeSetup();
    const app = makeApp(setup);
    const padding = 'длинное описание '.repeat(25);
    setup.service.create({ client: 'alpha', channel: 'voice', question: 'Начальный ' + padding });
    const lastSpoken = setup.service.create({ client: 'alpha', channel: 'voice', question: 'Последний на странице ' + padding });
    const next = setup.service.create({ client: 'alpha', channel: 'voice', question: 'На следующей странице ' + padding });

    const listing = await callJson(app, 'POST', `/alice/${SECRET}`, utterance('какие вопросы', { message_id: 1 }));
    expect(listing.body.session_state.dialogue.offer.cursor.questionId).toBe(lastSpoken.id);
    await callJson(app, 'POST', `/alice/${SECRET}`, {
      ...utterance(answer, { message_id: 2 }), state: { session: listing.body.session_state },
    });
    expect(setup.store.get(lastSpoken.id)?.answer).toBe(answer);
    expect(setup.store.get(next.id)?.status).toBe('pending');
  });

  it('на пустой очереди сообщает, что отвечать некому', async () => {
    const app = makeApp(makeSetup());
    const res = await callJson(app, 'POST', `/alice/${SECRET}`, utterance('ответь коду да'));
    expect(res.body.response.text).toContain('некому передать');
  });

  it('чужого пользователя не пускает', async () => {
    config.voice.allowedUsers = ['owner'];
    const app = makeApp(makeSetup());
    const res = await callJson(
      app,
      'POST',
      `/alice/${SECRET}`,
      utterance('ответь коду да', { user: { user_id: 'stranger' }, application: { application_id: 'dev' } }),
    );
    expect(res.body.response.text).toContain('только владельцу');
  });
});

describe('MCP', () => {
  const rpc = (method: string, params?: unknown, id: number | string = 1) => ({
    jsonrpc: '2.0',
    id,
    method,
    ...(params === undefined ? {} : { params }),
  });
  const auth = { authorization: `Bearer ${MCP_TOKEN}` };

  it('без токена не отвечает', async () => {
    const app = makeApp(makeSetup());
    const res = await callJson(app, 'POST', '/mcp', rpc('tools/list'));
    expect(res.status).toBe(401);
  });

  it('перечисляет инструменты', async () => {
    const app = makeApp(makeSetup());
    const res = await callJson(app, 'POST', '/mcp', rpc('tools/list'), auth);
    expect(res.body.result.tools.map((t: { name: string }) => t.name)).toEqual([
      'ask_user',
      'wait_answer',
      'cancel_ask',
      'alice_say',
      'salute_say',
      'voice_say',
      'telegram_send',
      'ocr',
      'stations_list',
      'wait_ci',
      'queue_status',
    ]);
    const askUser = res.body.result.tools.find((tool: { name: string }) => tool.name === 'ask_user');
    expect(askUser.description).not.toMatch(/ответь коду|запусти навык/i);
  });

  it('OCR MCP возвращает ошибку настройки, если сервис OCR не настроен', async () => {
    const res = await callJson(makeApp(makeSetup()), 'POST', '/mcp', rpc('tools/call', { name: 'ocr', arguments: { image: 'invalid' } }), auth);
    expect(res.body.result.isError).toBe(true);
    expect(JSON.stringify(res.body.result)).toContain('Распознавание текста не настроено');
  });

  it('возвращает список колонок отдельным MCP инструментом', async () => {
    const setup = makeSetup();
    jest.spyOn(setup.voice, 'stations').mockResolvedValue([{ deviceId: 'd1', label: 'Кабинет', host: '192.168.1.2', port: 1234, platform: 'speaker' }]);
    const res = await callJson(makeApp(setup), 'POST', '/mcp', rpc('tools/call', { name: 'stations_list' }), auth);
    expect(res.body.result.isError).toBeUndefined();
    expect(res.body.result.structuredContent.stations).toBeInstanceOf(Array);
    expect(JSON.stringify(res.body.result.structuredContent)).not.toContain('192.168.');
    expect(JSON.stringify(res.body.result.structuredContent)).not.toContain('station.local');
  });

  it('wait_ci остаётся одним долгим MCP-вызовом', async () => {
    const wait = jest.fn(async () => ({
      waitStatus: 'completed' as const,
      source: 'webhook' as const,
      kind: 'pipeline' as const,
      id: 321,
      project: 'team/service',
      status: 'success',
      outcome: 'success' as const,
      url: 'https://gitlab.example/team/service/-/pipelines/321',
    }));
    const gitlab: GitLabWaiter = { isConfigured: () => true, wait };

    const res = await callJson(
      makeApp(makeSetup(), gitlab),
      'POST',
      '/mcp',
      rpc('tools/call', {
        name: 'wait_ci',
        arguments: {
          url: 'https://gitlab.example/team/service/-/pipelines/321',
        },
      }),
      auth,
    );

    expect(wait).toHaveBeenCalledTimes(1);
    expect(wait).toHaveBeenCalledWith(
      { url: 'https://gitlab.example/team/service/-/pipelines/321' },
      600_000,
      expect.any(AbortSignal),
    );
    expect(res.body.result.structuredContent).toMatchObject({
      waitStatus: 'completed',
      status: 'success',
    });
  });

  it('wait_ci направляет ссылку GitHub Actions в сервис GitHub', async () => {
    const setup = makeSetup();
    const app = express();
    const url = 'https://github.com/team/service/actions/runs/321';
    const wait = jest.fn(async () => ({
      waitStatus: 'completed' as const,
      source: 'polling' as const,
      kind: 'run' as const,
      id: 321,
      runId: 321,
      project: 'team/service',
      status: 'completed',
      conclusion: 'success',
      outcome: 'success' as const,
      url,
    }));
    app.use(express.json());
    app.use(createMcpRouter(setup.asks, setup.voice, undefined, { wait }));

    const res = await callJson(app, 'POST', '/mcp', rpc('tools/call', {
      name: 'wait_ci',
      arguments: { url, timeout_seconds: 12 },
    }), auth);

    expect(wait).toHaveBeenCalledWith(url, 12_000, expect.any(AbortSignal));
    expect(res.body.result.structuredContent).toMatchObject({ outcome: 'success' });
  });

  it('alice_say произносит текст на колонке', async () => {
    const setup = makeSetup();
    const said: Array<{ text: string; station: string | null }> = [];
    (setup.voice as unknown as { speak: unknown }).speak = async (
      text: string,
      station: string | null,
    ) => {
      said.push({ text, station });
      return { ok: true, detail: 'кабинет' };
    };

    const res = await callJson(
      makeApp(setup),
      'POST',
      '/mcp',
      rpc('tools/call', { name: 'alice_say', arguments: { text: 'сборка готова', station: 'кабинет', also_telegram: false } }),
      auth,
    );

    expect(res.body.result.structuredContent).toMatchObject({ ok: true, station: 'кабинет' });
    expect(said).toEqual([{ text: 'сборка готова', station: 'кабинет' }]);
    // Уведомление не должно попадать в очередь вопросов.
    expect(setup.store.voicePending()).toHaveLength(0);
  });

  it('alice_say сообщает об ошибке, если колонка не отозвалась', async () => {
    const setup = makeSetup();
    (setup.voice as unknown as { speak: unknown }).speak = async () => ({
      ok: false,
      detail: 'колонок не видно',
    });

    const res = await callJson(
      makeApp(setup),
      'POST',
      '/mcp',
      rpc('tools/call', { name: 'alice_say', arguments: { text: 'привет', also_telegram: false } }),
      auth,
    );

    expect(res.body.result.isError).toBe(true);
    expect(res.body.result.content[0].text).toContain('колонок не видно');
  });

  it('alice_say без текста — ошибка', async () => {
    const res = await callJson(
      makeApp(makeSetup()),
      'POST',
      '/mcp',
      rpc('tools/call', { name: 'alice_say', arguments: { text: '  ' } }),
      auth,
    );
    expect(res.body.result.isError).toBe(true);
  });

  it('уведомление получает 202 без тела', async () => {
    const app = makeApp(makeSetup());
    const res = await callJson(app, 'POST', '/mcp', { jsonrpc: '2.0', method: 'notifications/initialized' }, auth);
    expect(res.status).toBe(202);
  });

  it('дублирует объявление о вопросе Codex без регистрации вопроса в очереди', async () => {
    const setup = makeSetup();
    const db = new Database(':memory:');
    const alsoTelegram = config.voice.alsoTelegram;
    config.voice.alsoTelegram = true;
    try {
      jest.spyOn(setup.voice, 'stations').mockResolvedValue([
        { deviceId: 'main', label: 'Миди', host: 'station', port: 1961, platform: 'speaker' },
      ]);
      const progress = new ProgressNotifications(db, setup.voice, () => true, { station: 'main' }, Date.now, () => false);
      const res = await callJson(makeApp(setup, undefined, progress), 'POST', '/mcp', rpc('tools/call', {
        name: 'notify_progress',
        arguments: { thread_id: 'codex:1', event_id: 'question-1', kind: 'question', text: 'Выкатить?', agent: 'Codex' },
      }), auth);
      expect(res.body.result.structuredContent).toMatchObject({ status: 'spoken', telegram: 'sent' });
      expect(setup.said).toEqual(['Новый вопрос: Выкатить? Ответьте в Codex.']);
      expect(setup.store.voicePending()).toHaveLength(0);
      expect(setup.sent).toEqual(['Новый вопрос: Выкатить? Ответьте в Codex.']);
    } finally {
      config.voice.alsoTelegram = alsoTelegram;
      db.close();
    }
  });

  it('не читает следующий АФК-вопрос в чужой комнате после ответа в навыке', async () => {
    const setup = makeSetup();
    const next = setup.service.create({
      client: 'two', channel: 'voice', question: 'Вопрос в кабинете?', strictStation: true, station: 'office',
    });
    setup.service.create({ client: 'one', channel: 'voice', question: 'Первый вопрос?' });
    const muted = jest.spyOn(progressModule, 'localNotificationsMuted').mockReturnValue(false);
    try {
      const response = await callJson(makeApp(setup), 'POST', `/alice/${SECRET}`, utterance('да'));
      expect(JSON.stringify(response.body)).not.toContain('Вопрос в кабинете?');
      expect(setup.store.voiceHead()?.id).toBe(next.id);
      expect(setup.said).toEqual(['вопрос: Вопрос в кабинете?']);
    } finally {
      muted.mockRestore();
    }
  });

  it('регистрирует АФК-вопрос при отключённом голосовом транспорте', async () => {
    const setup = makeSetup();
    jest.spyOn(setup.voice, 'isAvailable').mockReturnValue(false);
    const db = new Database(':memory:');
    try {
      const progress = new ProgressNotifications(db, setup.voice, () => false, { station: 'main' }, Date.now, () => false);
      const res = await callJson(makeApp(setup, undefined, progress), 'POST', '/mcp', rpc('tools/call', {
        name: 'ask_user',
        arguments: { afk: true, channel: 'voice', question: 'Продолжить?', wait: 0 },
      }), auth);
      expect(res.body.result.structuredContent).toMatchObject({ status: 'pending' });
      expect(setup.store.voiceHead()).toMatchObject({ question: 'Продолжить?', silent: true, alsoTelegram: true });
      expect(setup.sent[0]).toContain('Продолжить?');
      expect(setup.said).toEqual([]);
    } finally {
      const pending = setup.store.voiceHead();
      if (pending) setup.service.cancel(pending.id);
      db.close();
    }
  });

  it('для AFK использует колонку по умолчанию и дублирует вопрос при выключенном общем флаге', async () => {
    const setup = makeSetup();
    const alsoTelegram = config.voice.alsoTelegram;
    config.voice.alsoTelegram = false;
    const speak = jest.spyOn(setup.voice, 'speak');
    try {
      const response = await callJson(
        makeApp(setup), 'POST', '/mcp', rpc('tools/call', {
          name: 'ask_user',
          arguments: { question: 'Вопрос в режиме AFK?', channel: 'voice', also_telegram: true, wait: 0 },
        }), auth,
      );

      expect(response.body.result.structuredContent.status).toBe('pending');
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(speak).toHaveBeenCalledWith('вопрос: Вопрос в режиме AFK?', null, false, undefined, expect.any(Function));
      expect(setup.sent.some((text) => text.includes('Вопрос в режиме AFK?'))).toBe(true);
      setup.service.cancel(response.body.result.structuredContent.id);
    } finally {
      config.voice.alsoTelegram = alsoTelegram;
    }
  });

  it('ask_user ставит вопрос, ответ голосом забирается wait_answer', async () => {
    const setup = makeSetup();
    const app = makeApp(setup);

    const asked = await callJson(
      app,
      'POST',
      '/mcp',
      rpc('tools/call', {
        name: 'ask_user',
        arguments: { question: 'мержить?', client: ' Codex ', context: 'NoSmoke', wait: 0, timeout: 5 },
      }),
      auth,
    );
    const data = asked.body.result.structuredContent;
    expect(data.status).toBe('pending');
    expect(setup.store.get(data.id)).toMatchObject({ client: 'Codex', context: 'NoSmoke' });

    await callJson(app, 'POST', `/alice/${SECRET}`, utterance('ответь коду да'));

    const answered = await callJson(
      app,
      'POST',
      '/mcp',
      rpc('tools/call', { name: 'wait_answer', arguments: { id: data.id, wait: 0 } }),
      auth,
    );
    expect(answered.body.result.structuredContent).toEqual({
      status: 'answered',
      id: data.id,
      answer: 'да',
    });
  });

  it('забранный через MCP ответ закрывает вопрос в переписке', async () => {
    const setup = makeSetup();
    const app = makeApp(setup);

    const asked = await callJson(
      app,
      'POST',
      '/mcp',
      rpc('tools/call', {
        name: 'ask_user',
        arguments: { question: 'мержить?', context: 'NoSmoke', wait: 0, timeout: 5 },
      }),
      auth,
    );
    const id = asked.body.result.structuredContent.id;
    await callJson(app, 'POST', `/alice/${SECRET}`, utterance('ответь коду да'));

    // До выдачи ответа сессии переписку не трогаем: правка появляется ровно в
    // момент, когда значение доехало до клиента.
    expect(setup.edited).toHaveLength(0);

    await callJson(
      app,
      'POST',
      '/mcp',
      rpc('tools/call', { name: 'wait_answer', arguments: { id, wait: 0 } }),
      auth,
    );

    expect(setup.edited).toHaveLength(1);
    expect(setup.edited[0].text).toContain('✅ Ответ принят');

    // Повторное чтение ответа переписку уже не правит.
    await callJson(
      app,
      'POST',
      '/mcp',
      rpc('tools/call', { name: 'wait_answer', arguments: { id, wait: 0 } }),
      auth,
    );
    expect(setup.edited).toHaveLength(1);
  });

  it('секрет отдаётся ссылкой, а не значением', async () => {
    const setup = makeSetup();
    const app = makeApp(setup);
    config.publicUrl = 'https://human4ai.example.com';

    const asked = await callJson(
      app,
      'POST',
      '/mcp',
      rpc('tools/call', {
        name: 'ask_user',
        arguments: { question: 'Токен от BotFather?', kind: 'secret', channel: 'telegram', wait: 0 },
      }),
      auth,
    );
    const id = asked.body.result.structuredContent.id;

    // Отвечаем реплаем в Telegram, как это делает Павел.
    setup.service.handleReply(setup.store.get(id)!.telegramMessageId!, 'секретное-значение', 777);
    await new Promise((resolve) => setTimeout(resolve, 20));

    const got = await callJson(
      app,
      'POST',
      '/mcp',
      rpc('tools/call', { name: 'wait_answer', arguments: { id, wait: 0 } }),
      auth,
    );
    const data = got.body.result.structuredContent;

    expect(data.status).toBe('answered');
    expect(data.answer).toBeUndefined();
    expect(data.secret.url).toMatch(/^https:\/\/human4ai\.example\.com\/api\/secret\/\w{64}$/);
    expect(data.secret.howTo).toContain('curl');
    // Значения нет нигде в ответе — иначе оно осело бы в контексте модели.
    expect(JSON.stringify(got.body)).not.toContain('секретное-значение');
  });

  it('обычный ответ по-прежнему приходит значением', async () => {
    const setup = makeSetup();
    const app = makeApp(setup);

    const asked = await callJson(
      app,
      'POST',
      '/mcp',
      rpc('tools/call', { name: 'ask_user', arguments: { question: 'мержить?', wait: 0, timeout: 5 } }),
      auth,
    );
    const id = asked.body.result.structuredContent.id;
    await callJson(app, 'POST', `/alice/${SECRET}`, utterance('ответь коду да'));

    const got = await callJson(
      app,
      'POST',
      '/mcp',
      rpc('tools/call', { name: 'wait_answer', arguments: { id, wait: 0 } }),
      auth,
    );
    expect(got.body.result.structuredContent).toEqual({ status: 'answered', id, answer: 'да' });
  });

  it('queue_status показывает порядок', async () => {
    const setup = makeSetup();
    const app = makeApp(setup);
    setup.service.create({ client: 'claude-code', channel: 'voice', question: 'раз?', context: 'alpha' });
    setup.service.create({ client: 'claude-code', channel: 'voice', question: 'два?', context: 'beta' });

    const res = await callJson(app, 'POST', '/mcp', rpc('tools/call', { name: 'queue_status' }), auth);
    const pending = res.body.result.structuredContent.pending;
    expect(pending.map((p: { position: number; question: string }) => [p.position, p.question])).toEqual([
      [1, 'раз?'],
      [2, 'два?'],
    ]);
  });

  it('queue_status сохраняет прежние имена и передаёт комнаты и колонку по умолчанию', async () => {
    const setup = makeSetup();
    const previous = config.voice.station;
    config.voice.station = 'office-speaker';
    jest.spyOn(setup.voice, 'stations').mockResolvedValue([
      {
        deviceId: 'office-speaker', label: 'Мини', room: 'Кабинет',
        host: '192.0.2.10', port: 1961, platform: 'yandexmini',
      },
      {
        deviceId: 'hall-speaker', label: 'Миди',
        host: '192.0.2.20', port: 1961, platform: 'yandexmidi',
      },
    ]);

    try {
      const res = await callJson(makeApp(setup), 'POST', '/mcp', rpc('tools/call', { name: 'queue_status' }), auth);
      expect(res.body.result.structuredContent).toEqual({
        pending: [],
        stations: ['Мини', 'Миди'],
        station_details: [
          { deviceId: 'office-speaker', label: 'Мини', room: 'Кабинет', provider: 'alice', preferred: true },
          { deviceId: 'hall-speaker', label: 'Миди', provider: 'alice', preferred: false },
        ],
      });
    } finally {
      config.voice.station = previous;
    }
  });

  it('cancel_ask снимает вопрос с очереди', async () => {
    const setup = makeSetup();
    const app = makeApp(setup);
    const ask = setup.service.create({
      client: 'claude-code',
      channel: 'voice',
      question: 'снять?',
      timeoutMs: 5_000,
    });
    void setup.service.run(ask.id);
    await new Promise((resolve) => setTimeout(resolve, 20));

    const res = await callJson(
      app,
      'POST',
      '/mcp',
      rpc('tools/call', { name: 'cancel_ask', arguments: { id: ask.id } }),
      auth,
    );
    expect(res.body.result.structuredContent.status).toBe('cancelled');
    expect(setup.store.voiceHead()).toBeNull();
  });

  it('пустой вопрос — ошибка инструмента', async () => {
    const app = makeApp(makeSetup());
    const res = await callJson(
      app,
      'POST',
      '/mcp',
      rpc('tools/call', { name: 'ask_user', arguments: { question: '  ' } }),
      auth,
    );
    expect(res.body.result.isError).toBe(true);
  });

  it('неизвестный метод — -32601', async () => {
    const app = makeApp(makeSetup());
    const res = await callJson(app, 'POST', '/mcp', rpc('does/not/exist'), auth);
    expect(res.body.error.code).toBe(-32601);
  });
});
