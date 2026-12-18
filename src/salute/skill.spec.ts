import Database from 'better-sqlite3';
import express from 'express';
import { AskService, AskStore } from '../asks';
import { createServer } from '../server';
import type { TelegramClient } from '../telegram';
import { createSaluteSkillRouter, SaluteSkillOptions } from './skill';
import { SaluteVoice, VoiceService } from '../voice/voice.service';

const baseOptions = { secret: 'secret', projectId: 'project', allowedUsers: ['owner'] };

function askFixture() {
  const db = new Database(':memory:');
  const store = new AskStore(db);
  const service = new AskService(store, {} as TelegramClient, 10_000);
  return { db, store, service };
}

function fixture(options: SaluteSkillOptions = baseOptions) {
  const { db, store, service } = askFixture();
  const app = express();
  app.use(express.json(), createSaluteSkillRouter({ store, service }, options, db));
  return { db, app, store, service };
}

function utterance(messageId: number, text: string, options: { newSession?: boolean; project?: string; owner?: string; device?: string } = {}) {
  return {
    messageName: 'MESSAGE_TO_SKILL',
    sessionId: `connection-${messageId}`,
    messageId,
    uuid: { userChannel: 'B2C', userId: 'owner', sub: options.owner ?? 'owner' },
    payload: {
      app_info: { projectId: options.project ?? 'project' },
      device: { surface: 'SBERBOOM', devicesId: options.device ?? 'speaker' },
      new_session: options.newSession ?? false,
      message: { original_text: text },
    },
  };
}

function cloudLaunch(messageId: number) {
  const body = utterance(messageId, 'запусти моего агента', { newSession: true });
  return {
    ...body,
    payload: { ...body.payload, intent: 'run_app', device: { surface: 'SBERBOOM_MINI', deviceId: 'speaker' } },
  };
}

