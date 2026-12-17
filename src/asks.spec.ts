import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { AskService, AskStore } from './asks';
import { REACTIONS, TelegramClient } from './telegram';
import type { Station } from './voice/stations';
import { VoiceService } from './voice/voice.service';

/** Телеграм подменяем: тесты не должны никуда ходить и никого спрашивать. */
function fakeTelegram() {
  const reactions: Array<{ messageId: number; emoji: string | null }> = [];
  const deleted: number[] = [];
  const edited: Array<{ messageId: number; text: string }> = [];
  let nextMessageId = 100;

  const telegram = {
    isConfigured: () => true,
    createTopic: async () => null,
    closeTopic: async () => undefined,
    sendQuestion: async () => (nextMessageId += 1),
    sendPoll: async () => {
      nextMessageId += 1;
      return { messageId: nextMessageId, pollId: `poll-${nextMessageId}` };
    },
    setReaction: async (messageId: number, emoji: string | null) => {
      reactions.push({ messageId, emoji });
    },
    deleteMessage: async (messageId: number) => {
      deleted.push(messageId);
      return true;
    },
    editMessageText: async (messageId: number, text: string) => {
      edited.push({ messageId, text });
      return true;
    },
  } as unknown as TelegramClient;

  return { telegram, reactions, deleted, edited };
}

function makeService(timeoutMs = 5_000) {
  const store = new AskStore(new Database(':memory:'));
  const { telegram, reactions, deleted, edited } = fakeTelegram();
  return {
    store,
    reactions,
    deleted,
    edited,
    telegram,
    service: new AskService(store, telegram, timeoutMs),
  };
}

/** Ждём микрозадачи: приборка в чате идёт фоном, ответ клиенту её не ждёт. */
const flush = () => new Promise((resolve) => setTimeout(resolve, 10));

