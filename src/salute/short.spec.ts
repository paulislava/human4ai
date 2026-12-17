import Database from 'better-sqlite3';
import { AskService, AskStore } from '../asks';
import type { TelegramClient } from '../telegram';
import { VoiceService } from '../voice/voice.service';
import { createSaluteQueueCallback, createSaluteShortAnswerHandler, SaluteShortEvent } from './short';

const DEVICE = 'salute:speaker';
const options = {
  accountId: 'account',
  homeId: 'home',
  deviceId: DEVICE,
  scenarios: { yes: 'scenario-yes', no: 'scenario-no', skip: 'scenario-skip', option2: 'scenario-two' },
};

function fixture(callbacks?: Parameters<typeof createSaluteShortAnswerHandler>[2]) {
  const db = new Database(':memory:');
  const store = new AskStore(db);
  const voice = new VoiceService();
  const speak = jest.spyOn(voice, 'speak').mockResolvedValue({ ok: true, detail: 'ok', provider: 'salute', deviceId: DEVICE });
  const service = new AskService(store, {} as TelegramClient, 60_000, voice);
  const handle = createSaluteShortAnswerHandler({ store, service }, options, callbacks);
  return { db, store, service, voice, handle, speak };
}

const NOW = 1_800_000_000_000;
function event(overrides: Partial<SaluteShortEvent> = {}): SaluteShortEvent {
  return { eventId: 'event', accountId: 'account', homeId: 'home', scenarioId: 'scenario-yes', triggerType: 'PHRASES', occurredAt: NOW + 1000, ...overrides };
}

it('подтверждает ответ на новый вопрос и читает старый вопрос одной фразой', async () => {
  const { db, service, store, handle, speak } = fixture();
  const clock = jest.spyOn(Date, 'now').mockReturnValue(NOW);
  try {
    const first = service.create({ client: 'alpha', channel: 'voice', question: 'Первый?', station: DEVICE });
    const second = service.create({ client: 'beta', channel: 'voice', question: 'Второй?', station: DEVICE });
    service.speakHead();
    await Promise.resolve();
    clock.mockReturnValue(NOW + 2000);

    expect(handle(event())).toBe(true);
    expect(store.get(second.id)?.answer).toBe('да');
    expect(store.get(first.id)?.status).toBe('pending');
    await new Promise(resolve => setImmediate(resolve));
    expect(speak).toHaveBeenCalledTimes(2);
    expect(speak.mock.lastCall?.[0]).toBe('Ответ принят. Осталось 1 вопрос, вопрос 1: Первый?');
  } finally {
    await new Promise(resolve => setImmediate(resolve));
    clock.mockRestore();
    db.close();
  }
});

it('озвучивает пропуск и первый оставшийся вопрос одним сообщением', async () => {
  const db = new Database(':memory:');
  const store = new AskStore(db);
  const voice = new VoiceService();
  const speak = jest.spyOn(voice, 'speak').mockResolvedValue({ ok: true, detail: 'ok', provider: 'salute', deviceId: DEVICE });
  const service = new AskService(store, {} as TelegramClient, 60_000, voice);
  const handle = createSaluteShortAnswerHandler({ store, service }, options);
  const clock = jest.spyOn(Date, 'now').mockReturnValue(NOW);
  try {
    const oldest = service.create({ client: 'alpha', channel: 'voice', question: 'Первый вопрос?', station: DEVICE });
    const newest = service.create({ client: 'beta', channel: 'voice', question: 'Новый вопрос?', station: DEVICE });
    service.speakHead();
    await new Promise(resolve => setImmediate(resolve));
    clock.mockReturnValue(NOW + 2000);

    expect(handle(event({ scenarioId: 'scenario-skip' }))).toBe(true);
    expect(store.get(newest.id)?.status).toBe('skipped');
    expect(store.get(oldest.id)?.status).toBe('pending');
    expect(speak.mock.lastCall?.[0]).toBe('Вопрос пропущен. Осталось 1 вопрос, вопрос 1: Первый вопрос?');
  } finally {
    await new Promise(resolve => setImmediate(resolve));
    clock.mockRestore();
    db.close();
  }
});

