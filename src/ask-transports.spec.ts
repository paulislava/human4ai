import Database from 'better-sqlite3';
import { once } from 'node:events';
import { config } from './config';
import { createServer } from './server';

describe('идентификатор разговора в REST и MCP', () => {
  const mcpToken = config.mcp.token;
  const restToken = 'test-thread-rest';

  beforeEach(() => {
    config.mcp.token = 'test-thread-mcp';
    config.clientTokens.set(restToken, 'client-test');
  });

  afterEach(() => {
    config.mcp.token = mcpToken;
    config.clientTokens.delete(restToken);
  });

  async function ask(transport: 'rest' | 'mcp', threadId: unknown) {
    const create = jest.fn(() => ({ id: 'test-ask', status: 'pending' }));
    const makeAsk = {
      store: { get: () => null },
      service: { create, run: async () => undefined, isAvailable: () => true },
    } as unknown as Parameters<typeof createServer>[2];
    const db = new Database(':memory:');
    const app = createServer({ db } as Parameters<typeof createServer>[0], {} as Parameters<typeof createServer>[1], makeAsk);
    const server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    try {
      const root = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
      const input = { question: 'Какой стенд?', thread_id: threadId };
      const response = await fetch(transport === 'rest' ? root + '/api/ask' : root + '/mcp', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-token': restToken,
          authorization: 'Bearer test-thread-mcp',
        },
        body: JSON.stringify(transport === 'rest' ? input : {
          id: 1, jsonrpc: '2.0', method: 'tools/call',
          params: { name: 'ask_user', arguments: { ...input, channel: 'telegram', wait: 0 } },
        }),
      });
      return { create, status: response.status, cacheControl: response.headers.get('Cache-Control'), body: await response.json() };
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      db.close();
    }
  }

  it.each(['rest', 'mcp'] as const)('передаёт стабильный ID из %s', async (transport) => {
    const result = await ask(transport, 'conversation-123');
    expect(result.create).toHaveBeenCalledWith(expect.objectContaining({
      client: transport === 'rest' ? 'client-test' : 'claude-code',
      threadId: 'conversation-123',
    }));
  });

  it.each(['rest', 'mcp'] as const)('запрещает кэшировать ответы транспорта %s', async (transport) => {
    expect((await ask(transport, 'conversation-123')).cacheControl).toBe('no-store');
  });

  it.each(['rest', 'mcp'] as const)('отклоняет слишком длинный ID из %s', async (transport) => {
    const result = await ask(transport, 'x'.repeat(129));
    expect(result.create).not.toHaveBeenCalled();
    if (transport === 'rest') expect(result.status).toBe(400);
    else expect(result.body.result.isError).toBe(true);
  });
});

test('HEAD не расходует одноразовую ссылку', async () => {
  const consumeSecret = jest.fn().mockReturnValueOnce('test-value').mockReturnValue(null);
  const asks = { store: { consumeSecret } } as unknown as Parameters<typeof createServer>[2];
  const db = new Database(':memory:');
  const app = createServer({ db } as Parameters<typeof createServer>[0], {} as Parameters<typeof createServer>[1], asks);
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/api/secret/test-link`;
    const preview = await fetch(url, { method: 'HEAD' });
    expect(preview.status).toBe(405);
    expect(consumeSecret).not.toHaveBeenCalled();
    expect(await (await fetch(url)).text()).toBe('test-value');
    expect((await fetch(url)).status).toBe(404);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    db.close();
  }
});