describe('порядок голосовых ответов', () => {
  const question = (service: AskService, text: string, timeoutMs?: number) =>
    service.create({ client: 'test', channel: 'voice', question: text, timeoutMs });

  it.each(['answer', 'skip'] as const)('после %s на новый вопрос продолжает со старого после рестарта', (action) => {
    const db = new Database(':memory:');
    const { telegram } = fakeTelegram();
    try {
      const store = new AskStore(db);
      const service = new AskService(store, telegram, 5_000);
      const oldest = question(service, 'Старый?');
      const middle = question(service, 'Средний?');
      const newest = question(service, 'Новый?');
      expect(service.currentVoiceQuestion()?.id).toBe(newest.id);
      expect(service.skipVoiceHead({ id: oldest.id, attempt: 0 })).toBeNull();
      expect(service.answerVoiceHead('прошлый ответ', { id: newest.id, attempt: 1 })).toBeNull();

      const expected = { id: newest.id, attempt: 0 };
      const closed = action === 'skip' ? service.skipVoiceHead(expected) : service.answerVoiceHead('первый ответ', expected);
      expect(closed).toMatchObject({ id: newest.id, status: action === 'skip' ? 'skipped' : 'answered' });

      const restartedStore = new AskStore(db);
      const restarted = new AskService(restartedStore, telegram, 5_000);
      expect(restartedStore.voicePending().map(({ id }) => id)).toEqual([oldest.id, middle.id]);
      expect(restarted.answerVoiceHead('запоздалый ответ', expected)).toBeNull();
      expect(restarted.answerVoiceHead('второй ответ')?.id).toBe(oldest.id);
      expect(restarted.skipVoiceHead()?.id).toBe(middle.id);
      expect(restarted.currentVoiceQuestion()).toBeNull();

      question(restarted, 'В новой очереди первый?');
      const latest = question(restarted, 'В новой очереди последний?');
      expect(restarted.currentVoiceQuestion()?.id).toBe(latest.id);
    } finally {
      db.close();
    }
  });

  it('новый вопрос прерывает разбор очереди, после него снова выбирается самый старый', () => {
    const { store, service } = makeService();
    const oldest = question(service, 'Старый?');
    const middle = question(service, 'Средний?');
    const newest = question(service, 'Новый?');
    expect(service.answerVoiceHead('Первый ответ')?.id).toBe(newest.id);
    expect(service.currentVoiceQuestion()?.id).toBe(oldest.id);

    const arrival = question(service, 'Вопрос поступил во время разбора?');
    expect(store.voicePending().map(({ id }) => id)).toEqual([oldest.id, middle.id, arrival.id]);
    expect(service.currentVoiceQuestion()?.id).toBe(arrival.id);
    expect(service.answerVoiceHead('Запоздалый ответ', { id: oldest.id, attempt: 0 })).toBeNull();
    expect(service.skipVoiceHead()?.id).toBe(arrival.id);
    expect(service.answerVoiceHead('Второй ответ')?.id).toBe(oldest.id);
    expect(service.answerVoiceHead('Третий ответ')?.id).toBe(middle.id);
    expect(service.currentVoiceQuestion()).toBeNull();
  });

  it('сбрасывает порядок после истечения и отмены оставшихся вопросов', () => {
    const { service } = makeService();
    const time = jest.spyOn(Date, 'now').mockReturnValue(100);
    try {
      question(service, 'Истечёт?', 10);
      const cancelled = question(service, 'Отменят?');
      const newest = question(service, 'Сначала я?');
      expect(service.answerVoiceHead('да')?.id).toBe(newest.id);
      service.cancel(cancelled.id);
      time.mockReturnValue(111);
      expect(service.currentVoiceQuestion()).toBeNull();

      question(service, 'Следующий первый?');
      const latest = question(service, 'Следующий последний?');
      expect(service.currentVoiceQuestion()?.id).toBe(latest.id);
    } finally {
      time.mockRestore();
    }
  });

  it('произносит подтверждение и старый вопрос одной репликой и учитывает фактическую доставку', async () => {
    const store = new AskStore(new Database(':memory:'));
    const { telegram } = fakeTelegram();
    const voice = new VoiceService();
    const deviceId = 'salute:test';
    const speak = jest.spyOn(voice, 'speak').mockResolvedValue({ ok: true, detail: 'колонка', provider: 'salute', deviceId });
    const service = new AskService(store, telegram, 5_000, voice);
    const oldest = service.create({ client: 'test', channel: 'voice', question: 'Ранний?', options: ['Да', 'Нет'] });
    question(service, 'Средний?');
    const newest = question(service, 'Самый новый?');
    expect(service.answerVoiceHead('да')?.id).toBe(newest.id);

    service.speakHead('Ответ принят.', { station: deviceId, provider: 'salute' });
    service.speakHead();
    expect(speak).toHaveBeenCalledTimes(1);
    expect(speak).toHaveBeenCalledWith('Ответ принят. Осталось 2 вопроса, вопрос 1: Ранний? Вариант 1: Да, вариант 2: Нет',
      deviceId, true, 'salute', expect.any(Function));
    expect(service.saluteQuestionForEvent(deviceId, Date.now() + 1)).toBeNull();
    await flush();
    expect(service.saluteQuestionForEvent(deviceId, Date.now() + 1)?.id).toBe(oldest.id);
  });

  it('сохраняет все десять вариантов в доставленной реплике с подтверждением и длинным вопросом', async () => {
    const db = new Database(':memory:');
    try {
      const station: Station = {
        deviceId: 'salute:test', host: '', label: 'Колонка', platform: 'sberboom-mini', port: 20000, provider: 'salute',
      };
      const deliver = jest.fn(async (_station: Station, _text: string) => ({ ok: true, detail: 'колонка' }));
      const voice = new VoiceService(undefined, { stations: async () => [station], speak: deliver });
      jest.spyOn(voice, 'stations').mockResolvedValue([station]);
      const { telegram } = fakeTelegram();
      const service = new AskService(new AskStore(db), telegram, 5_000, voice);
      const options = Array.from({ length: 10 }, (_, index) => `Пункт ${index + 1}`);
      service.create({
        client: 'test', channel: 'voice', question: 'Какой из вариантов выбрать для проверки? '.repeat(40), options,
      });
      question(service, 'Новый вопрос?');
      expect(service.answerVoiceHead('да')).not.toBeNull();

      service.speakHead('Ответ принят.', { station: station.deviceId, provider: 'salute' });
      await flush();
      expect(deliver).toHaveBeenCalledTimes(1);
      const text = deliver.mock.calls[0][1];
      expect(text).toMatch(/^Ответ принят\. Осталось 1 вопрос, вопрос 1: Какой из вариантов/);
      expect(Array.from(text.matchAll(/вариант (\d+): (Пункт \d+)/giu), (match) => match.slice(1))).toEqual(
        options.map((option, index) => [String(index + 1), option]),
      );
    } finally {
      db.close();
    }
  });

  it('озвучивает только подтверждение на выбранной колонке для пустой очереди и тихого продолжения', async () => {
    const store = new AskStore(new Database(':memory:'));
    const { telegram } = fakeTelegram();
    const voice = new VoiceService();
    const speak = jest.spyOn(voice, 'speak').mockResolvedValue({ ok: true, detail: 'колонка' });
    const service = new AskService(store, telegram, 5_000, voice);
    const target = { station: 'salute:test', provider: 'salute' } as const;
    const silent = service.create({ client: 'test', channel: 'voice', question: 'Тихий вопрос?', silent: true });
    question(service, 'Новый вопрос?');

    expect(service.skipVoiceHead()).not.toBeNull();
    service.speakHead('Вопрос пропущен.', target);
    expect(service.skipVoiceHead()?.id).toBe(silent.id);
    service.speakHead('Вопрос пропущен.', target);
    expect(speak.mock.calls).toEqual([
      ['Вопрос пропущен.', target.station, true, target.provider],
      ['Вопрос пропущен.', target.station, true, target.provider],
    ]);
  });

  it('возвращается к старому вопросу после достоверной отмены его незавершённой озвучки и закрытия нового', async () => {
    const store = new AskStore(new Database(':memory:'));
    const { telegram } = fakeTelegram();
    const voice = new VoiceService();
    const speak = jest.spyOn(voice, 'speak').mockResolvedValue({ ok: true, detail: 'колонка' });
    let finishFirst!: () => void;
    speak.mockImplementationOnce((_text, _station, _strict, _provider, isCurrent) => new Promise((resolve) => {
      finishFirst = () => resolve({ ok: Boolean(isCurrent?.()), detail: 'Колонка не начала озвучку' });
    }));
    const service = new AskService(store, telegram, 5_000, voice);
    const oldest = question(service, 'Старый вопрос?');
    service.speakHead();
    const newest = question(service, 'Новый вопрос?');
    service.speakHead();
    finishFirst();
    await flush();

    service.cancel(newest.id);
    expect(service.scheduledVoiceQuestion()?.id).toBe(oldest.id);
    expect(service.currentVoiceQuestion()).toBeNull();
    expect(speak.mock.calls.map(([text]) => text)).toEqual([
      expect.stringContaining('Старый вопрос?'),
      expect.stringContaining('Новый вопрос?'),
      expect.stringContaining('Старый вопрос?'),
    ]);
    await flush();
    expect(service.currentVoiceQuestion()?.id).toBe(oldest.id);
    expect(store.hasVoiceDelivery({ id: oldest.id, attempt: 0 })).toBe(true);
  });

  it('учитывает успешную озвучку старого вопроса, пока колонка не подтвердила новый', async () => {
    const db = new Database(':memory:');
    const clock = jest.spyOn(Date, 'now').mockReturnValue(100);
    try {
      const store = new AskStore(db);
      const { telegram } = fakeTelegram();
      const voice = new VoiceService();
      const deviceId = 'salute:test';
      const delivered = { ok: true, detail: 'колонка', provider: 'salute', deviceId } as const;
      let completeFirst!: () => void;
      const speak = jest.spyOn(voice, 'speak')
        .mockResolvedValue(delivered)
        .mockImplementationOnce(() => new Promise((resolve) => { completeFirst = () => resolve(delivered); }))
        .mockResolvedValueOnce({ ok: false, detail: 'Колонка не подтвердила озвучку', outcomeUnknown: true });
      const service = new AskService(store, telegram, 5_000, voice);
      const oldest = question(service, 'Старый вопрос?');
      const oldestRef = { id: oldest.id, attempt: 0 };
      service.speakHead();
      clock.mockReturnValue(110);
      const newest = question(service, 'Новый вопрос?');
      service.speakHead();
      completeFirst();
      await flush();

      expect(service.currentVoiceQuestion()?.id).toBe(oldest.id);
      expect(store.hasVoiceDelivery(oldestRef)).toBe(true);
      expect(service.saluteQuestionForEvent(deviceId, 120)?.id).toBe(oldest.id);

      clock.mockReturnValue(130);
      service.cancel(newest.id);
      expect(service.currentVoiceQuestion()?.id).toBe(oldest.id);
      expect(speak.mock.calls.map(([text]) => text)).toEqual([
        expect.stringContaining('Старый вопрос?'),
        expect.stringContaining('Новый вопрос?'),
      ]);
      await flush();
      expect(store.hasVoiceDelivery(oldestRef)).toBe(true);
      expect(service.saluteQuestionForEvent(deviceId, 120)?.id).toBe(oldest.id);
      expect(service.saluteQuestionForEvent(deviceId, 140)?.id).toBe(oldest.id);
    } finally {
      clock.mockRestore();
      db.close();
    }
  });

  it('переходит к новому вопросу только после подтверждения его озвучки', async () => {
    const db = new Database(':memory:');
    const clock = jest.spyOn(Date, 'now').mockReturnValue(100);
    try {
      const store = new AskStore(db);
      const { telegram } = fakeTelegram();
      const voice = new VoiceService();
      const deviceId = 'salute:test';
      const delivered = { ok: true, detail: 'колонка', provider: 'salute', deviceId } as const;
      let confirmSecond!: () => void;
      jest.spyOn(voice, 'speak').mockResolvedValueOnce(delivered)
        .mockImplementationOnce(() => new Promise((resolve) => { confirmSecond = () => resolve(delivered); }));
      const service = new AskService(store, telegram, 5_000, voice);
      const oldest = question(service, 'Старый вопрос?');
      service.speakHead();
      await flush();

      clock.mockReturnValue(110);
      const newest = question(service, 'Новый вопрос?');
      service.speakHead();
      const beforeConfirmation = service.currentVoiceQuestion()?.id;
      const beforeEventTarget = service.saluteQuestionForEvent(deviceId, 115)?.id;
      clock.mockReturnValue(120);
      confirmSecond();
      await flush();

      const restarted = new AskService(new AskStore(db), telegram, 5_000, voice);
      expect(beforeConfirmation).toBe(oldest.id);
      expect(beforeEventTarget).toBe(oldest.id);
      expect(restarted.currentVoiceQuestion()?.id).toBe(newest.id);
      expect(restarted.saluteQuestionForEvent(deviceId, 115)).toBeNull();
      expect(restarted.saluteQuestionForEvent(deviceId, 125)?.id).toBe(newest.id);
    } finally {
      clock.mockRestore();
      db.close();
    }
  });

  it('принимает ответ на явно прочитанный вопрос и игнорирует запоздалое подтверждение более ранней отправки', () => {
    const { service } = makeService();
    const indexed = question(service, 'Вопрос по номеру?');
    const newest = question(service, 'Новый вопрос?');
    const indexedRef = { id: indexed.id, attempt: 0 };
    const newestRef = { id: newest.id, attempt: 0 };
    const pending = service.beginVoiceAnnouncement(newestRef)!;
    const explicit = service.beginVoiceAnnouncement(indexedRef)!;
    expect(pending.isPending()).toBe(true);
    expect(explicit.confirm()).toBe(true);
    expect(service.scheduledVoiceQuestion()?.id).toBe(newest.id);
    expect(service.currentVoiceQuestion()?.id).toBe(indexed.id);
    expect(pending.isPending()).toBe(false);
    expect(pending.confirm()).toBe(false);
    expect(service.answerVoiceHead('Запоздалый ответ', newestRef)).toBeNull();
    expect(service.answerVoiceHead('Ответ на озвученный вопрос', indexedRef)).toMatchObject({
      id: indexed.id, answer: 'Ответ на озвученный вопрос',
    });
    expect(pending.confirm()).toBe(false);
    expect(service.beginVoiceAnnouncement(indexedRef)).toBeNull();
    expect(service.currentVoiceQuestion()).toBeNull();
    expect(service.scheduledVoiceQuestion()?.id).toBe(newest.id);
  });

  it('ждёт озвучку следующего вопроса после закрытия последнего прочитанного вопроса в Telegram', () => {
    const db = new Database(':memory:');
    try {
      const { telegram } = fakeTelegram();
      const store = new AskStore(db);
      const service = new AskService(store, telegram, 5_000);
      const spoken = question(service, 'Уже озвученный вопрос?');
      expect(service.currentVoiceQuestion()?.id).toBe(spoken.id);
      expect(service.beginVoiceAnnouncement({ id: spoken.id, attempt: 0 })?.confirm()).toBe(true);
      const unspoken = question(service, 'Следующий вопрос?');
      const unspokenRef = { id: unspoken.id, attempt: 0 };
      const announcement = service.beginVoiceAnnouncement(unspokenRef)!;

      store.update(spoken.id, { telegramMessageId: 77 });
      expect(service.handleReply(77, 'Ответ через Telegram')).toBe(true);
      const restartedStore = new AskStore(db);
      const restarted = new AskService(restartedStore, telegram, 5_000);
      expect(restarted.scheduledVoiceQuestion()?.id).toBe(unspoken.id);
      expect(restarted.currentVoiceQuestion()).toBeNull();
      expect(restarted.answerVoiceHead('Запоздалый ответ')).toBeNull();
      expect(restarted.skipVoiceHead(unspokenRef)).toBeNull();
      expect(restartedStore.recordAnswer(unspoken, 'Ответ на неозвученный вопрос', null, true)).toBe(false);
      expect(restartedStore.get(unspoken.id)?.status).toBe('pending');

      expect(announcement.confirm()).toBe(true);
      expect(restarted.answerVoiceHead('Ответ после озвучки', unspokenRef)).toMatchObject({
        id: unspoken.id, answer: 'Ответ после озвучки',
      });
    } finally {
      db.close();
    }
  });

  it('оставляет подтверждение Салюта при чтении того же вопроса в навыке', () => {
    const { service } = makeService();
    const clock = jest.spyOn(Date, 'now').mockReturnValue(100);
    try {
      const ask = question(service, 'Один вопрос для двух колонок?');
      const ref = { id: ask.id, attempt: 0 };
      const firstSpeaker = 'salute:first';
      const secondSpeaker = 'salute:second';
      expect(service.beginVoiceAnnouncement(ref)?.confirm({ provider: 'salute', deviceId: firstSpeaker })).toBe(true);
      clock.mockReturnValue(105);
      expect(service.beginVoiceAnnouncement(ref)?.confirm()).toBe(true);
      expect(service.saluteQuestionForEvent(firstSpeaker, 106)?.id).toBe(ask.id);

      clock.mockReturnValue(110);
      expect(service.beginVoiceAnnouncement(ref)?.confirm({ provider: 'salute', deviceId: firstSpeaker })).toBe(true);
      expect(service.saluteQuestionForEvent(firstSpeaker, 106)?.id).toBe(ask.id);

      clock.mockReturnValue(120);
      expect(service.beginVoiceAnnouncement(ref)?.confirm({ provider: 'salute', deviceId: secondSpeaker })).toBe(true);
      expect(service.saluteQuestionForEvent(firstSpeaker, 121)).toBeNull();
      expect(service.saluteQuestionForEvent(secondSpeaker, 119)).toBeNull();
      expect(service.saluteQuestionForEvent(secondSpeaker, 121)?.id).toBe(ask.id);
    } finally {
      clock.mockRestore();
    }
  });

  it.each(['закрытого', 'повторно открытого'] as const)(
    'учитывает успех озвучки %s вопроса без назначения его целью ответа',
    (status) => {
      const { store, service } = makeService();
      const deviceId = 'salute:test';
      const delivery = { provider: 'salute', deviceId } as const;
      const first = question(service, 'Предыдущий вопрос?');
      const firstRef = { id: first.id, attempt: 0 };
      expect(service.beginVoiceAnnouncement(firstRef)?.confirm(delivery)).toBe(true);
      const repeatFirst = service.beginVoiceAnnouncement(firstRef)!;
      const second = question(service, 'Уже отправленный вопрос?');
      const sent = service.beginVoiceAnnouncement({ id: second.id, attempt: 0 })!;
      store.update(second.id, { telegramMessageId: 77 });
      expect(service.handleReply(77, 'Закрыт в Telegram')).toBe(true);
      if (status === 'повторно открытого') store.update(second.id, { status: 'pending', attempt: 1, spokenAt: null });
      expect(service.currentVoiceQuestion()?.id).toBe(first.id);

      expect(sent.confirm(delivery)).toBe(false);
      expect(service.currentVoiceQuestion()).toBeNull();
      expect(service.saluteQuestionForEvent(deviceId, Date.now() + 1)).toBeNull();
      expect(repeatFirst.confirm(delivery)).toBe(false);
      const next = service.scheduledVoiceQuestion()!;
      expect(service.beginVoiceAnnouncement({ id: next.id, attempt: next.attempt! })?.confirm(delivery)).toBe(true);
      expect(service.currentVoiceQuestion()?.id).toBe(next.id);
    },
  );

  it('учитывает успех отправки после того, как запланирован повтор того же вопроса', async () => {
    const db = new Database(':memory:');
    try {
      const { telegram } = fakeTelegram();
      const voice = new VoiceService();
      let conclude!: () => void;
      jest.spyOn(voice, 'speak')
        .mockImplementationOnce(() => new Promise((resolve) => {
          conclude = () => resolve({ ok: true, detail: 'колонка', provider: 'salute', deviceId: 'salute:test' });
        }))
        .mockResolvedValue({ ok: false, detail: 'Нет подтверждения', outcomeUnknown: true });
      const service = new AskService(new AskStore(db), telegram, 5_000, voice);
      const ask = question(service, 'Этот вопрос уже отправлен?');
      service.speakHead();
      await flush();
      service.speakHead('Ответ принят.');
      conclude();
      await flush();
      expect(service.saluteQuestionForEvent('salute:test', Date.now() + 1)?.id).toBe(ask.id);
    } finally {
      db.close();
    }
  });

  it.each(['отмены', 'ответа в Telegram', 'отмены повторной попытки'] as const)(
    'отклоняет старую команду Салюта после %s нового вопроса',
    async (close) => {
      const db = new Database(':memory:');
      const clock = jest.spyOn(Date, 'now').mockReturnValue(100);
      try {
        const store = new AskStore(db);
        const { telegram } = fakeTelegram();
        const voice = new VoiceService();
        const deviceId = 'salute:test';
        const speak = jest.spyOn(voice, 'speak').mockResolvedValue({ ok: true, detail: 'колонка', provider: 'salute', deviceId });
        const service = new AskService(store, telegram, 5_000, voice);
        const oldest = question(service, 'Старый вопрос?');
        const retry = close === 'отмены повторной попытки';
        const previous = retry ? service.create({ client: 'test', channel: 'voice', question: 'Новый вопрос?', alsoTelegram: false }) : null;
        if (previous) service.cancel(previous.id);
        else service.speakHead();
        await flush();
        expect(service.saluteQuestionForEvent(deviceId, 105)?.id).toBe(oldest.id);

        clock.mockReturnValue(110);
        const newest = previous ?? question(service, 'Новый вопрос?');
        const running = previous ? service.retry(newest.id) : undefined;
        if (!running) service.speakHead();
        await flush();
        const priorTarget = service.saluteQuestionForEvent(deviceId, 120)?.id;

        clock.mockReturnValue(130);
        if (close === 'ответа в Telegram') {
          store.update(newest.id, { telegramMessageId: 77 });
          expect(service.handleReply(77, 'Ответ')).toBe(true);
        } else {
          service.cancel(newest.id);
        }
        const delayedTarget = service.saluteQuestionForEvent(deviceId, 120);
        await running;
        expect(priorTarget).toBe(newest.id);
        expect(service.currentVoiceQuestion()?.id).toBe(oldest.id);
        expect(delayedTarget).toBeNull();
        await flush();
        expect(speak.mock.calls.map(([text]) => text)).toEqual([
          expect.stringContaining('Старый вопрос?'),
          expect.stringContaining('Новый вопрос?'),
          expect.stringContaining('Старый вопрос?'),
        ]);
        expect(service.saluteQuestionForEvent(deviceId, 120)).toBeNull();
        expect(service.saluteQuestionForEvent(deviceId, 140)?.id).toBe(oldest.id);
      } finally {
        clock.mockRestore();
        db.close();
      }
    },
  );
});

