import { VoiceService } from './voice.service';
import { config } from '../config';
import { resolveStation, resetStationCache } from './stations';

describe('VoiceService через bridge', () => {
  it('предпочитает подключённый локальный клиент', async () => {
    const calls: Array<{ method: string; params: unknown }> = [];
    const bridge = {
      hasCapability: (capability: string) => capability === 'voice',
      stations: () => [{
        clientId: 'pc', deviceId: 'midi', host: '192.168.1.10', port: 1961,
        platform: 'yandexmidi', label: 'Миди',
      }],
      call: async (method: string, params: unknown) => {
        calls.push({ method, params });
        return { station: 'Миди', clientId: 'pc' };
      },
    };

    const voice = new VoiceService(bridge);
    await expect(voice.speak('сборка **готова**', 'Миди')).resolves.toEqual({
      ok: true,
      detail: 'Миди via pc',
    });
    expect(calls).toEqual([{ method: 'voice.say', params: { text: 'сборка готова', station: 'midi' } }]);
  });

  it('передаёт серверную колонку по умолчанию локальному клиенту', async () => {
    const calls: Array<{ method: string; params: unknown }> = [];
    const bridge = {
      hasCapability: (capability: string) => capability === 'voice',
      stations: () => [],
      call: async (method: string, params: unknown) => {
        calls.push({ method, params });
        return { station: 'кабинет', clientId: 'pc' };
      },
    };
    const previousStation = config.voice.station;
    config.voice.station = 'кабинет';

    try {
      const voice = new VoiceService(bridge);
      await expect(voice.speak('проверка')).resolves.toEqual({
        ok: true,
        detail: 'кабинет via pc',
      });
    } finally {
      config.voice.station = previousStation;
    }

    expect(calls).toEqual([{
      method: 'voice.say',
      params: { text: 'проверка', station: 'кабинет' },
    }]);
  });
});

describe('выбор колонки по комнате', () => {
  const original = { ...config.voice };
  const kitchen = {
    clientId: 'kitchen-bridge', deviceId: 'kitchen-speaker', host: '192.0.2.10', port: 1961,
    platform: 'yandexmidi', label: 'Миди',
  };
  const office = {
    clientId: 'office-bridge', deviceId: 'office-speaker', host: '192.0.2.20', port: 1961,
    platform: 'yandexmidi', label: 'Станция',
  };
  const call = jest.fn(async () => ({ station: 'Станция', clientId: 'office-bridge' }));
  const voice = new VoiceService({
    hasCapability: () => true,
    stations: () => [kitchen, office],
    call,
  });

  beforeEach(() => {
    call.mockClear();
    config.voice.station = 'office-speaker';
    config.voice.stations = 'kitchen-speaker:192.0.2.10:1961:yandexmidi:Миди,office-speaker:192.0.2.20:1961:yandexmidi:Станция';
    config.voice.stationRooms = '{"kitchen-speaker":"Кухня","office-speaker":"Кабинет"}';
    resetStationCache();
  });

  afterEach(() => {
    Object.assign(config.voice, original);
    resetStationCache();
  });

  it('передаёт стабильный ID клиенту, который видит станцию в комнате', async () => {
    await expect(voice.speak('проверка', '  КАБИНЕТ  ')).resolves.toMatchObject({ ok: true });
    expect(call).toHaveBeenCalledWith(
      'voice.say', { text: 'проверка', station: 'office-speaker' }, { clientId: 'office-bridge' },
    );
    await expect(voice.stations()).resolves.toEqual([
      expect.objectContaining({ deviceId: 'kitchen-speaker', room: 'Кухня', label: 'Миди' }),
      expect.objectContaining({ deviceId: 'office-speaker', room: 'Кабинет', label: 'Станция' }),
    ]);
  });

  it('при нескольких колонках выбирает закреплённый ID или сообщает о неоднозначности', async () => {
    config.voice.stationRooms = '{"kitchen-speaker":"Кабинет","office-speaker":"Кабинет"}';
    await expect(voice.speak('проверка', 'кабинет')).resolves.toMatchObject({ ok: true });
    expect(call).toHaveBeenCalledWith(
      'voice.say', { text: 'проверка', station: 'office-speaker' }, { clientId: 'office-bridge' },
    );

    config.voice.station = 'another-speaker';
    call.mockClear();
    await expect(voice.speak('проверка', 'кабинет')).resolves.toMatchObject({
      ok: false,
      detail: expect.stringMatching(/неоднозначно/),
    });
    expect(call).not.toHaveBeenCalled();
  });

  it('сохраняет приоритет настроенного имени над названием комнаты', async () => {
    config.voice.stationNames = 'kitchen-speaker:Кабинет';
    await voice.speak('проверка', 'кабинет');
    expect(call).toHaveBeenCalledWith(
      'voice.say', { text: 'проверка', station: 'kitchen-speaker' }, { clientId: 'kitchen-bridge' },
    );
  });

  it('находит комнату и в локальном списке голосового клиента', async () => {
    await expect(resolveStation('кАбИнЕт')).resolves.toMatchObject({
      deviceId: 'office-speaker',
      label: 'Станция',
      room: 'Кабинет',
    });
  });
});