it('закрывает точно доставленный вопрос и не применяет повторы и старые события к следующему', async () => {
  const { db, store, service, handle } = fixture();
  const clock = jest.spyOn(Date, 'now').mockReturnValue(NOW);
  try {
    const first = service.create({ client: 'alpha', channel: 'voice', question: 'Первый?', station: DEVICE });
    const next = service.create({ client: 'beta', channel: 'voice', question: 'Второй?', station: DEVICE });
    expect(handle(event())).toBe(false);
    service.speakHead();
    await Promise.resolve();

    clock.mockReturnValue(NOW + 2000);
    expect(handle(event())).toBe(true);
    expect(store.get(next.id)?.answer).toBe('да');
    await Promise.resolve();
    expect(handle(event())).toBe(false);
    expect(handle(event({ eventId: 'old-distinct' }))).toBe(false);
    expect(store.get(first.id)?.status).toBe('pending');

    clock.mockReturnValue(NOW + 4000);
    expect(handle(event({ occurredAt: NOW + 3000 }))).toBe(false);
    expect(handle(event({ eventId: 'second', occurredAt: NOW + 3000, scenarioId: 'scenario-no' }))).toBe(true);
    expect(store.get(first.id)?.answer).toBe('нет');
  } finally {
    clock.mockRestore();
    db.close();
  }
});

it('не принимает короткую команду после доставки на другое устройство', async () => {
  const { db, store, service, handle, speak } = fixture();
  const clock = jest.spyOn(Date, 'now').mockReturnValue(NOW);
  try {
    speak.mockResolvedValueOnce({ ok: true, detail: 'ok', provider: 'salute', deviceId: 'salute:other' });
    const ask = service.create({ client: 'alpha', channel: 'voice', question: 'Вопрос?', station: DEVICE });
    service.speakHead();
    await Promise.resolve();
    clock.mockReturnValue(NOW + 2000);
    expect(handle(event())).toBe(false);
    expect(store.get(ask.id)?.status).toBe('pending');
  } finally {
    clock.mockRestore();
    db.close();
  }
});

it('игнорирует чужие и не голосовые события, будущее, неизвестные сценарии и отсутствующий вариант', async () => {
  const { db, store, service, handle } = fixture();
  const clock = jest.spyOn(Date, 'now').mockReturnValue(NOW);
  try {
    const ask = service.create({ client: 'alpha', channel: 'voice', question: 'Вопрос?', station: DEVICE });
    service.speakHead();
    await Promise.resolve();
    clock.mockReturnValue(NOW + 2000);
    for (const invalid of [
      event({ accountId: 'foreign' }), event({ homeId: 'foreign' }),
      event({ scenarioId: 'foreign' }), event({ triggerType: 'MANUAL' }),
      event({ occurredAt: NOW + 4000 }), event({ occurredAt: NOW }),
      event({ eventId: '' }), event({ scenarioId: 'scenario-two' }),
    ]) {
      expect(handle(invalid)).toBe(false);
      expect(store.get(ask.id)?.status).toBe('pending');
    }
    expect(handle(event({ triggerType: 'UNREPORTED', scenarioId: 'foreign' }))).toBe(false);
    expect(handle(event({ triggerType: 'UNREPORTED', scenarioId: 'scenario-skip' }))).toBe(true);
    expect(store.get(ask.id)?.status).toBe('skipped');
  } finally {
    clock.mockRestore();
    db.close();
  }
});

it('принимает десятый вариант из нового сценария', async () => {
  const { db, store, service } = fixture();
  const clock = jest.spyOn(Date, 'now').mockReturnValue(NOW);
  try {
    const handle = createSaluteShortAnswerHandler({ store, service }, { ...options, scenarios: { option10: 'ten' } });
    const question = service.create({ client: 'alpha', channel: 'voice', question: 'Выбор?', station: DEVICE, options: Array.from({ length: 10 }, (_, i) => `Пункт ${i + 1}`) });
    service.speakHead();
    await Promise.resolve();
    clock.mockReturnValue(NOW + 2000);
    expect(handle(event({ scenarioId: 'ten' }))).toBe(true);
    expect(store.get(question.id)?.answer).toBe('Пункт 10');
  } finally { clock.mockRestore(); db.close(); }
});

it('сообщает запрос очереди без вопроса один раз и не принимает чужие события', () => {
  const { db, store, service } = fixture();
  const clock = jest.spyOn(Date, 'now').mockReturnValue(NOW + 2000);
  const onQueueAsked = jest.fn();
  try {
    const handle = createSaluteShortAnswerHandler({ store, service }, { ...options, scenarios: { queue: 'queue' } }, { onQueueAsked });
    expect(handle(event({ scenarioId: 'queue', accountId: 'foreign' }))).toBe(false);
    expect(handle(event({ scenarioId: 'queue' }))).toBe(true);
    expect(handle(event({ scenarioId: 'queue' }))).toBe(false);
    expect(onQueueAsked).toHaveBeenCalledTimes(1);
    expect(onQueueAsked).toHaveBeenCalledWith(DEVICE);
  } finally { clock.mockRestore(); db.close(); }
});