describe('AskService', () => {
  it.each(['text', 'secret', 'code'] as const)(
    'принимает %s ответ на заголовок вопроса',
    async (kind) => {
      const { store, service } = makeService();
      const ask = service.create({ client: 'test', kind, question: 'Значение?' });
      const running = service.run(ask.id);
      await flush();

      try {
        const sent = store.get(ask.id)!;
        expect(sent.telegramAnchorMessageId).not.toBe(sent.telegramMessageId);
        expect(service.handleReply(sent.telegramAnchorMessageId!, '  тестовый ответ  ', 500)).toBe(true);
        expect(await running).toMatchObject({
          status: 'answered',
          answer: kind === 'text' ? 'тестовый ответ' : null,
        });
        expect(store.get(ask.id)!.telegramReplyMessageId).toBe(500);
        expect(service.takeAnswer(ask.id)).toMatchObject({ status: 'answered', answer: 'тестовый ответ' });
      } finally {
        service.cancel(ask.id);
        await running;
      }
    },
  );

  it('повтор во время отправки сохраняет текущий вопрос и не создаёт второй', async () => {
    const setup = makeService();
    const next = setup.telegram.sendQuestion.bind(setup.telegram);
    let finishSending!: () => void;
    const sending = new Promise<void>((resolve) => { finishSending = resolve; });
    const sendQuestion = jest.spyOn(setup.telegram, 'sendQuestion').mockImplementation(async (params) => {
      await sending;
      return next(params);
    });
    const ask = setup.service.create({ client: 'test', question: 'Вопрос?' });
    const running = setup.service.run(ask.id);
    const retry = setup.service.retry(ask.id);
    await flush();
    try {
      expect(sendQuestion).toHaveBeenCalledTimes(1);
      await expect(retry).resolves.toMatchObject({ id: ask.id, status: 'pending' });
    } finally {
      finishSending();
      await flush();
      setup.service.cancel(ask.id);
      await Promise.race([Promise.all([running, retry]), flush()]);
    }
  });

  it('после retry принимает только сообщения текущей попытки', async () => {
    const { store, service } = makeService();
    const ask = service.create({ client: 'test', question: 'Значение?' });
    const firstRun = service.run(ask.id);
    await flush();
    const first = store.get(ask.id)!;
    service.handleReply(first.telegramMessageId!, 'первый ответ', 500);
    await firstRun;

    const retryRun = service.retry(ask.id);
    await flush();
    try {
      const current = store.get(ask.id)!;
      expect(current.telegramAnchorMessageId).not.toBe(first.telegramAnchorMessageId);
      expect(current.telegramMessageId).not.toBe(first.telegramMessageId);
      expect(service.handleReply(first.telegramAnchorMessageId!, 'старый заголовок', 501)).toBe(false);
      expect(service.handleReply(first.telegramMessageId!, 'старое приглашение', 502)).toBe(false);
      expect(service.handleReply(999_999, 'чужое сообщение', 503)).toBe(false);
      expect(store.get(ask.id)).toMatchObject({ status: 'pending', answer: null });
      expect(service.handleReply(current.telegramAnchorMessageId!, 'новый ответ', 504)).toBe(true);
      expect(await retryRun).toMatchObject({ status: 'answered', answer: 'новый ответ' });
    } finally {
      service.cancel(ask.id);
      await retryRun;
    }
  });

  it('отдаёт ответ, пришедший реплаем на свой вопрос', async () => {
    const { store, service } = makeService();
    const ask = service.create({ client: 'test', question: 'Токен от BotFather?' });

    const running = service.run(ask.id);
    // Ждём отправки вопроса: до неё message_id ещё не известен.
    await new Promise((resolve) => setTimeout(resolve, 10));

    const messageId = store.get(ask.id)!.telegramMessageId!;
    expect(service.handleReply(messageId, '  секрет-значение  ', 500)).toBe(true);

    const finished = await running;
    expect(finished.status).toBe('answered');
    expect(store.get(ask.id)!.answer).toBe('секрет-значение');
  });

  it('не путает два одновременных вопроса', async () => {
    const { store, service } = makeService();
    const first = service.create({ client: 'test', question: 'Первый?' });
    const second = service.create({ client: 'test', question: 'Второй?' });

    const running = Promise.all([service.run(first.id), service.run(second.id)]);
    await new Promise((resolve) => setTimeout(resolve, 10));

    const firstMessage = store.get(first.id)!.telegramMessageId!;
    const secondMessage = store.get(second.id)!.telegramMessageId!;

    // Отвечаем в обратном порядке — ответ должен уйти своему вопросу.
    service.handleReply(secondMessage, 'ответ-второго', 501);
    service.handleReply(firstMessage, 'ответ-первого', 502);

    await running;
    expect(store.get(first.id)!.answer).toBe('ответ-первого');
    expect(store.get(second.id)!.answer).toBe('ответ-второго');
  });

  it('реплай на чужое сообщение не считается ответом', async () => {
    const { service } = makeService();
    expect(service.handleReply(999_999, 'мимо', 503)).toBe(false);
  });

  it('секрет отдаётся один раз и стирается из базы', async () => {
    const { store, service } = makeService();
    const ask = service.create({ client: 'test', kind: 'secret', question: 'Пароль?' });

    const running = service.run(ask.id);
    await new Promise((resolve) => setTimeout(resolve, 10));
    service.handleReply(store.get(ask.id)!.telegramMessageId!, 'p@ssw0rd', 504);
    await running;

    expect(store.takeAnswer(ask.id)!.answer).toBe('p@ssw0rd');

    // Второе чтение значения уже не отдаёт: на диске его нет.
    const again = store.takeAnswer(ask.id)!;
    expect(again.status).toBe('taken');
    expect(again.answer).toBeNull();
  });

  it('без ответа в срок закрывается таймаутом', async () => {
    const { service } = makeService(30);
    const ask = service.create({ client: 'test', question: 'Молчание?' });

    const finished = await service.run(ask.id);
    expect(finished.status).toBe('timeout');
    expect(finished.answer).toBeNull();
  });

  it('ставит реакции: взял ответ, подтвердили, отклонили', async () => {
    const { store, reactions, service } = makeService();
    const ask = service.create({ client: 'test', question: 'Код?' });

    const running = service.run(ask.id);
    await new Promise((resolve) => setTimeout(resolve, 10));
    service.handleReply(store.get(ask.id)!.telegramMessageId!, '123456', 777);
    await running;

    service.confirm(ask.id);
    expect(reactions.map((r) => r.messageId)).toEqual([777, 777]);
    expect(reactions[0].emoji).toBe('\u{1F440}');
    expect(reactions[1].emoji).toBe('\u{1F44D}');
  });
});

