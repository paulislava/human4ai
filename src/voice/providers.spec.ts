import Database from 'better-sqlite3';
import { AskService, AskStore } from '../asks';
import type { TelegramClient } from '../telegram';
import { resolveVoiceTarget, Station } from './stations';
import { VoiceService } from './voice.service';

const alice: Station = { deviceId: 'a', host: 'alice', port: 1961, platform: 'speaker', label: 'Миди', room: 'Гостиная' };
const salute = { deviceId: 'salute:s', host: '', port: 20000, platform: 'sberboom-mini', provider: 'salute', label: 'Мини', room: 'Гостиная' } as const;

describe('выбор и доставка на колонки разных систем', () => {
  it('просит выбрать колонку в общей комнате даже при наличии основной', () => {
    expect(() => resolveVoiceTarget([alice, salute], 'Гостиная', 'a')).toThrow(/неоднозначно/);
    expect(resolveVoiceTarget([alice, salute], 'Гостиная', 'a', 'salute')).toEqual(salute);
  });

  it('использует основную для общей команды и единственный Салют для команды Салюта', () => {
    expect(resolveVoiceTarget([alice, salute], null, 'a')).toEqual(alice);
    expect(resolveVoiceTarget([alice, salute], null, 'a', 'salute')).toEqual(salute);
    expect(resolveVoiceTarget([alice, salute], 'Алиса', 'a')).toEqual(alice);
    expect(resolveVoiceTarget([alice, salute], 'Миди', 'a', 'salute')).toBeUndefined();
  });

  it('доставляет на Салют по стабильному ID и не передаёт его мосту Алисы', async () => {
    const bridge = { stations: () => [{ ...alice, clientId: 'home' }], hasCapability: () => true, call: jest.fn() };
    const send = jest.fn(async () => ({ ok: true, detail: 'Мини' }));
    const voice = new VoiceService(bridge, { stations: async () => [salute], speak: send });
    expect(await voice.stations()).toEqual(expect.arrayContaining([expect.objectContaining({ deviceId: 'a' }), salute]));
    expect(await voice.speak('Готово', 'salute:s', true)).toMatchObject({ ok: true, provider: 'salute', deviceId: 'salute:s' });
    expect(send).toHaveBeenCalledWith(salute, 'Готово');
    expect(bridge.call).not.toHaveBeenCalled();
  });

  it('передаёт вопрос на Салют без подсказки с фразой активации', async () => {
    const send = jest.fn(async () => ({ ok: true, detail: 'Мини' }));
    const voice = new VoiceService(undefined, { stations: async () => [salute], speak: send });
    const isCurrent = () => true;
    const question = 'Павел, Какой вариант выбрать?';
    expect(await voice.speak(question, 'salute:s', true, undefined, isCurrent)).toMatchObject({ ok: true });
    expect(send).toHaveBeenCalledWith(salute, question, isCurrent);
  });

  it('передаёт озвучиваемые вопросы по порядку даже при задержке первого транспорта', async () => {
    let releaseFirst!: () => void;
    const firstCanSend = new Promise<void>(resolve => { releaseFirst = resolve; });
    const sent: string[] = [];
    const send = async (_station: Station, text: string) => {
      if (text === 'Первый вопрос?') await firstCanSend;
      sent.push(text);
      return { ok: true, detail: 'Мини' };
    };
    const voice = new VoiceService(undefined, { stations: async () => [salute], speak: send });

    const first = voice.speak('Первый вопрос?', salute.deviceId, true, undefined, () => true);
    const second = voice.speak('Второй вопрос?', salute.deviceId, true, undefined, () => true);
    await new Promise(resolve => setImmediate(resolve));
    releaseFirst();
    await Promise.all([first, second]);

    expect(sent).toEqual(['Первый вопрос?', 'Второй вопрос?']);
  });

  it('сохраняет все десять вариантов при автоматической озвучке длинного вопроса на Салюте', async () => {
    const send = jest.fn(async (_station: Station, text: string) => ({
      ok: text.length <= 1000,
      detail: 'Мини',
    }));
    const voice = new VoiceService(undefined, { stations: async () => [salute], speak: send });
    const db = new Database(':memory:');
    try {
      const store = new AskStore(db);
      const service = new AskService(store, {} as TelegramClient, 10_000, voice);
      const ask = service.create({
        client: 'agent',
        channel: 'voice',
        station: salute.deviceId,
        question: 'Что выбрать для проверки? '.repeat(40),
        options: Array.from({ length: 10 }, (_, index) => `Пункт ${index + 1} ` + 'длинное описание '.repeat(15)),
      });
      service.speakHead();
      await new Promise<void>((resolve) => setImmediate(resolve));

      expect(send).toHaveBeenCalledTimes(1);
      const text = send.mock.calls[0][1];
      expect(text.length).toBeLessThanOrEqual(1000);
      expect(Array.from(text.matchAll(/вариант (\d+): Пункт (\d+) /g), (match) => match.slice(1))).toEqual(
        ask.options.map((_, index) => [String(index + 1), String(index + 1)]),
      );
      expect(text).not.toContain('Чтобы ответить');
    } finally { db.close(); }
  });

  it('ограничивает длину произвольной фразы для Салюта', async () => {
    const send = jest.fn(async (_station: Station, text: string) => ({
      ok: text.length <= 1000,
      detail: 'Мини',
    }));
    const voice = new VoiceService(undefined, { stations: async () => [salute], speak: send });
    const result = await voice.speak('Длинное сообщение '.repeat(100), salute.deviceId);
    expect(result.ok).toBe(true);
    expect(send.mock.calls[0][1].length).toBeLessThanOrEqual(1000);
  });
});
