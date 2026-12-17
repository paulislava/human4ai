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
  it('выполняет команду Салюта единожды даже при двух одновременных запросах', async () => {
    const speakSalute = jest.fn(async () => {});
    const handler = new VoiceCommandHandler({
      resolveStation: jest.fn(), speak: jest.fn(), speakSalute,
    } as ConstructorParameters<typeof VoiceCommandHandler>[0]);
    const message = {
      ...request, method: 'salute.say_local', params: {
        text: 'Готово', deadline: Date.now() + 10000,
        command: { serial: 's', product: 'mini', token: 'fixture', certificate: 'fixture', sourceId: 'client', expiresAt: Date.now() + 20000 },
      },
    };
    const replies = jest.fn();
    await Promise.all([handler.handle(message, replies), handler.handle(message, replies)]);
    expect(speakSalute).toHaveBeenCalledTimes(1);
    expect(replies.mock.calls.filter(([reply]) => reply.type === 'response').map(([reply]) => reply.result))
      .toEqual([{ delivery: 'accepted' }, { delivery: 'accepted' }]);
  });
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