describe('AskService: любой вопрос, не только секрет', () => {
  it('ответ на обычный вопрос не стирается после чтения', async () => {
    const { store, service } = makeService();
    const ask = service.create({
      client: 'test',
      kind: 'text',
      question: 'Какой домен использовать?',
    });

    const running = service.run(ask.id);
    await new Promise((resolve) => setTimeout(resolve, 10));
    service.handleReply(store.get(ask.id)!.telegramMessageId!, 'captcha.example', 601);
    await running;

    expect(store.takeAnswer(ask.id)!.answer).toBe('captcha.example');
    // В отличие от секрета, обычный ответ читается повторно.
    expect(store.takeAnswer(ask.id)!.answer).toBe('captcha.example');
  });

  it('текстовый ответ номером разворачивается в вариант', async () => {
    const { store, service } = makeService();
    const ask = service.create({
      client: 'test',
      kind: 'text',
      question: 'Куда деплоить?',
      options: ['сервер', 'локально', 'никуда'],
    });

    const running = service.run(ask.id);
    await new Promise((resolve) => setTimeout(resolve, 10));
    service.handleReply(store.get(ask.id)!.telegramMessageId!, '2', 602);
    await running;

    expect(store.get(ask.id)!.answer).toBe('локально');
  });

  it('номер вне списка остаётся текстом как есть', async () => {
    const { store, service } = makeService();
    const ask = service.create({
      client: 'test',
      kind: 'text',
      question: 'Сколько ретраев?',
      options: ['один', 'два'],
    });

    const running = service.run(ask.id);
    await new Promise((resolve) => setTimeout(resolve, 10));
    service.handleReply(store.get(ask.id)!.telegramMessageId!, '7', 603);
    await running;

    expect(store.get(ask.id)!.answer).toBe('7');
  });
});

