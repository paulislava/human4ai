import express from 'express';
import { once } from 'node:events';
import { createMcpRouter } from './mcp';
import { config } from './config';
import { TelegramClient } from './telegram';
import { VoiceService } from './voice/voice.service';

describe('дублирование уведомлений через MCP', () => {
  const oldToken = config.mcp.token;
  const oldAlsoTelegram = config.voice.alsoTelegram;

  beforeEach(() => {
    config.mcp.token = 'test-notice';
    config.voice.alsoTelegram = true;
    jest.spyOn(TelegramClient.prototype, 'isConfigured').mockReturnValue(true);
  });

  afterEach(() => {
    config.mcp.token = oldToken;
    config.voice.alsoTelegram = oldAlsoTelegram;
    jest.restoreAllMocks();
  });

  async function notify(voice: VoiceService, arguments_: Record<string, unknown> = {}) {
    const app = express();
    app.use(express.json());
    app.use(createMcpRouter({} as Parameters<typeof createMcpRouter>[0], voice));
    const server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    try {
      const port = (server.address() as {port: number}).port;
      const response = await fetch(`http://127.0.0.1:${port}/mcp`, {
        method: 'POST',
        headers: { 'authorization': 'Bearer test-notice', 'content-type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0', id: 1, method: 'tools/call',
          params: { name: 'alice_say', arguments: { text: 'Сборка готова', station: 'гостиная', ...arguments_ } },
        }),
      });
      expect(response.status).toBe(200);
      return (await response.json()).result;
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }

  it('отправляет одно и то же уведомление на колонку и в Telegram', async () => {
    const send = jest.spyOn(TelegramClient.prototype, 'sendMessage').mockResolvedValue();
    const voice = new VoiceService();
    const speak = jest.spyOn(voice, 'speak').mockResolvedValue({ ok: true, detail: 'гостиная' });

    expect((await notify(voice)).structuredContent).toEqual({
      ok: true, station: 'гостиная', telegram: 'sent',
    });
    expect(speak).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith('Сборка готова');
  });

  it('сообщает об успехе Telegram при отказе колонки', async () => {
    jest.spyOn(TelegramClient.prototype, 'sendMessage').mockResolvedValue();
    const voice = new VoiceService();
    jest.spyOn(voice, 'speak').mockResolvedValue({ ok: false, detail: 'колонка офлайн' });

    expect((await notify(voice)).structuredContent).toMatchObject({ ok: false, telegram: 'sent' });
  });

  it('при отключённом дублировании не отправляет сообщение', async () => {
    const send = jest.spyOn(TelegramClient.prototype, 'sendMessage').mockResolvedValue();
    const voice = new VoiceService();
    jest.spyOn(voice, 'speak').mockResolvedValue({ ok: true, detail: 'гостиная' });

    expect((await notify(voice, { also_telegram: false })).structuredContent).toMatchObject({
      ok: true, telegram: 'disabled',
    });
    expect(send).not.toHaveBeenCalled();
  });
});
