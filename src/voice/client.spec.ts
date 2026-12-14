import { VoiceCommandHandler } from './client';
import { BridgeRequest } from '../bridge/protocol';

const request: BridgeRequest = {
  type: 'request',
  protocol: 1,
  id: 'command-1',
  method: 'voice.say',
  params: { text: 'сборка готова', station: 'Миди' },
};

describe('VoiceCommandHandler', () => {
  it('подтверждает команду до озвучки и возвращает станцию', async () => {
    const events: string[] = [];
    const handler = new VoiceCommandHandler({
      resolveStation: async () => ({
        deviceId: 'midi', host: '192.168.1.10', port: 1961, platform: 'yandexmidi', label: 'Миди',
      }),
      speak: async () => { events.push('speak'); },
    });

    const messages: unknown[] = [];
    await handler.handle(request, (message) => {
      events.push((message as { type: string }).type);
      messages.push(message);
    });

    expect(events).toEqual(['ack', 'speak', 'response']);
    expect(messages[1]).toMatchObject({ ok: true, result: { station: 'Миди' } });
  });

  it('для точного маршрута отвергает частичное совпадение с другой колонкой', async () => {
    const speak = jest.fn();
    const handler = new VoiceCommandHandler({
      resolveStation: async () => ({ deviceId: 'other', host: 'station', port: 1961, platform: 'speaker', label: 'Миди' }),
      speak,
    });
    const responses: unknown[] = [];
    await handler.handle({ ...request, method: 'voice.say_exact', params: { text: 'Этап', station: 'main' } },
      (message) => responses.push(message));
    expect(responses[1]).toMatchObject({ ok: false, error: 'Выбранная колонка недоступна' });
    expect(speak).not.toHaveBeenCalled();
  });

  it('не произносит повторно уже выполненный request id', async () => {
    const spoken: string[] = [];
    const handler = new VoiceCommandHandler({
      resolveStation: async () => ({
        deviceId: 'midi', host: '192.168.1.10', port: 1961, platform: 'yandexmidi', label: 'Миди',
      }),
      speak: async (_station, text) => { spoken.push(text); },
    });

    await handler.handle(request, () => undefined);
    await handler.handle(request, () => undefined);
    expect(spoken).toEqual(['сборка готова']);
  });
});