describe('AskService: вопрос опросом', () => {
  it('сохраняет выбор, даже если poll_answer пришёл раньше регистрации ожидания', () => {
    const store = new AskStore(new Database(':memory:'));
    const telegram = { isConfigured: () => true, setReaction: async () => undefined } as unknown as TelegramClient;
    const service = new AskService(store, telegram, 5_000);
    const ask = service.create({
      client: 'test',
      question: 'Куда?',
      options: ['сервер', 'локально'],
    });
    store.update(ask.id, { telegramPollId: 'fast-poll', telegramMessageId: 900 });

    expect(service.handlePollAnswer('fast-poll', [1])).toBe(true);
    expect(store.get(ask.id)).toMatchObject({ status: 'answered', answer: 'локально' });
  });

  it('варианты уходят опросом, а выбор возвращается ответом', async () => {
    const createTopic = jest.fn(async (_name: string) => 42);
    const polls: Array<{ question: string; options: string[] }> = [];
    const reactions: Array<{ messageId: number; emoji: string | null }> = [];
    const store = new AskStore(new Database(':memory:'));
    const telegram = {
      isConfigured: () => true,
      createTopic,
      closeTopic: async () => undefined,
      sendQuestion: async () => 1,
      sendPoll: async (params: { question: string; options: string[] }) => {
        polls.push(params);
        return { messageId: 900, pollId: 'poll-1' };
      },
      setReaction: async (messageId: number, emoji: string | null) => {
        reactions.push({ messageId, emoji });
      },
    } as unknown as TelegramClient;
    const service = new AskService(store, telegram, 5_000);

    const ask = service.create({
      client: 'Codex',
      kind: 'text',
      question: 'Куда деплоить?',
      context: 'проверка',
      options: ['сервер', 'локально'],
    });

    const running = service.run(ask.id);
    await new Promise((resolve) => setTimeout(resolve, 10));

    expect(polls).toHaveLength(1);
    expect(polls[0].question).toBe('Куда деплоить?');
    expect(createTopic).toHaveBeenCalledWith('❓ Codex — проверка: Куда деплоить?');
    expect(service.handlePollAnswer('poll-1', [1])).toBe(true);

    const finished = await running;
    expect(finished.status).toBe('answered');
    expect(store.get(ask.id)!.answer).toBe('локально');
    // Реакция ставится на сообщение с опросом: у выбора своего сообщения нет.
    expect(reactions[0]).toEqual({ messageId: 900, emoji: '\u{1F440}' });
  });

  it('отозванный выбор оставляет вопрос открытым', async () => {
    const store = new AskStore(new Database(':memory:'));
    let nextId = 900;
    const telegram = {
      isConfigured: () => true,
      // По умолчанию чат не форум: топиков нет, тред — цепочка реплаев.
      createTopic: async () => null,
      closeTopic: async () => undefined,
      sendQuestion: async () => (nextId += 1),
      sendPoll: async () => ({ messageId: 901, pollId: 'poll-2' }),
      setReaction: async () => undefined,
    } as unknown as TelegramClient;
    const service = new AskService(store, telegram, 60);

    const ask = service.create({
      client: 'test',
      kind: 'text',
      question: 'Так или иначе?',
      options: ['так', 'иначе'],
    });

    const running = service.run(ask.id);
    await new Promise((resolve) => setTimeout(resolve, 10));

    expect(service.handlePollAnswer('poll-2', [])).toBe(true);
    // Вопрос не закрылся — досиживает до таймаута.
    expect((await running).status).toBe('timeout');
  });

  it('секрет с вариантами всё равно спрашивается текстом', async () => {
    const store = new AskStore(new Database(':memory:'));
    let pollsSent = 0;
    const telegram = {
      isConfigured: () => true,
      // По умолчанию чат не форум: топиков нет, тред — цепочка реплаев.
      createTopic: async () => null,
      closeTopic: async () => undefined,
      sendQuestion: async () => 902,
      sendPoll: async () => {
        pollsSent += 1;
        return { messageId: 903, pollId: 'poll-3' };
      },
      setReaction: async () => undefined,
      deleteMessage: async () => undefined,
    } as unknown as TelegramClient;
    const service = new AskService(store, telegram, 5_000);

    const ask = service.create({
      client: 'test',
      kind: 'secret',
      question: 'Пароль?',
      options: ['а', 'б'],
    });

    const running = service.run(ask.id);
    await new Promise((resolve) => setTimeout(resolve, 10));
    service.handleReply(902, 'секрет', 904);
    await running;

    expect(pollsSent).toBe(0);
    expect(store.get(ask.id)!.answer).toBeNull();
    expect(store.takeAnswer(ask.id)).toMatchObject({ status: 'answered', answer: 'секрет' });
  });
});

describe('AskService: ошибка доставки', () => {
  it('переводит Telegram-вопрос в failed, а не оставляет pending', async () => {
    const store = new AskStore(new Database(':memory:'));
    const telegram = {
      isConfigured: () => true,
      createTopic: async () => null,
      sendQuestion: async () => { throw new Error('telegram unavailable'); },
    } as unknown as TelegramClient;
    const service = new AskService(store, telegram, 5_000);
    const ask = service.create({ client: 'test', question: 'Получишь?' });

    await expect(service.run(ask.id)).rejects.toThrow('telegram unavailable');
    expect(store.get(ask.id)).toMatchObject({ status: 'failed', answer: 'telegram unavailable' });
  });
});

