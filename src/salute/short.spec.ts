import Database from 'better-sqlite3';
import { AskService, AskStore } from '../asks';
import type { TelegramClient } from '../telegram';
import type { VoiceService } from '../voice/voice.service';
import { createSaluteShortAnswerHandler, SaluteShortEvent } from './short';

const DEVICE = 'salute:speaker';
const options = {
  accountId: 'account',
  homeId: 'home',
  deviceId: DEVICE,
  scenarios: { yes: 'scenario-yes', no: 'scenario-no', skip: 'scenario-skip', option2: 'scenario-two' },
};

function fixture() {
  const db = new Database(':memory:');
  const store = new AskStore(db);
  const speak = jest.fn(async () => ({ ok: true, detail: 'ok', provider: 'salute', deviceId: DEVICE }));
  const voice = { speak, phrase: () => 'Вопрос?' } as unknown as VoiceService;
  const service = new AskService(store, {} as TelegramClient, 60_000, voice);
  const handle = createSaluteShortAnswerHandler({ store, service }, options);
  return { db, store, service, handle, speak };
}

const NOW = 1_800_000_000_000;
function event(overrides: Partial<SaluteShortEvent> = {}): SaluteShortEvent {
  return { eventId: 'event', accountId: 'account', homeId: 'home', scenarioId: 'scenario-yes', triggerType: 'PHRASES', occurredAt: NOW + 1000, ...overrides };
}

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
    expect(store.get(first.id)?.answer).toBe('да');
    await Promise.resolve();
    expect(handle(event())).toBe(false);
    expect(handle(event({ eventId: 'old-distinct' }))).toBe(false);
    expect(store.get(next.id)?.status).toBe('pending');

    clock.mockReturnValue(NOW + 4000);
    expect(handle(event({ occurredAt: NOW + 3000 }))).toBe(false);
    expect(handle(event({ eventId: 'second', occurredAt: NOW + 3000, scenarioId: 'scenario-no' }))).toBe(true);
    expect(store.get(next.id)?.answer).toBe('нет');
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
    expect(handle(event({ scenarioId: 'scenario-skip' }))).toBe(true);
    expect(store.get(ask.id)?.status).toBe('skipped');
  } finally {
    clock.mockRestore();
    db.close();
  }
});