it('передаёт номер вопроса только один раз и сохраняет его в очереди', () => {
  const { db, store, service } = fixture();
  const clock = jest.spyOn(Date, 'now').mockReturnValue(NOW + 2000);
  const readQuestion = jest.fn();
  try {
    const question = service.create({ client: 'a', channel: 'voice', question: 'Что выбрать?', station: DEVICE });
    const read = { ...options, scenarios: { ...options.scenarios, question10: 'question-ten' } };
    const handle = createSaluteShortAnswerHandler({ store, service }, read, { onQuestionAsked: readQuestion });
    expect(handle(event({ scenarioId: 'question-ten', accountId: 'foreign' }))).toBe(false);
    expect(handle(event({ scenarioId: 'question-ten' }))).toBe(true);
    expect(handle(event({ scenarioId: 'question-ten' }))).toBe(false);
    expect(readQuestion.mock.calls).toEqual([[DEVICE, 10]]);
    expect(store.get(question.id)?.status).toBe('pending');
  } finally { clock.mockRestore(); db.close(); }
});

it('после чтения номера и всей очереди принимает ответ на последний прочитанный вопрос', async () => {
  const { db, store, service, voice, speak } = fixture();
  const clock = jest.spyOn(Date, 'now').mockReturnValue(NOW);
  try {
    const first = service.create({ client: 'a', channel: 'voice', question: 'Первый?', options: ['Чай', 'Кофе'] });
    const second = service.create({ client: 'b', channel: 'voice', question: 'Второй?', options: ['Яблоко', 'Персик'] });
    const read = createSaluteQueueCallback(voice, store, service);
    const handle = createSaluteShortAnswerHandler({ store, service }, {
      ...options,
      scenarios: { ...options.scenarios, question1: 'one', queue: 'queue' },
    }, { onQueueAsked: read, onQuestionAsked: read });

    clock.mockReturnValue(NOW + 2000);
    expect(handle(event({ scenarioId: 'one', eventId: 'read-one' }))).toBe(true);
    await new Promise(resolve => setImmediate(resolve));
    expect(service.currentVoiceQuestion()?.id).toBe(first.id);
    expect(speak.mock.lastCall?.[0]).toContain('вариант 2: Кофе');

    clock.mockReturnValue(NOW + 3000);
    expect(handle(event({ scenarioId: 'queue', eventId: 'read-all' }))).toBe(true);
    await new Promise(resolve => setImmediate(resolve));
    expect(service.currentVoiceQuestion()?.id).toBe(second.id);
    expect(speak.mock.lastCall?.[0]).toContain('вариант 2: Персик');

    clock.mockReturnValue(NOW + 5000);
    expect(handle(event({ scenarioId: 'scenario-two', occurredAt: NOW + 4000 }))).toBe(true);
    expect(store.get(second.id)?.answer).toBe('Персик');
    expect(store.get(first.id)?.status).toBe('pending');
  } finally { await new Promise(resolve => setImmediate(resolve)); clock.mockRestore(); db.close(); }
});

it('при пропуске последнего вопроса произносит только подтверждение', async () => {
  const { db, speak, service, handle } = fixture();
  const clock = jest.spyOn(Date, 'now').mockReturnValue(NOW);
  try {
    service.create({ client: 'a', channel: 'voice', question: 'Последний?', station: DEVICE });
    service.speakHead(); await Promise.resolve();
    clock.mockReturnValue(NOW + 2000);
    expect(handle(event({ scenarioId: 'scenario-skip' }))).toBe(true);
    expect(handle(event({ scenarioId: 'scenario-skip' }))).toBe(false);
    await new Promise(resolve => setImmediate(resolve));
    expect(speak.mock.lastCall?.[0]).toBe('Вопрос пропущен.');
  } finally { await new Promise(resolve => setImmediate(resolve)); clock.mockRestore(); db.close(); }
});

it('запрос очереди не закрывает активный вопрос и исключает конфликтующие ID', async () => {
  const { db, store, service } = fixture();
  const clock = jest.spyOn(Date, 'now').mockReturnValue(NOW);
  const onQueueAsked = jest.fn();
  try {
    const question = service.create({ client: 'a', channel: 'voice', question: 'Вопрос?', station: DEVICE });
    service.speakHead(); await Promise.resolve();
    clock.mockReturnValue(NOW + 2000);
    const handle = createSaluteShortAnswerHandler({ store, service }, { ...options, scenarios: { queue: 'queue' } }, { onQueueAsked });
    expect(handle(event({ scenarioId: 'queue' }))).toBe(true);
    expect(store.get(question.id)?.status).toBe('pending');
    const duplicate = createSaluteShortAnswerHandler({ store, service }, { ...options, scenarios: { queue: 'shared', yes: 'shared' } }, { onQueueAsked });
    expect(duplicate(event({ eventId: 'other', scenarioId: 'shared' }))).toBe(false);
    expect(onQueueAsked).toHaveBeenCalledTimes(1);
  } finally { await new Promise(resolve => setImmediate(resolve)); clock.mockRestore(); db.close(); }
});