describe('приборка в переписке после выдачи ответа', () => {
  async function answered(kind: 'secret' | 'text') {
    const setup = makeService();
    const ask = setup.service.create({ client: 'test', kind, question: 'Токен от BotFather?' });
    const running = setup.service.run(ask.id);
    await flush();

    const stored = setup.store.get(ask.id)!;
    // Вопрос уходит двумя сообщениями: заголовок треда и приглашение ответить.
    const anchorId = stored.telegramAnchorMessageId!;
    const promptId = stored.telegramMessageId!;
    expect(promptId).not.toBe(anchorId);

    setup.service.handleReply(promptId, 'значение-ответа', 777);
    await running;

    return { ...setup, ask, anchorId, promptId };
  }

  it.each(['voice', 'poll'] as const)('закрывает опрос и показывает принятый ответ: %s', async (source) => {
    const setup = makeService();
    const ask = setup.service.create({ client: 'test', channel: 'voice', question: 'Яблоко или персик?', context: 'Проверка', options: ['Яблоко', 'Персик'] });
    const running = setup.service.run(ask.id);
    await flush();
    const stored = setup.store.get(ask.id)!;
    if (source === 'voice') setup.service.answerVoiceHead('Персик');
    else setup.service.handlePollAnswer(stored.telegramPollId!, [1]);
    await running;
    setup.service.takeAnswer(ask.id);
    await flush();
    setup.service.takeAnswer(ask.id);
    await flush();
    expect(setup.deleted).toEqual([stored.telegramMessageId]);
    expect(setup.edited).toHaveLength(1);
    expect(setup.edited[0]).toMatchObject({ messageId: stored.telegramAnchorMessageId });
    expect(setup.edited[0].text).toContain('Яблоко или персик?');
    expect(setup.edited[0].text).toContain('Проверка');
    expect(setup.edited[0].text).toContain('Ответ: Персик');
  });

  it('ограничивает длинный ответ и не разрезает эмодзи', async () => {
    const setup = makeService();
    const ask = setup.service.create({ client: 'test', question: 'Вопрос?', channel: 'voice', options: ['Да', 'Нет'] });
    const running = setup.service.run(ask.id);
    await flush();
    setup.service.answerVoiceHead('🍑'.repeat(4096));
    await running;
    setup.service.takeAnswer(ask.id);
    await flush();
    const text = setup.edited[0].text;
    expect(text.length).toBeLessThanOrEqual(4096);
    expect(text).toContain('✅ Ответ принят');
    expect(text).toContain('Ответ: 🍑');
    expect(text).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u);
  });

  it('сохраняет опрос при неуспешном редактировании исходного поста', async () => {
    const setup = makeService();
    jest.spyOn(setup.telegram, 'editMessageText').mockResolvedValue(false);
    const ask = setup.service.create({ client: 'test', question: 'Выбор?', options: ['Да', 'Нет'] });
    const running = setup.service.run(ask.id);
    await flush();
    const stored = setup.store.get(ask.id)!;
    setup.service.handlePollAnswer(stored.telegramPollId!, [0]);
    await running;
    setup.service.takeAnswer(ask.id);
    await flush();
    expect(setup.deleted).not.toContain(stored.telegramMessageId);
  });

  it('сохраняет принятый ответ при отказе Telegram удалить опрос', async () => {
    const setup = makeService();
    jest.spyOn(setup.telegram, 'deleteMessage').mockResolvedValue(false);
    const ask = setup.service.create({ client: 'test', question: 'Выбор?', options: ['Да', 'Нет'] });
    const running = setup.service.run(ask.id);
    await flush();
    const stored = setup.store.get(ask.id)!;
    setup.service.handlePollAnswer(stored.telegramPollId!, [0]);
    await running;
    expect(setup.service.takeAnswer(ask.id)?.answer).toBe('Да');
    await flush();
    expect(setup.edited[0].text).toContain('Ответ: Да');
  });

  it('ответ на секрет удаляется из чата, заголовок треда помечается принятым', async () => {
    const setup = await answered('secret');

    const taken = setup.service.takeAnswer(setup.ask.id);
    expect(taken!.answer).toBe('значение-ответа');
    await flush();

    // Сообщение Павла — это само значение: в переписке ему делать нечего.
    // Приглашение «ответьте реплаем» после ответа тоже лишнее.
    expect(setup.deleted).toEqual([777, setup.promptId]);
    expect(setup.edited).toHaveLength(1);
    expect(setup.edited[0].messageId).toBe(setup.anchorId);
    expect(setup.edited[0].text).toContain('✅ Ответ принят');
    expect(setup.edited[0].text).toContain('удалён из чата');
    expect(setup.edited[0].text).not.toContain('значение-ответа');
    // Ответ Павла удалён, поэтому отметка живёт на сообщении бота.
    expect(setup.reactions).toContainEqual({
      messageId: setup.anchorId,
      emoji: REACTIONS.done,
    });
  });

  it.each([true, false])('повторяет удаление секрета при выдаче и показывает фактический результат %s', async (success) => {
    const setup = makeService();
    const deleteMessage = jest.spyOn(setup.telegram, 'deleteMessage')
      .mockResolvedValueOnce(false)
      .mockResolvedValueOnce(success);
    const ask = setup.service.create({ client: 'test', kind: 'secret', question: 'Код?' });
    const running = setup.service.run(ask.id);
    await flush();
    setup.service.handleReply(setup.store.get(ask.id)!.telegramMessageId!, 'ответ', 777);
    await running;

    expect(setup.service.takeAnswer(ask.id)?.answer).toBe('ответ');
    await flush();

    expect(deleteMessage.mock.calls.filter(([id]) => id === 777)).toHaveLength(2);
    const text = setup.edited[0].text;
    if (success) {
      expect(text).toContain('Ваш ответ удалён из чата');
    } else {
      expect(text).toContain('Telegram не подтвердил удаление ответа');
      expect(text).not.toContain('Ваш ответ удалён из чата');
    }
  });

  it('на обычном вопросе ответ не удаляют, а помечают принятым', async () => {
    const setup = await answered('text');

    setup.service.takeAnswer(setup.ask.id);
    await flush();

    // Удаляется только приглашение, ответ Павла остаётся в треде.
    expect(setup.deleted).toEqual([setup.promptId]);
    // Отметки появляются именно сейчас — когда клиент забрал значение: 👍 на
    // ответе Павла и 👌 на своём заголовке (он виден и когда ответ удалён).
    expect(setup.reactions).toEqual([
      { messageId: 777, emoji: REACTIONS.taken },
      { messageId: 777, emoji: REACTIONS.accepted },
      { messageId: setup.anchorId, emoji: REACTIONS.done },
    ]);
    expect(setup.edited[0].messageId).toBe(setup.anchorId);
    expect(setup.edited[0].text).toContain('✅ Ответ принят');
  });

  it('повторное чтение обычного ответа переписку не правит', async () => {
    const setup = await answered('text');

    setup.service.takeAnswer(setup.ask.id);
    await flush();
    setup.service.takeAnswer(setup.ask.id);
    await flush();

    expect(setup.edited).toHaveLength(1);
  });

  it('неотвеченный вопрос переписку не трогает', async () => {
    const setup = makeService();
    const ask = setup.service.create({ client: 'test', question: 'Ждём?' });

    expect(setup.service.takeAnswer(ask.id)!.status).toBe('pending');
    await flush();
    expect([setup.edited, setup.deleted]).toEqual([[], []]);
  });
});

describe('темы Telegram', () => {
  /** Заглушка чата, где темы доступны: createForumTopic отдаёт id ветки. */
  function withTopics() {
    const store = new AskStore(new Database(':memory:'));
    const threads: string[] = [];
    const sent: Array<{ threadId?: number; text: string }> = [];
    let nextId = 500;

    const telegram = {
      isConfigured: () => true,
      createTopic: async (name: string) => {
        threads.push(name);
        return 470739;
      },
      closeTopic: async () => undefined,
      sendQuestion: async (params: { text: string; threadId?: number }) => {
        sent.push({ threadId: params.threadId, text: params.text });
        return (nextId += 1);
      },
      setReaction: async () => undefined,
      deleteMessage: async () => undefined,
      editMessageText: async () => undefined,
    } as unknown as TelegramClient;

    return { store, threads, sent, service: new AskService(store, telegram, 5_000) };
  }

  it('на каждый вопрос создаётся своя тема, оба сообщения уходят в неё', async () => {
    const setup = withTopics();
    const ask = setup.service.create({
      client: 'test',
      question: 'Мержить MR 42?',
      context: 'NoSmoke',
    });

    void setup.service.run(ask.id);
    await flush();

    // Имя ветки: сразу видно, кто спрашивает и о чём.
    expect(setup.threads).toEqual(['❓ test — NoSmoke: Мержить MR 42?']);
    // И заголовок, и приглашение ответить — внутри этой ветки.
    expect(setup.sent.map((m) => m.threadId)).toEqual([470739, 470739]);
    expect(setup.store.get(ask.id)!.telegramThreadId).toBe(470739);
  });

  it('секретный вопрос помечает ветку замком', async () => {
    const setup = withTopics();
    const ask = setup.service.create({ client: 'test', kind: 'secret', question: 'Токен?' });

    void setup.service.run(ask.id);
    await flush();

    expect(setup.threads[0]).toBe('🔒 test: Токен?');
  });

  it('два вопроса — две разные ветки', async () => {
    const setup = withTopics();
    setup.service.run(setup.service.create({ client: 'a', question: 'Первый?' }).id);
    setup.service.run(setup.service.create({ client: 'b', question: 'Второй?' }).id);
    await flush();

    expect(setup.threads).toHaveLength(2);
  });
});

