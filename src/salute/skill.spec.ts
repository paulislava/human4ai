import Database from 'better-sqlite3';
import express from 'express';
import { AskService, AskStore } from '../asks';
import type { TelegramClient } from '../telegram';
import { createSaluteSkillRouter, SaluteSkillOptions } from './skill';

const baseOptions = { secret: 'secret', projectId: 'project', allowedUsers: ['owner'] };

function fixture(options: SaluteSkillOptions = baseOptions) {
  const db = new Database(':memory:');
  const store = new AskStore(db);
  const service = new AskService(store, {} as TelegramClient, 10_000);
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

async function call(app: express.Express, payload: unknown, secret = baseOptions.secret) {
  const server = app.listen(0, '127.0.0.1');
  try {
    await new Promise<void>((resolve) => server.once('listening', resolve));
    const address = server.address() as { port: number };
    const response = await fetch('http://127.0.0.1:' + address.port + '/salute/skill/' + secret, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    });
    return { status: response.status, json: await response.json().catch(() => undefined) };
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

it('читает первый вопрос, принимает вариант и не закрывает следующий при повторе сообщения', async () => {
  const { db, app, store, service } = fixture();
  try {
    const first = service.create({ client: 'alpha', channel: 'voice', question: 'Какой фрукт?', options: ['Персик', 'Яблоко'] });
    const next = service.create({ client: 'beta', channel: 'voice', question: 'Когда?' });
    const start = await call(app, utterance(1, 'Ответь агенту', { newSession: true }));
    expect(start).toMatchObject({ status: 200, json: { messageId: 1, sessionId: 'connection-1', messageName: 'ANSWER_TO_USER', payload: { finished: false, pronounceTextType: 'application/text' } } });
    expect(start.json.payload.pronounceText).toMatch(/Какой фрукт\?.*Яблоко/);

    await call(app, utterance(11, 'первый', { device: 'another-speaker' }));
    expect(store.get(first.id)?.status).toBe('pending');

    const answer = utterance(2, 'второй вариант');
    const result = await call(app, answer);
    expect(result.json.payload.pronounceText).toContain('Передал alpha');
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
    const first = service.create({ client: 'alpha', channel: 'voice', question: 'Первый?' });
    const next = service.create({ client: 'beta', channel: 'voice', question: 'Второй?' });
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
    const first = service.create({ client: 'alpha', channel: 'voice', question: 'Первый?' });
    const next = service.create({ client: 'beta', channel: 'voice', question: 'Второй?' });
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

it('принимает вариант в прямом обращении к Джой и защищает следующий вопрос от повтора', async () => {
  const { db, app, store, service } = fixture();
  try {
    const first = service.create({ client: 'agent', channel: 'voice', question: 'Выбери фрукт', options: ['Персик', 'Яблоко'] });
    const next = service.create({ client: 'agent', channel: 'voice', question: 'Когда?' });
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
    expect(answer.json.payload.pronounceText).toContain('Передал');
    expect(store.get(first.id)?.answer).toBe('Проверка Джой');
  } finally {
    db.close();
  }
});