it('повторяет только доставленный вопрос один раз, не принимая ответ', async () => {
  const { db, store, service } = fixture();
  const clock = jest.spyOn(Date, 'now').mockReturnValue(NOW);
  const onRepeatAsked = jest.fn();
  try {
    const handle = createSaluteShortAnswerHandler({ store, service }, { ...options, scenarios: { repeat: 'repeat' } } as any, { onRepeatAsked } as any);
    const question = service.create({ client: 'a', channel: 'voice', question: 'Вопрос?', station: DEVICE });
    expect(handle(event({ scenarioId: 'repeat' }))).toBe(false);
    service.speakHead(); await Promise.resolve();
    clock.mockReturnValue(NOW + 2000);
    expect(handle(event({ scenarioId: 'repeat', accountId: 'foreign' }))).toBe(false);
    expect(handle(event({ scenarioId: 'repeat' }))).toBe(true);
    expect(handle(event({ scenarioId: 'repeat' }))).toBe(false);
    expect(onRepeatAsked).toHaveBeenCalledTimes(1);
    expect(onRepeatAsked).toHaveBeenCalledWith(DEVICE, expect.objectContaining({ id: question.id }));
    expect(store.get(question.id)?.status).toBe('pending');
  } finally { await new Promise(resolve => setImmediate(resolve)); clock.mockRestore(); db.close(); }
});

it('при повторе произносит вопрос и варианты, сохраняя вопрос открытым', async () => {
  const { db, store, service } = fixture();
  const clock = jest.spyOn(Date, 'now').mockReturnValue(NOW);
  const { VoiceService } = await import('../voice/voice.service');
  const voice = new VoiceService();
  const speak = jest.spyOn(voice, 'speak').mockResolvedValue({ ok: true, detail: 'ok' });
  try {
    const { createSaluteRepeatCallback } = await import('./short');
    const onRepeatAsked = createSaluteRepeatCallback(voice, store, service);
    const handle = createSaluteShortAnswerHandler({ store, service }, { ...options, scenarios: { repeat: 'repeat' } }, { onRepeatAsked });
    const question = service.create({ client: 'a', channel: 'voice', question: 'Какой фрукт?', options: ['Яблоко', 'Груша'], station: DEVICE });
    service.speakHead(); await Promise.resolve(); clock.mockReturnValue(NOW + 2000);
    expect(handle(event({ scenarioId: 'repeat' }))).toBe(true);
    expect(speak.mock.calls[0][0]).toContain('Какой фрукт?');
    expect(speak.mock.calls[0][0]).toContain('Яблоко');
    expect(speak.mock.calls[0][0]).toContain('Груша');
    expect(store.get(question.id)?.status).toBe('pending');
  } finally { await new Promise(resolve => setImmediate(resolve)); clock.mockRestore(); db.close(); }
});

it('после перезапуска повторяет доставленный вопрос и отклоняет старые и чужие события', async () => {
  const { db, store, service, speak } = fixture();
  const clock = jest.spyOn(Date, 'now').mockReturnValue(NOW);
  try {
    const question = service.create({ client: 'a', channel: 'voice', question: 'Вопрос?', station: DEVICE });
    service.speakHead(); await Promise.resolve();
    const restored = new AskService(new AskStore(db), {} as TelegramClient, 60_000);
    const onRepeatAsked = jest.fn();
    const handle = createSaluteShortAnswerHandler({ store, service: restored }, { ...options, scenarios: { repeat: 'repeat' } }, { onRepeatAsked });
    clock.mockReturnValue(NOW + 2000);
    expect(restored.saluteQuestionForEvent('salute:other', NOW + 1000)).toBeNull();
    expect(handle(event({ scenarioId: 'repeat', occurredAt: NOW }))).toBe(false);
    expect(handle(event({ scenarioId: 'repeat', accountId: 'foreign' }))).toBe(false);
    expect(handle(event({ scenarioId: 'repeat' }))).toBe(true);
    expect(onRepeatAsked).toHaveBeenCalledWith(DEVICE, expect.objectContaining({ id: question.id }));
    expect(speak).toHaveBeenCalledTimes(1);
    expect(store.get(question.id)?.status).toBe('pending');
  } finally { await new Promise(resolve => setImmediate(resolve)); clock.mockRestore(); db.close(); }
});