describe('одноразовая ссылка на секрет', () => {
  /** Доводим секретный вопрос до состояния «ответ получен». */
  async function answeredSecret() {
    const setup = makeService();
    const ask = setup.service.create({ client: 'test', kind: 'secret', question: 'Токен?' });
    const running = setup.service.run(ask.id);
    await flush();

    setup.service.handleReply(setup.store.get(ask.id)!.telegramMessageId!, 'значение-секрета', 777);
    await running;
    return { ...setup, ask };
  }

  it('значение выдаётся по токену ровно один раз', async () => {
    const setup = await answeredSecret();

    const link = setup.service.takeSecretLink(setup.ask.id, 60_000)!;
    expect(link.token).toHaveLength(64);
    expect(setup.store.get(setup.ask.id)!.answer).toBeNull();
    expect(setup.store.consumeSecret(link.token)).toBe('значение-секрета');
    // Второй раз ссылка не работает.
    expect(setup.store.consumeSecret(link.token)).toBeNull();
    expect(setup.store.get(setup.ask.id)!.answer).toBeNull();
    expect(setup.store.get(setup.ask.id)!.status).toBe('taken');
  });

  it('повторный запрос ссылки отдаёт тот же токен', async () => {
    const setup = await answeredSecret();
    const first = setup.service.takeSecretLink(setup.ask.id, 60_000)!;
    const second = setup.service.takeSecretLink(setup.ask.id, 60_000)!;
    expect(second.token).toBe(first.token);
  });

  it('истёкшая ссылка не срабатывает и стирает секрет', async () => {
    const setup = await answeredSecret();
    const now = Date.now();
    const clock = jest.spyOn(Date, 'now').mockReturnValue(now);
    try {
      const link = setup.service.takeSecretLink(setup.ask.id, 1_000)!;
      clock.mockReturnValue(now + 1_000);
      expect(setup.store.consumeSecret(link.token)).toBeNull();
      expect(setup.store.get(setup.ask.id)).toMatchObject({ status: 'timeout', answer: null });
    } finally {
      clock.mockRestore();
    }
  });

  it('неизвестный токен ничего не отдаёт', async () => {
    const setup = makeService();
    expect(setup.store.consumeSecret('нет-такого-токена')).toBeNull();
  });

  it('выдача ссылки закрывает вопрос в переписке', async () => {
    const setup = await answeredSecret();
    setup.service.takeSecretLink(setup.ask.id, 60_000);
    await flush();

    // Тот же порядок, что и у обычного ответа: ответ Павла удалён, заголовок
    // переписан, отметка на сообщении бота.
    expect(setup.deleted).toContain(777);
    expect(setup.edited[0].text).toContain('✅ Ответ принят');
  });

  it('на неотвеченном вопросе ссылки нет', async () => {
    const setup = makeService();
    const ask = setup.service.create({ client: 'test', kind: 'secret', question: 'Токен?' });
    expect(setup.service.takeSecretLink(ask.id, 60_000)).toBeNull();
  });
});

describe('сессии вопросов в Telegram', () => {
  function setup(db = new Database(':memory:')) {
    const store = new AskStore(db);
    let nextMessage = 100;
    let nextTopic = 900;
    const createTopic = jest.fn(async (_name: string) => ++nextTopic as number | null);
    const closeTopic = jest.fn(async (_id: number) => undefined);
    const sendQuestion = jest.fn(async (_params: { threadId?: number; replyToMessageId?: number }) => ++nextMessage);
    const { telegram } = fakeTelegram();
    Object.assign(telegram, { createTopic, closeTopic, sendQuestion });
    const service = new AskService(store, telegram, 5_000);
    return { db, store, createTopic, closeTopic, sendQuestion, service };
  }

  it('создаёт одну тему для двух одновременных вопросов и использует её после рестарта', async () => {
    const first = setup();
    const input = { client: 'a', threadId: 'session-a', question: 'Вопрос?' };
    const a = first.service.create(input);
    const b = first.service.create(input);
    const running = [first.service.run(a.id), first.service.run(b.id)];
    await flush();

    try {
      expect(first.createTopic).toHaveBeenCalledTimes(1);
      expect(first.sendQuestion.mock.calls.map(([message]) => message.threadId)).toEqual([901, 901, 901, 901]);
      first.service.handleReply(first.store.get(a.id)!.telegramMessageId!, 'ответ 1');
      first.service.handleReply(first.store.get(b.id)!.telegramMessageId!, 'ответ 2');
      await Promise.all(running);
      first.service.takeAnswer(a.id);
      first.service.takeAnswer(b.id);
      await flush();
      expect(first.closeTopic).not.toHaveBeenCalled();

      const restarted = setup(first.db);
      const c = restarted.service.create(input);
      const restartedRun = restarted.service.run(c.id);
      await flush();
      try {
        expect(restarted.createTopic).not.toHaveBeenCalled();
        expect(restarted.sendQuestion.mock.calls.map(([message]) => message.threadId)).toEqual([901, 901]);
      } finally {
        restarted.service.cancel(c.id);
        await restartedRun;
      }
    } finally {
      first.service.cancel(a.id);
      first.service.cancel(b.id);
      await Promise.all(running);
    }
  });

  it('пересоздаёт удалённую тему сессии при достоверном отказе Telegram', async () => {
    const handler = setup();
    const input = { client: 'a', threadId: 'reused', question: 'Вопрос?' };
    const first = handler.service.create(input);
    const firstRun = handler.service.run(first.id);
    await flush();
    handler.service.cancel(first.id);
    await firstRun;

    handler.sendQuestion.mockRejectedValueOnce(Object.assign(new Error('Request failed'), {
      isAxiosError: true,
      response: { status: 400, data: { description: 'Bad Request: message thread not found' } },
    }));
    const second = handler.service.create(input);
    const secondRun = handler.service.run(second.id).catch((error: Error) => error);
    await flush();
    try {
      expect(handler.createTopic).toHaveBeenCalledTimes(2);
      expect(handler.sendQuestion.mock.calls.slice(2).map(([message]) => message.threadId))
        .toEqual([901, 902, 902]);
      expect(handler.store.get(second.id)).toMatchObject({ telegramThreadId: 902 });
    } finally {
      handler.service.cancel(second.id);
      await secondRun;
    }
  });

  it('разделяет одинаковые ID сессий разных клиентов', async () => {
    const handler = setup();
    const answers = ['a', 'b'].map((client) => {
      const ask = handler.service.create({ client, threadId: 'same-id', question: 'Вопрос?' });
      return { id: ask.id, result: handler.service.run(ask.id) };
    });
    await flush();
    try {
      expect(handler.createTopic).toHaveBeenCalledTimes(2);
      expect(answers.map(({ id }) => handler.store.get(id)!.telegramThreadId)).toEqual([901, 902]);
    } finally {
      for (const { id } of answers) handler.service.cancel(id);
      await Promise.all(answers.map(({ result }) => result));
    }
  });

  it('сохраняет привязку реплая, если темы недоступны', async () => {
    const handler = setup();
    handler.createTopic.mockResolvedValue(null);
    const input = { client: 'a', threadId: 'ordinary-chat', question: 'Вопрос?' };
    const ask = handler.service.create(input);
    const running = handler.service.run(ask.id);
    await flush();
    try {
      expect(handler.sendQuestion.mock.calls.map(([message]) => message.threadId)).toEqual([undefined, undefined]);
      expect(handler.sendQuestion.mock.calls[1][0].replyToMessageId).toBe(101);
      expect(handler.service.handleReply(101, 'ответ')).toBe(true);
      await expect(running).resolves.toMatchObject({ status: 'answered', answer: 'ответ' });
    } finally {
      handler.service.cancel(ask.id);
      await running;
    }
  });
});