async function call(app: express.Express, payload: unknown, secret = baseOptions.secret, authorization?: string) {
  const server = app.listen(0, '127.0.0.1');
  try {
    await new Promise<void>((resolve) => server.once('listening', resolve));
    const address = server.address() as { port: number };
    const response = await fetch('http://127.0.0.1:' + address.port + '/salute/skill' + (secret ? '/' + secret : ''), {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(authorization && { authorization }) },
      body: JSON.stringify(payload),
    });
    return { status: response.status, json: await response.json().catch(() => undefined) };
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

function autoOpenFixture() {
  const db = new Database(':memory:');
  const store = new AskStore(db);
  const station = { deviceId: 'salute:cloud-speaker', host: '', port: 20000, platform: 'salute', provider: 'salute' as const, label: 'Джой' };
  const speak = jest.fn(async () => ({ ok: true, detail: 'Джой' }));
  const openQuestionSkill = jest.fn(async (_station: unknown, _isCurrent: () => boolean,
    reserve: (deviceId: string, skillDeviceId: string) => (() => void) | undefined) => {
    expect(reserve(station.deviceId, 'speaker')).toEqual(expect.any(Function));
    return 'accepted' as const;
  });
  const salute = { stations: async () => [station], speak, openQuestionSkill, canAnswer: true } as SaluteVoice;
  const service = new AskService(store, {} as TelegramClient, 10_000, new VoiceService(undefined, salute));
  const app = express();
  app.use(express.json(), createSaluteSkillRouter({ store, service }, baseOptions, db));
  return { db, store, service, station, speak, openQuestionSkill, app };
}

it('читает новый вопрос после автозапуска на указанной колонке один раз и принимает короткий ответ', async () => {
  const { db, store, service, station, speak, openQuestionSkill, app } = autoOpenFixture();
  const providers = process.env.VOICE_PROVIDERS;
  process.env.VOICE_PROVIDERS = 'salute';
  try {
    const previous = service.create({ client: 'test', channel: 'voice', question: 'Прежний вопрос?' });
    service.beginVoiceAnnouncement({ id: previous.id, attempt: 0 })?.confirm();
    const question = service.create({ client: 'test', channel: 'voice', question: 'Какой фрукт?', options: ['Яблоко', 'Виноград'], station: station.deviceId });
    service.speakHead(undefined, undefined, question.id);
    await new Promise(resolve => setImmediate(resolve));
    expect(openQuestionSkill).toHaveBeenCalledTimes(1);
    expect(speak).not.toHaveBeenCalled();
    expect(store.confirmedVoiceQuestion()?.id).toBe(previous.id);

    const other = await call(app, utterance(20, 'Запусти моего агента', { newSession: true }));
    expect(other.json.payload.pronounceText).toContain('Прежний вопрос?');
    const launch = await call(app, cloudLaunch(21));
    expect(launch.json.payload).toMatchObject({ pronounceText: expect.stringMatching(/Какой фрукт\?.*Виноград/), auto_listening: true });
    expect(service.saluteQuestionForEvent(station.deviceId, Date.now() + 1)?.id).toBe(question.id);
    const response = utterance(22, 'виноград');
    await call(app, { ...response, payload: { ...response.payload, device: cloudLaunch(21).payload.device } });
    expect(store.get(question.id)?.answer).toBe('виноград');
    expect(store.get(previous.id)?.status).toBe('pending');
  } finally {
    if (providers === undefined) delete process.env.VOICE_PROVIDERS;
    else process.env.VOICE_PROVIDERS = providers;
    db.close();
  }
});

it('озвучивает вопрос при пропавшем вебхуке и не читает его повторно при позднем запуске', async () => {
  const { db, store, service, station, speak, openQuestionSkill, app } = autoOpenFixture();
  const providers = process.env.VOICE_PROVIDERS;
  process.env.VOICE_PROVIDERS = 'salute';
  jest.useFakeTimers({ doNotFake: ['Date'] });
  try {
    const question = service.create({ client: 'test', channel: 'voice', question: 'Какой фрукт?', station: station.deviceId });
    service.speakHead(undefined, undefined, question.id);
    await jest.advanceTimersByTimeAsync(4_999);
    expect(openQuestionSkill).toHaveBeenCalledTimes(1);
    expect(speak).not.toHaveBeenCalled();
    expect(store.confirmedVoiceQuestion()).toBeNull();
    await jest.advanceTimersByTimeAsync(1);
    expect(speak).toHaveBeenCalledTimes(1);
    expect(store.confirmedVoiceQuestion()?.id).toBe(question.id);
    jest.useRealTimers();

    const launch = await call(app, cloudLaunch(31));
    expect(launch.json.payload).toMatchObject({ pronounceText: 'Слушаю.', auto_listening: true });
    const response = utterance(32, 'виноград');
    await call(app, { ...response, payload: { ...response.payload, device: cloudLaunch(31).payload.device } });
    expect(store.get(question.id)?.answer).toBe('виноград');
  } finally {
    jest.useRealTimers();
    if (providers === undefined) delete process.env.VOICE_PROVIDERS;
    else process.env.VOICE_PROVIDERS = providers;
    db.close();
  }
});

it.each([
  { text: 'виноград', newSession: true, expected: 'виноград' },
  { text: 'Джой, виноград', newSession: false, expected: 'виноград' },
  { text: 'Джой любит виноград', newSession: true, expected: 'Джой любит виноград' },
])('принимает первую реплику «$text» после резервной озвучки', async ({ text, newSession, expected }) => {
  const { db, store, service, station, speak, app } = autoOpenFixture();
  const providers = process.env.VOICE_PROVIDERS;
  process.env.VOICE_PROVIDERS = 'salute';
  jest.useFakeTimers({ doNotFake: ['Date'] });
  try {
    const older = service.create({ client: 'test', channel: 'voice', question: 'Другой вопрос?' });
    const question = service.create({ client: 'test', channel: 'voice', question: 'Какой фрукт?', station: station.deviceId });
    service.speakHead(undefined, undefined, question.id);
    await jest.advanceTimersByTimeAsync(5_000);
    expect(speak).toHaveBeenCalledTimes(1);
    expect(service.saluteQuestionForEvent(station.deviceId, Date.now() + 1)?.id).toBe(question.id);
    jest.useRealTimers();

    const response = utterance(41, text, { newSession });
    const other = { ...response, payload: { ...response.payload, device: { surface: 'SBERBOOM_MINI', deviceId: 'other' } } };
    await call(app, other);
    expect(store.get(question.id)?.status).toBe('pending');

    const launch = cloudLaunch(42);
    const answer = await call(app, { ...response, messageId: 42, payload: { ...response.payload, device: launch.payload.device } });
    expect(answer.json.payload.pronounceText).toMatch(/^Ответ принят\./);
    expect(answer.json.payload.pronounceText).not.toContain('Какой фрукт?');
    expect(store.get(question.id)?.answer).toBe(expected);
    expect(store.get(older.id)?.status).toBe('pending');

    const delayed = await call(app, cloudLaunch(43));
    expect(delayed.json.payload.pronounceText).not.toContain('Другой вопрос?');
    expect(store.get(older.id)?.status).toBe('pending');
  } finally {
    jest.useRealTimers();
    if (providers === undefined) delete process.env.VOICE_PROVIDERS;
    else process.env.VOICE_PROVIDERS = providers;
    db.close();
  }
});

it('читает первый вопрос, принимает вариант и не закрывает следующий при повторе сообщения', async () => {
  const { db, app, store, service } = fixture();
  try {
    const next = service.create({ client: 'beta', channel: 'voice', question: 'Когда?' });
    const first = service.create({ client: 'alpha', channel: 'voice', question: 'Какой фрукт?', options: ['Персик', 'Яблоко'] });
    const start = await call(app, utterance(1, 'Ответь агенту', { newSession: true }));
    expect(start).toMatchObject({ status: 200, json: { messageId: 1, sessionId: 'connection-1', messageName: 'ANSWER_TO_USER', payload: { finished: false, pronounceTextType: 'application/text' } } });
    expect(start.json.payload.pronounceText).toMatch(/Какой фрукт\?.*Яблоко/);

    await call(app, utterance(11, 'первый', { device: 'another-speaker' }));
    expect(store.get(first.id)?.status).toBe('pending');

    const answer = utterance(2, 'второй вариант');
    const result = await call(app, answer);
    expect(result.json.payload.pronounceText).toMatch(/^Ответ принят\./);
    expect(store.get(first.id)?.answer).toBe('Яблоко');
    expect(result.json.payload.pronounceText).toContain('Когда?');
    await call(app, answer);
    expect(store.get(next.id)?.status).toBe('pending');
  } finally {
    db.close();
  }
});

it('не переносит устаревший ответ на следующий вопрос после ответа в Telegram', async () => {
  const { db, app, store, service } = fixture();
  try {
    const next = service.create({ client: 'beta', channel: 'voice', question: 'Второй?' });
    const first = service.create({ client: 'alpha', channel: 'voice', question: 'Первый?' });
    store.update(first.id, { telegramMessageId: 321 });
    await call(app, utterance(1, 'Ответь агенту', { newSession: true }));
    service.handleReply(321, 'ответ Telegram');

    const result = await call(app, utterance(2, 'да'));
    expect(result.json.payload.pronounceText).toContain('уже закрыт');
    expect(store.get(first.id)?.answer).toBe('ответ Telegram');
    expect(store.get(next.id)?.status).toBe('pending');
  } finally {
    db.close();
  }
});

it('сохраняет защиту от повторного сообщения после перезапуска роутера', async () => {
  const { db, app, store, service } = fixture();
  try {
    const next = service.create({ client: 'beta', channel: 'voice', question: 'Второй?' });
    const first = service.create({ client: 'alpha', channel: 'voice', question: 'Первый?' });
    await call(app, utterance(1, 'Ответь агенту', { newSession: true }));
    const answer = utterance(2, 'да');
    await call(app, answer);
    expect(store.get(first.id)?.answer).toBe('да');

    const restarted = express();
    restarted.use(express.json(), createSaluteSkillRouter({ store, service }, baseOptions, db));
    await call(restarted, utterance(3, 'Ответь агенту', { newSession: true }));
    const replay = await call(restarted, answer);
    expect(replay.json.payload.pronounceText).toBe('Сообщение уже обработано.');
    expect(store.get(next.id)?.status).toBe('pending');
  } finally {
    db.close();
  }
});

it('не принимает ответ на прежнюю попытку того же вопроса', async () => {
  const { db, app, store, service } = fixture();
  try {
    const question = service.create({ client: 'alpha', channel: 'voice', alsoTelegram: false, question: 'Повтор?' });
    await call(app, utterance(1, 'Ответь агенту', { newSession: true }));
    service.answerVoiceHead('первый ответ');
    const retried = service.retry(question.id);
    const answer = await call(app, utterance(2, 'запоздавший ответ'));
    expect(answer.json.payload.pronounceText).toContain('уже закрыт');
    expect(store.get(question.id)?.status).toBe('pending');
    const repeat = await call(app, utterance(3, 'повтори'));
    expect(repeat.json.payload.pronounceText).toContain('Повтор?');
    await call(app, utterance(4, 'новый ответ'));
    expect((await retried).answer).toBe('новый ответ');
  } finally {
    db.close();
  }
});

it('проверяет путь, проект и подтверждённого пользователя до чтения очереди', async () => {
  const { db, app, service } = fixture();
  try {
    service.create({ client: 'alpha', channel: 'voice', question: 'Закрытый вопрос?' });
    expect((await call(app, utterance(1, '', { newSession: true }), 'wrong')).status).toBe(403);
    expect((await call(app, utterance(1, '', { project: 'foreign', newSession: true }))).status).toBe(403);
    const foreign = await call(app, utterance(1, '', { owner: 'foreign', newSession: true }));
    expect(foreign.json.payload.pronounceText).toContain('только владельцу');
    expect(foreign.json.payload.pronounceText).not.toContain('Закрытый вопрос');
  } finally {
    db.close();
  }
});

describe('SALUTE_SKILL_ACCESS=project', () => {
  beforeEach(() => {
    jest.replaceProperty(process, 'env', {
      ...process.env,
      VOICE_PROVIDERS: 'salute',
      SALUTE_SKILL_SECRET: baseOptions.secret,
      SALUTE_SKILL_PROJECT_ID: baseOptions.projectId,
      SALUTE_SKILL_ACCESS: 'project',
      SALUTE_SKILL_ALLOWED_USERS: '',
      SALUTE_SKILL_ENROLLMENT_CODE: '',
    });
  });

  afterEach(() => jest.restoreAllMocks());

  function projectFixture() {
    const { db, store, service } = askFixture();
    const buildApp = () => createServer(
      { db } as Parameters<typeof createServer>[0], {} as Parameters<typeof createServer>[1], { store, service },
    );
    return { db, store, service, app: buildApp(), buildApp };
  }

  it('принимает защищённый Graph без sub и продолжает диалог, если sub появится', async () => {
    const { db, app, store, service } = projectFixture();
    const graph = (event: unknown, token = 'secret') => call(app, {
      graph_payload: encodeURIComponent(JSON.stringify(event)),
    }, '', `Bearer ${token}`);
    try {
      const question = service.create({ client: 'agent', channel: 'voice', question: 'Какой фрукт?', options: ['Персик', 'Яблоко'] });
      const uuid = { userChannel: 'B2C', userId: 173 };
      const event = { ...utterance(1, 'Агент', { newSession: true }), uuid };
      expect((await graph(event, 'wrong')).status).toBe(403);
      expect((await graph({ ...utterance(1, 'Агент', { project: 'foreign' }), uuid })).status).toBe(403);
      expect((await graph({ ...event, uuid: { ...uuid, userId: '' } })).status).toBe(400);
      const start = await graph(event);
      expect(start).toMatchObject({ status: 200, json: { uuid, payload: { finished: false } } });
      expect(start.json.uuid).not.toHaveProperty('sub');
      expect(start.json.payload.pronounceText).toContain('Какой фрукт?');

      const answer = await graph({ ...utterance(2, 'вариант два'), uuid: { ...uuid, sub: 'unenrolled' } });
      expect(answer.json.payload.pronounceText).toBe('Ответ принят.');
      expect(store.get(question.id)?.answer).toBe('Яблоко');
    } finally { db.close(); }
  });

  it('изолирует ответы и сброс диалога по пользователю и устройству, сохраняя защиту от повтора', async () => {
    const { db, app, store, service, buildApp } = projectFixture();
    const event = (id: number, text: string, userId = 'visitor', device = 'speaker') => ({
      ...utterance(id, text, { device }), uuid: { userChannel: 'B2C', userId },
    });
    try {
      const next = service.create({ client: 'beta', channel: 'voice', question: 'Когда?' });
      const first = service.create({ client: 'alpha', channel: 'voice', question: 'Какой цвет?' });
      expect((await call(app, { ...event(1, ''), messageName: 'RUN_APP' })).json.payload.pronounceText).toContain('Какой цвет?');
      for (const [id, user, device] of [[2, 'other', 'speaker'], [4, 'visitor', 'other-speaker']] as const) {
        expect((await call(app, event(id, 'чужой ответ', user, device))).json.payload.pronounceText).toContain('Какой цвет?');
        expect(store.get(first.id)?.status).toBe('pending');
        expect((await call(app, { ...event(id + 1, '', user, device), messageName: 'CLOSE_APP' })).status).toBe(204);
      }

      const answer = event(6, 'синий');
      expect((await call(app, answer)).json.payload.pronounceText).toContain('Ответ принят.');
      expect(store.get(first.id)?.answer).toBe('синий');

      const close = { ...event(7, ''), messageName: 'CLOSE_APP' };
      expect((await call(app, close)).status).toBe(204);
      expect((await call(app, event(8, 'запоздавший ответ'))).json.payload.pronounceText).toContain('Когда?');
      expect(store.get(next.id)?.status).toBe('pending');

      const restarted = buildApp();
      expect((await call(restarted, { ...event(9, ''), messageName: 'RUN_APP' })).json.payload.pronounceText).toContain('Когда?');
      expect((await call(restarted, answer)).json.payload.pronounceText).toBe('Сообщение уже обработано.');
      expect((await call(restarted, close)).status).toBe(204);
      expect(store.get(next.id)?.status).toBe('pending');
      await call(restarted, event(10, 'завтра'));
      expect(store.get(next.id)?.answer).toBe('завтра');
    } finally { db.close(); }
  });

  it('сохраняет приоритет настроенного списка uuid.sub', async () => {
    process.env.SALUTE_SKILL_ALLOWED_USERS = ' owner, other ';
    const { db, app, service } = projectFixture();
    try {
      service.create({ client: 'agent', channel: 'voice', question: 'Закрытый вопрос?' });
      const launch = utterance(1, 'Агент', { owner: 'visitor', newSession: true });
      expect((await call(app, launch)).json.payload.pronounceText).toContain('только владельцу');
      const { userChannel, userId } = launch.uuid;
      expect((await call(app, { ...launch, uuid: { userChannel, userId } })).json.payload.pronounceText).toContain('только владельцу');
      expect((await call(app, utterance(2, 'Агент', { owner: 'other', newSession: true }))).json.payload.pronounceText).toContain('Закрытый вопрос?');
    } finally { db.close(); }
  });

  it('принимает запросы в режиме проекта после привязки владельца без изменения привязки', async () => {
    process.env.SALUTE_SKILL_ACCESS = 'owner';
    process.env.SALUTE_SKILL_ENROLLMENT_CODE = '82001547';
    process.env.SALUTE_SKILL_ENROLLMENT_EXPIRES_AT = String(Date.now() + 60_000);
    const { db, app, service, store, buildApp } = projectFixture();
    try {
      const question = service.create({ client: 'agent', channel: 'voice', question: 'Какой фрукт?' });
      const enrollment = 'Привязать владельца 82001547';
      expect((await call(app, utterance(1, enrollment))).json.payload.pronounceText).toBe('Владелец привязан.');

      process.env.SALUTE_SKILL_ACCESS = 'project';
      const projectApp = buildApp();
      expect((await call(projectApp, utterance(2, 'Агент', { owner: 'visitor', newSession: true }))).json.payload.pronounceText).toContain('Какой фрукт?');
      expect((await call(projectApp, utterance(3, enrollment, { owner: 'visitor' }))).json.payload.pronounceText).toBe('Привязка владельца не требуется.');
      expect(store.get(question.id)?.status).toBe('pending');

      delete process.env.SALUTE_SKILL_ACCESS;
      const ownerApp = buildApp();
      expect((await call(ownerApp, utterance(4, 'Агент', { owner: 'visitor', newSession: true }))).json.payload.pronounceText).toContain('только владельцу');
      expect((await call(ownerApp, utterance(5, 'Агент', { newSession: true }))).json.payload.pronounceText).toContain('Какой фрукт?');
    } finally { db.close(); }
  });
});

it('привязывает владельца только после команды с одноразовым кодом', async () => {
  const options = { ...baseOptions, allowedUsers: [], enrollment: { code: '82001547', expiresAt: Date.now() + 60_000 } };
  const { db, app, service } = fixture(options);
  try {
    service.create({ client: 'alpha', channel: 'voice', question: 'Закрытый вопрос?' });
    const before = await call(app, utterance(1, 'Ответь агенту', { newSession: true }));
    expect(before.json.payload.pronounceText).toContain('только владельцу');
    const wrong = await call(app, utterance(2, 'Привязать владельца 72501547'));
    expect(wrong.json.payload.pronounceText).toContain('только владельцу');
    const enrollment = await call(app, utterance(3, 'Привязать владельца 82001547'));
    expect(enrollment.json.payload.pronounceText).toBe('Владелец привязан.');
    const replay = await call(app, utterance(4, 'Привязать владельца 82001547', { owner: 'foreign' }));
    expect(replay.json.payload.pronounceText).toContain('только владельцу');
    const after = await call(app, utterance(5, 'Ответь агенту', { newSession: true }));
    expect(after.json.payload.pronounceText).toContain('Закрытый вопрос');
  } finally {
    db.close();
  }
});

it('при первом запуске на колонке предлагает произнести код и принимает цифры словами', async () => {
  const { db, app } = fixture({ ...baseOptions, allowedUsers: [], enrollment: {
    code: '82001547', expiresAt: Date.now() + 60_000,
  } });
  try {
    const start = await call(app, utterance(1, 'Ответь агенту', { newSession: true }));
    expect(start.json.payload).toMatchObject({ finished: false, auto_listening: true });
    expect(start.json.payload.pronounceText).toContain('восемь цифр');
    const enrolled = await call(app, utterance(2, 'Привязать владельца восемь два ноль ноль один пять четыре семь'));
    expect(enrolled.json.payload.pronounceText).toBe('Владелец привязан.');
  } finally {
    db.close();
  }
});

it('передаёт свободный текст в первой адресной реплике без списка вариантов', async () => {
  const { db, app, store, service } = fixture();
  try {
    const question = service.create({ client: 'agent', channel: 'voice', question: 'Что сделать?' });
    const direct = utterance(1, 'Джой, ответь агенту оставь черновик и проверь сборку', { newSession: true });
    const result = await call(app, direct);
    expect(result.json.payload).toMatchObject({ finished: true, auto_listening: false });
    expect(store.get(question.id)?.answer).toBe('оставь черновик и проверь сборку');
  } finally {
    db.close();
  }
});

it.each(['ответь агенту', 'ответь моему агенту'])('принимает свободный ответ «Джой, %s черный цвет»', async (command) => {
  const { db, app, store, service } = fixture();
  try {
    const next = service.create({ client: 'agent', channel: 'voice', question: 'Когда?' });
    const selected = service.create({ client: 'agent', channel: 'voice', question: 'Какой цвет?', options: ['белый', 'синий'] });
    const direct = utterance(1, `Джой, ${command} черный цвет`, { newSession: true });
    const result = await call(app, direct);
    expect(result.json.payload.pronounceText).toContain('Ответ принят.');
    expect(store.get(selected.id)?.answer).toBe('черный цвет');
    await call(app, direct);
    expect(store.get(next.id)?.status).toBe('pending');
  } finally { db.close(); }
});

it('принимает вариант в прямом обращении к Джой и защищает следующий вопрос от повтора', async () => {
  const { db, app, store, service } = fixture();
  try {
    const next = service.create({ client: 'agent', channel: 'voice', question: 'Когда?' });
    const first = service.create({ client: 'agent', channel: 'voice', question: 'Выбери фрукт', options: ['Персик', 'Яблоко'] });
    const direct = utterance(1, 'Джой, ответь агенту вариант 1', { newSession: true });
    await call(app, direct);
    expect(store.get(first.id)?.answer).toBe('Персик');
    await call(app, direct);
    expect(store.get(next.id)?.status).toBe('pending');
  } finally {
    db.close();
  }
});

it('привязывает последовательность реплик по deviceId реальной SberBoom Mini', async () => {
  const { db, app, store, service } = fixture();
  try {
    const first = service.create({ client: 'agent', channel: 'voice', question: 'Первый?' });
    const onMini = (id: number, text: string, newSession = false) => {
      const event = utterance(id, text, { newSession });
      return { ...event, payload: {
        ...event.payload, device: { surface: 'SBERBOOM_MINI', deviceId: 'joy-device' },
      } };
    };
    await call(app, onMini(1, 'Ответь агенту', true));
    const answer = await call(app, onMini(2, 'Проверка Джой'));
    expect(answer.json.payload.pronounceText).toBe('Ответ принят.');
    expect(store.get(first.id)?.answer).toBe('Проверка Джой');
  } finally {
    db.close();
  }
});

it.each(['ответь', 'скажи', 'передай'])('передаёт текст после «%s моему агенту»', async (verb) => {
  const { db, app, store, service } = fixture();
  try {
    const question = service.create({ client: 'agent', channel: 'voice', question: 'Что сделать?' });
    await call(app, utterance(1, `Джой, ${verb} моему агенту: Привет, проверь сборку!`, { newSession: true }));
    expect(store.get(question.id)?.answer).toBe('Привет, проверь сборку');
  } finally { db.close(); }
});

it('открывает навык по новой фразе запуска', async () => {
  const { db, app, service } = fixture();
  try {
    service.create({ client: 'agent', channel: 'voice', question: 'Что сделать?' });
    const result = await call(app, utterance(1, 'Джой, запусти моего агента', { newSession: true }));
    expect(result.json.payload.pronounceText).toContain('Что сделать?');
  } finally { db.close(); }
});

it.each(['Агент', 'Мой агент'])('передаёт имя «%s», когда его явно продиктовали как ответ', async (answer) => {
  const { db, app, store, service } = fixture();
  try {
    const question = service.create({ client: 'agent', channel: 'voice', question: 'Как назвать проект?' });
    await call(app, utterance(1, `Джой, передай моему агенту ${answer}`, { newSession: true }));
    expect(store.get(question.id)?.answer).toBe(answer);
  } finally { db.close(); }
});

it.each([
  'Агент',
  'Агента',
  'Мой агент',
  'Моего агента',
  'Ответь агенту',
  'Джой, запусти Агента',
  'Салют, открой навык Мой агент',
])('открывает очередь и предлагает привязку по алиасу «%s»', async (alias) => {
  const options = { ...baseOptions, allowedUsers: [], enrollment: { code: '82001547', expiresAt: Date.now() + 60_000 } };
  const unknown = fixture(options);
  try {
    const result = await call(unknown.app, utterance(1, alias, { newSession: true }));
    expect(result.json.payload).toMatchObject({ finished: false, auto_listening: true });
    expect(result.json.payload.pronounceText).toContain('восемь цифр');
  } finally { unknown.db.close(); }
  const known = fixture();
  try {
    const question = known.service.create({ client: 'agent', channel: 'voice', question: 'Что сделать?' });
    const result = await call(known.app, utterance(1, alias, { newSession: true }));
    expect(result.json.payload.pronounceText).toContain('Что сделать?');
    expect(known.store.get(question.id)?.status).toBe('pending');
  } finally { known.db.close(); }
});

it('принимает код привязки из asr_normalized_message', async () => {
  const { db, app } = fixture({ ...baseOptions, allowedUsers: [], enrollment: { code: '82001547', expiresAt: Date.now() + 60_000 } });
  try {
    const request = utterance(1, 'неразборчиво');
    Object.assign(request.payload.message, { asr_normalized_message: 'Привязать владельца восемь два ноль ноль один пять четыре семь' });
    expect((await call(app, request)).json.payload.pronounceText).toBe('Владелец привязан.');
  } finally { db.close(); }
});

it('открывает очередь по RUN_APP без message', async () => {
  const { db, app, service } = fixture();
  try {
    service.create({ client: 'agent', channel: 'voice', question: 'Что сделать?' });
    const request = utterance(1, '');
    const { message, ...payload } = request.payload;
    const result = await call(app, { ...request, messageName: 'RUN_APP', payload });
    expect(result.json.payload.pronounceText).toContain('Что сделать?');
  } finally { db.close(); }
});

it.each([
  'Джой, Какие вопросы в очереди?',
  'Джой очередь вопросов',
  'Очередь вопросов',
  'Джой, запусти моего агента, какие вопросы в очереди?',
])('читает всю очередь по входной реплике «%s»', async (text) => {
  const { db, app, store, service } = fixture();
  try {
    const first = service.create({ client: 'alpha', channel: 'voice', question: 'Проверить сборку?', options: ['Сейчас', 'Позже'] });
    const next = service.create({ client: 'beta', channel: 'voice', question: 'Обновить зависимости?' });
    const result = await call(app, utterance(1, text, { newSession: true }));
    expect(result.json.payload.pronounceText).toBe('Вопрос 1: Проверить сборку? Вариант 1: Сейчас, вариант 2: Позже. Вопрос 2: Обновить зависимости?');
    expect(store.get(first.id)?.status).toBe('pending');
    expect(store.get(next.id)?.status).toBe('pending');
  } finally { db.close(); }
});

it.each(['Джой, вопрос второй', 'Салют, вопрос 2', 'Джой, передай моему агенту вопрос два'])('читает по номеру «%s» без записи ответа', async (text) => {
  const { db, app, store, service } = fixture();
  try {
    const first = service.create({ client: 'alpha', channel: 'voice', question: 'Проверить сборку?' });
    const next = service.create({ client: 'beta', channel: 'voice', question: 'Обновить зависимости?', options: ['Да', 'Нет'] });
    const result = await call(app, utterance(1, text, { newSession: true }));
    expect(result.json.payload.pronounceText).toBe('Вопрос 2: Обновить зависимости? Вариант 1: Да, вариант 2: Нет.');
    expect(store.get(first.id)?.status).toBe('pending');
    expect(store.get(next.id)?.status).toBe('pending');
    await call(app, utterance(2, 'вариант два'));
    expect(store.get(next.id)?.answer).toBe('Нет');
    expect(store.get(first.id)?.status).toBe('pending');
  } finally { db.close(); }
});

it.each([
  ['ответ второй', 2], ['вариант два', 2], ['ответ два', 2], ['вариант второй', 2],
  ['ответ первый', 1], ['вариант три', 3], ['ответ четвёртый', 4], ['вариант пять', 5],
  ['ответ 6', 6], ['вариант седьмой', 7], ['ответ восемь', 8], ['вариант 9', 9],
  ['ответ десятый', 10], ['вариант десять', 10], ['ответ 10', 10], ['10', 10],
] as const)('принимает «%s» как вариант %d', async (text, index) => {
  const { db, app, store, service } = fixture();
  try {
    const options = Array.from({ length: 10 }, (_, i) => `Пункт ${i + 1}`);
    const question = service.create({ client: 'agent', channel: 'voice', question: 'Что выбрать?', options });
    const start = await call(app, utterance(1, 'Джой, запусти моего агента', { newSession: true }));
    expect(start.json.payload.pronounceText).toContain('вариант 10: Пункт 10');
    const result = await call(app, utterance(2, text));
    expect(store.get(question.id)?.answer).toBe(options[index - 1]);
    expect(result.json.payload.pronounceText).toMatch(/^Ответ принят\./);
  } finally { db.close(); }
});

it('в прямом обращении принимает десятый вариант и подтверждает ответ', async () => {
  const { db, app, store, service } = fixture();
  try {
    const options = Array.from({ length: 10 }, (_, i) => `Пункт ${i + 1}`);
    const question = service.create({ client: 'agent', channel: 'voice', question: 'Что выбрать?', options });
    const result = await call(app, utterance(1, 'Джой, передай моему агенту ответ десять', { newSession: true }));
    expect(store.get(question.id)?.answer).toBe(options[9]);
    expect(result.json.payload).toMatchObject({ pronounceText: 'Ответ принят.', finished: true });
  } finally { db.close(); }
});

it('после ответа сразу читает следующий вопрос и принимает ответ на него', async () => {
  const { db, app, store, service } = fixture();
  try {
    const next = service.create({ client: 'b', channel: 'voice', question: 'Второй?' });
    const first = service.create({ client: 'a', channel: 'voice', question: 'Первый?' });
    await call(app, utterance(1, 'Запусти моего агента', { newSession: true }));
    const result = await call(app, utterance(2, 'да'));
    expect(result.json.payload.pronounceText).toBe('Ответ принят. Осталось 1 вопрос, вопрос 1: Второй?');
    await call(app, utterance(3, 'нет'));
    expect(store.get(first.id)?.answer).toBe('да');
    expect(store.get(next.id)?.answer).toBe('нет');
  } finally { db.close(); }
});

it('после прямого ответа продолжает диалог со следующим вопросом', async () => {
  const { db, app, store, service } = fixture();
  try {
    const next = service.create({ client: 'b', channel: 'voice', question: 'Второй?' });
    const first = service.create({ client: 'a', channel: 'voice', question: 'Первый?' });
    const result = await call(app, utterance(1, 'Джой, передай моему агенту да', { newSession: true }));
    expect(result.json.payload).toMatchObject({ pronounceText: 'Ответ принят. Осталось 1 вопрос, вопрос 1: Второй?', finished: false });
    await call(app, utterance(2, 'нет'));
    expect(store.get(first.id)?.answer).toBe('да');
    expect(store.get(next.id)?.answer).toBe('нет');
  } finally { db.close(); }
});

it.each(['Джой, следующий вопрос', 'Салют, следующий вопрос'])('повторяет текущий вопрос по команде «%s»', async (text) => {
  const { db, app, store, service } = fixture();
  try {
    const question = service.create({ client: 'agent', channel: 'voice', question: 'Какой цвет?', options: ['Красный', 'Синий'] });
    await call(app, utterance(1, 'Запусти моего агента', { newSession: true }));
    const result = await call(app, utterance(2, text));
    expect(result.json.payload.pronounceText).toContain('Какой цвет? Вариант 1: Красный, вариант 2: Синий');
    expect(store.get(question.id)?.status).toBe('pending');
  } finally { db.close(); }
});

it('сохраняет Джой в произвольном ответе', async () => {
  const { db, app, store, service } = fixture();
  try {
    const question = service.create({ client: 'agent', channel: 'voice', question: 'Кто это?' });
    await call(app, utterance(1, 'Запусти моего агента', { newSession: true }));
    const result = await call(app, utterance(2, 'Джой умеет отвечать'));
    expect(store.get(question.id)?.answer).toBe('Джой умеет отвечать');
    expect(result.json.payload.pronounceText).toBe('Ответ принят.');
  } finally { db.close(); }
});

it.each(['пропуск вопроса', 'пропусти вопрос'])('пропускает прочитанный вопрос по команде «%s»', async (text) => {
  const { db, app, store, service } = fixture();
  try {
    const next = service.create({ client: 'b', channel: 'voice', question: 'Второй?' });
    const first = service.create({ client: 'a', channel: 'voice', question: 'Первый?' });
    await call(app, utterance(1, 'Ответь агенту', { newSession: true }));
    const result = await call(app, utterance(2, text));
    expect(result.json.payload.pronounceText).toBe('Вопрос пропущен. Осталось 1 вопрос, вопрос 1: Второй?');
    expect(store.get(first.id)?.status).toBe('skipped');
    expect(store.get(next.id)?.status).toBe('pending');
  } finally { db.close(); }
});

it('принимает Bearer на базовом маршруте и сохраняет проверки проекта и повтора', async () => {
  const { db, app, store, service } = fixture();
  try {
    const next = service.create({ client: 'agent', channel: 'voice', question: 'Когда?' });
    const question = service.create({ client: 'agent', channel: 'voice', question: 'Какой цвет?' });
    const event = utterance(1, 'черный цвет', { newSession: true });
    Object.assign(event.payload, { intent: 'run_app' });
    expect((await call(app, event, '')).status).toBe(403);
    expect((await call(app, event, '', 'Bearer wrong')).status).toBe(403);
    expect((await call(app, event, 'wrong', 'Bearer secret')).status).toBe(403);
    expect((await call(app, utterance(2, '', { project: 'foreign' }), '', 'Bearer secret')).status).toBe(403);
    expect((await call(app, event, '', 'Bearer secret')).status).toBe(200);
    expect(store.get(question.id)?.answer).toBe('черный цвет');
    expect((await call(app, event, '', 'Bearer secret')).json.payload.pronounceText).toBe('Сообщение уже обработано.');
    expect(store.get(next.id)?.status).toBe('pending');
  } finally { db.close(); }
});

it('принимает Graph-конверт только после Bearer и защищает его от повтора', async () => {
  const { db, app, store, service } = fixture();
  try {
    const next = service.create({ client: 'agent', channel: 'voice', question: 'Когда?' });
    const question = service.create({ client: 'agent', channel: 'voice', question: 'Какой цвет?' });
    const event = utterance(71, 'черный "цвет"', { newSession: true });
    Object.assign(event.payload, { intent: 'run_app' });
    const wrapped = { graph_payload: encodeURIComponent(JSON.stringify(event)) };
    expect((await call(app, { graph_payload: '%' }, '', 'Bearer wrong')).status).toBe(403);
    expect((await call(app, { graph_payload: '%' }, '', 'Bearer secret')).status).toBe(400);
    expect((await call(app, { graph_payload: 1 }, '', 'Bearer secret')).status).toBe(400);
    expect((await call(app, { graph_payload: encodeURIComponent(JSON.stringify(utterance(72, '', { project: 'foreign' }))) }, '', 'Bearer secret')).status).toBe(403);
    const foreign = await call(app, { graph_payload: encodeURIComponent(JSON.stringify(utterance(73, '', { owner: 'foreign' }))) }, '', 'Bearer secret');
    expect(foreign.json.payload.pronounceText).toContain('только владельцу');
    expect((await call(app, { graph_payload: encodeURIComponent('[]') }, '', 'Bearer secret')).status).toBe(400);
    expect((await call(app, { graph_payload: encodeURIComponent('{') }, '', 'Bearer secret')).status).toBe(400);
    expect((await call(app, wrapped)).status).toBe(403);
    expect((await call(app, wrapped, '', 'Bearer secret')).status).toBe(200);
    expect(store.get(question.id)?.answer).toBe('черный "цвет"');
    expect((await call(app, wrapped, '', 'Bearer secret')).json.payload.pronounceText).toBe('Сообщение уже обработано.');
    expect(store.get(next.id)?.status).toBe('pending');
  } finally { db.close(); }
});

it('сохраняет большой идентификатор Graph как строку и различает соседние идентификаторы', async () => {
  const { db, app, service, store } = fixture();
  try {
    const first = service.create({ client: 'agent', channel: 'voice', question: 'Какой цвет?' });
    const event = utterance(81, 'черный цвет', { newSession: true });
    Object.assign(event.payload, { intent: 'run_app' });
    const withId = (messageId: string) => ({ ...event, messageId });
    const viaGraph = (messageId: string) => call(app, {
      graph_payload: encodeURIComponent(JSON.stringify(withId(messageId))),
    }, '', 'Bearer secret');

    expect((await call(app, withId('9007199254740992'))).status).toBe(400);
    expect((await call(app, withId('9007199254740992'), '', 'Bearer secret')).status).toBe(400);
    expect(await viaGraph('9007199254740992')).toMatchObject({
      status: 200, json: { messageId: '9007199254740992' },
    });
    expect(store.get(first.id)?.answer).toBe('черный цвет');

    const second = service.create({ client: 'agent', channel: 'voice', question: 'Какой вариант?' });
    expect((await viaGraph('9007199254740992')).json.payload.pronounceText).toBe('Сообщение уже обработано.');
    expect(store.get(second.id)?.status).toBe('pending');
    expect((await viaGraph('9007199254740993')).status).toBe(200);
    expect(store.get(second.id)?.answer).toBe('черный цвет');
  } finally { db.close(); }
});
