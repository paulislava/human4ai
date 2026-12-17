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
});