describe('секреты в оперативной памяти', () => {
  function setup() {
    const db = new Database(':memory:');
    const store = new AskStore(db);
    const { telegram, deleted } = fakeTelegram();
    const service = new AskService(store, telegram, 5_000);
    function create(kind: 'secret' | 'code' | 'text', expiresAt = Date.now() + 5_000) {
      const ask = service.create({ client: 'test', kind, question: 'Значение?' });
      store.update(ask.id, { telegramMessageId: 100, expiresAt });
      return ask;
    }
    return { db, store, service, create, deleted };
  }

  it.each(['secret', 'code'] as const)('не записывает значение %s и одноразовый токен в SQLite', (kind) => {
    const { db, store, service, create } = setup();
    const { id } = create(kind);

    expect(service.handleReply(100, 'уникальное значение', 200)).toBe(true);
    const link = service.takeSecretLink(id, 1_000)!;
    expect(link.token).toBeTruthy();
    expect(db.prepare('SELECT * FROM asks WHERE id = ?').get(id)).toMatchObject({
      status: 'answered',
      answer: null,
    });
    const snapshot = db.serialize();
    expect(snapshot.includes(Buffer.from(link.token))).toBe(false);
    expect(snapshot.includes(Buffer.from('уникальное значение'))).toBe(false);
    expect(store.get(id)).toMatchObject({ status: 'answered', answer: null });
    expect(store.consumeSecret(link.token)).toBe('уникальное значение');
    expect(store.consumeSecret(link.token)).toBeNull();
    expect(service.takeAnswer(id)).toMatchObject({ status: 'taken', answer: null });
  });

  it('теряет значение и ссылку после рестарта и сохраняет обычный ответ', () => {
    const { db, service, create } = setup();
    const secret = create('secret');
    service.handleReply(100, 'секретная строка');
    const link = service.takeSecretLink(secret.id, 1_000)!;
    const plain = create('text');
    const restarted = new AskStore(db);
    restarted.update(plain.id, { telegramMessageId: 101 });
    const { telegram } = fakeTelegram();
    const restartedService = new AskService(restarted, telegram, 5_000);

    expect(restarted.consumeSecret(link.token)).toBeNull();
    expect(restarted.get(secret.id)).toMatchObject({ status: 'timeout', answer: null });
    expect(restartedService.handleReply(100, 'повтор Telegram')).toBe(true);
    expect(restartedService.takeSecretLink(secret.id, 1_000)).toBeNull();
    expect(restartedService.handleReply(101, 'обычный ответ')).toBe(true);
    const nextRestart = new AskStore(db);
    expect(nextRestart.takeAnswer(plain.id)).toMatchObject({ status: 'answered', answer: 'обычный ответ' });
    expect(nextRestart.takeAnswer(plain.id)).toMatchObject({ status: 'answered', answer: 'обычный ответ' });
  });

  it('очищает старое значение и токен из SQLite при открытии базы', () => {
    const { db, create } = setup();
    const { id } = create('secret');
    db.prepare("UPDATE asks SET status = 'answered', answer = ?, secret_token = ?, secret_expires_at = ? WHERE id = ?")
      .run('old-secret-sample-abcdef', 'old-token-sample-abcdef', Date.now() + 1_000, id);

    const reopened = new AskStore(db);

    expect(reopened.get(id)).toMatchObject({ status: 'timeout', answer: null });
    expect(reopened.consumeSecret('old-token-sample-abcdef')).toBeNull();
    expect(db.serialize().includes(Buffer.from('old-secret-sample-abcdef'))).toBe(false);
    expect(db.serialize().includes(Buffer.from('old-token-sample-abcdef'))).toBe(false);
  });

  it('очищает старые байты в WAL и возобновляет миграцию после освобождения WAL', () => {
    const dir = mkdtempSync(join(tmpdir(), 'human4ai-legacy-'));
    const path = join(dir, 'asks.sqlite');
    const db = new Database(path, { timeout: 30 });
    let reader: Database.Database | undefined;
    const oldValue = Buffer.from('previous-wal-secret-sample');
    const oldToken = Buffer.from('previous-wal-token-sample');

    try {
      db.pragma('journal_mode = WAL');
      db.pragma('wal_autocheckpoint = 0');
      db.pragma('secure_delete = OFF');
      db.exec(`
        CREATE TABLE asks (
          id TEXT PRIMARY KEY,
          client TEXT NOT NULL,
          kind TEXT NOT NULL,
          question TEXT NOT NULL,
          context TEXT,
          link TEXT,
          options TEXT,
          status TEXT NOT NULL,
          answer TEXT,
          telegram_message_id INTEGER,
          telegram_poll_id TEXT,
          telegram_reply_message_id INTEGER,
          created_at INTEGER NOT NULL,
          expires_at INTEGER NOT NULL,
          secret_token TEXT,
          secret_expires_at INTEGER
        );
        CREATE INDEX idx_asks_secret_token ON asks (secret_token);
      `);
      db.prepare(`
        INSERT INTO asks (id, client, kind, question, status, answer, created_at, expires_at, secret_token)
        VALUES ('secret-id', 'test', 'secret', 'Вопрос?', 'answered', ?, 1, 10, ?)
      `).run(oldValue.toString(), oldToken.toString());
      db.exec(`
        INSERT INTO asks (id, client, kind, question, status, answer, created_at, expires_at)
        VALUES ('plain-id', 'test', 'text', 'Вопрос?', 'answered', 'обычный ответ', 1, 10)
      `);
      expect(readFileSync(path + '-wal').includes(oldValue)).toBe(true);
      expect(readFileSync(path + '-wal').includes(oldToken)).toBe(true);

      reader = new Database(path, { readonly: true, timeout: 30 });
      reader.exec('BEGIN');
      reader.prepare("SELECT 1 FROM asks WHERE id = 'secret-id'").get();
      expect(() => new AskStore(db)).toThrow('Не удалось очистить WAL базы вопросов');
      expect(db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'idx_asks_secret_token'").get()).toBeDefined();

      reader.exec('ROLLBACK');
      const store = new AskStore(db);
      expect(store.get('secret-id')).toMatchObject({ status: 'timeout', answer: null });
      expect(store.takeAnswer('plain-id')).toMatchObject({ status: 'answered', answer: 'обычный ответ' });
      expect(db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'idx_asks_secret_token'").get()).toBeUndefined();

      for (const file of [path, path + '-wal']) {
        const bytes = readFileSync(file);
        expect(bytes.includes(oldValue)).toBe(false);
        expect(bytes.includes(oldToken)).toBe(false);
      }

      reader.exec('BEGIN');
      reader.prepare("SELECT 1 FROM asks WHERE id = 'plain-id'").get();
      store.update('plain-id', { telegramMessageId: 100 });
      expect(() => new AskStore(db)).not.toThrow();
    } finally {
      reader?.close();
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('истёкшая ссылка не перевыпускается, а поздние реплаи не восстанавливают секрет', () => {
    jest.useFakeTimers();
    try {
      const { store, service, create } = setup();
      const { id } = create('code');
      service.handleReply(100, '123456');
      const link = service.takeSecretLink(id, 1_000)!;
      jest.advanceTimersByTime(1_000);

      expect(service.takeSecretLink(id, 1_000)).toBeNull();
      expect(store.consumeSecret(link.token)).toBeNull();
      expect(service.handleReply(100, 'повтор Telegram')).toBe(true);
      expect(service.takeAnswer(id)).toMatchObject({ status: 'timeout', answer: null });
    } finally {
      jest.useRealTimers();
    }
  });

  it('удаляет текст секрета из Telegram, даже если клиент перестал ждать', async () => {
    const { service, create, deleted } = setup();
    create('code', Date.now() - 1);

    expect(service.handleReply(100, '123456', 200)).toBe(true);
    await flush();
    expect(deleted).toEqual([200]);
  });

  it('удаляет поздний повтор из Telegram и сохраняет первый ответ', async () => {
    const { service, store, create, deleted } = setup();
    const { id } = create('secret');

    expect(service.handleReply(100, 'первый секрет', 200)).toBe(true);
    expect(service.handleReply(100, 'повторный секрет', 201)).toBe(true);
    await flush();
    expect(deleted).toContain(201);
    expect(store.get(id)!.telegramReplyMessageId).toBe(200);
    expect(service.takeAnswer(id)).toMatchObject({ status: 'answered', answer: 'первый секрет' });
  });
});
