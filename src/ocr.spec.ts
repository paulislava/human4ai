import Database from 'better-sqlite3';
import { request, Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { TaskStore } from './db';
import type { CaptchaOrchestrator } from './orchestrator';
import type { AskService, AskStore } from './asks';

const image = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jT7wAAAAASUVORK5CYII=';
const credentials = { key: 'ocr-unit-test-key', client: 'ocr-unit-test-client' };

function providerResult(kind: string, text: string): Response {
  return Response.json({
    status: 'completed',
    output: [
      { type: 'reasoning', summary: [] },
      {
        type: 'message',
        role: 'assistant',
        content: [{ type: 'output_text', text: JSON.stringify({ kind, text }) }],
      },
    ],
  });
}

describe('POST /api/ocr', () => {
  const env = process.env;
  let server: Server;
  let upstream: jest.SpyInstance;

  beforeEach(() => {
    jest.resetModules();
    upstream = jest.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Unexpected provider request'));
    process.env = {
      ...env,
      CLIENT_TOKENS: `${credentials.client}:ocr-test`,
      OPENAI_API_KEY: credentials.key,
      OPENAI_MODEL: 'ocr-test-model',
      OPENAI_OCR_TIMEOUT_MS: '1000',
    };
  });

  afterEach(async () => {
    if (server?.listening) {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
    }
    db?.close();
    db = undefined;
    jest.restoreAllMocks();
    process.env = env;
  });

  let db: Database.Database | undefined;

  async function post(body: { image: string } | string, token: string | null = credentials.client) {
    const { createServer } = require('./server') as typeof import('./server');
    db = new Database(':memory:');
    const app = createServer({ db } as TaskStore, {} as CaptchaOrchestrator, {
      store: {} as AskStore,
      service: {} as AskService,
    });
    server = app.listen(0, '127.0.0.1');
    await new Promise<void>((resolve, reject) => {
      server.once('listening', resolve);
      server.once('error', reject);
    });
    const { port } = server.address() as AddressInfo;

    return new Promise<{ status: number | undefined; raw: string }>((resolve, reject) => {
      const req = request({
        host: '127.0.0.1',
        port,
        method: 'POST',
        path: '/api/ocr',
        headers: {
          'Content-Type': 'application/json',
          ...(token ? { 'X-Token': token } : {}),
        },
      }, (res) => {
        let raw = '';
        res.setEncoding('utf8');
        res.on('data', (part: string) => { raw += part; });
        res.on('end', () => resolve({ status: res.statusCode, raw }));
        res.on('error', reject);
      });
      req.on('error', reject);
      req.end(typeof body === 'string' ? body : JSON.stringify(body));
    });
  }

  it.each([image, `data:image/png;base64,${image}`])(
    'returns multiline text from an uploaded image',
    async (inputImage) => {
      const text = 'График работы\nПн–Пт 9:00 — 18:00';
      upstream.mockResolvedValue(providerResult('transcription', text));

      const res = await post({ image: inputImage });

      expect(res.status).toBe(200);
      expect(JSON.parse(res.raw)).toEqual({ text });
      expect(upstream).toHaveBeenCalledTimes(1);
      const [url, req] = upstream.mock.calls[0] as [string, RequestInit];
      expect(url).toBe('https://api.openai.com/v1/responses');
      expect(req).toMatchObject({
        method: 'POST',
        redirect: 'error',
        headers: { Authorization: `Bearer ${credentials.key}` },
      });
      expect(JSON.parse(String(req.body))).toMatchObject({
        model: 'ocr-test-model',
        store: false,
        instructions: expect.stringMatching(/refuse.*CAPTCHA/i),
        input: [{ content: [
          expect.objectContaining({ type: 'input_image', image_url: `data:image/png;base64,${image}` }),
        ] }],
        text: { format: { type: 'json_schema', strict: true } },
      });
    },
  );

  it('preserves an empty transcription for an ordinary image without text', async () => {
    upstream.mockResolvedValue(providerResult('transcription', ''));
    const res = await post({ image });
    expect(res.status).toBe(200);
    expect(JSON.parse(res.raw)).toEqual({ text: '' });
  });

  it('requires valid client authentication before sending an image', async () => {
    const res = await post({ image }, null);
    expect(res.status).toBe(401);
    expect(upstream).not.toHaveBeenCalled();
  });

  it.each(['OPENAI_API_KEY', 'OPENAI_MODEL'] as const)('skips provider when %s is blank', async (name) => {
    process.env[name] = ' ';
    const res = await post({ image });
    expect(res.status).toBe(503);
    expect(upstream).not.toHaveBeenCalled();
  });

  it.each(['https://example.test/photo.png', 'invalid base64!', 'AAAA', `data:image/jpeg;base64,${image}`])(
    'rejects unsupported or invalid image data locally',
    async (inputImage) => {
      const res = await post({ image: inputImage });
      expect(res.status).toBe(400);
      expect(upstream).not.toHaveBeenCalled();
    },
  );

  it('does not expose raw request contents on malformed JSON', async () => {
    const res = await post('{"image": private-image-fragment}');
    expect(res.status).toBe(400);
    expect(JSON.parse(res.raw)).toEqual({ error: expect.any(String) });
    expect(res.raw).not.toContain('private-image-fragment');
    expect(upstream).not.toHaveBeenCalled();
  });

  it('rejects excessively large request bodies before contacting the provider', async () => {
    const res = await post({ image: 'A'.repeat(6 * 1024 * 1024 + 1) });
    expect(res.status).toBe(413);
    expect(JSON.parse(res.raw)).toEqual({ error: expect.any(String) });
    expect(upstream).not.toHaveBeenCalled();
  });

  it('rejects verification challenges even if the provider included text', async () => {
    upstream.mockResolvedValue(providerResult('verification_challenge', 'not-for-delivery'));
    const res = await post({ image });
    expect(res.status).toBe(422);
    expect(res.raw).not.toContain('not-for-delivery');
  });

  it('sanitizes upstream body and credentials on provider HTTP errors', async () => {
    upstream.mockResolvedValue(new Response(`private payload ${credentials.key}`, { status: 429 }));
    const res = await post({ image });
    expect(res.status).toBe(502);
    expect(res.raw).not.toMatch(/private payload|ocr-unit-test-key/);
  });

  it('does not return a partial transcription when the provider did not complete', async () => {
    const result = await providerResult('transcription', 'partial text').json();
    upstream.mockResolvedValue(Response.json({ ...result, status: 'incomplete' }));
    const res = await post({ image });
    expect(res.status).toBe(502);
    expect(res.raw).not.toContain('partial text');
  });

  it('aborts the upstream request when its configured timeout expires', async () => {
    process.env.OPENAI_OCR_TIMEOUT_MS = '10';
    upstream.mockImplementation((_url: string, options: RequestInit) =>
      new Promise((_resolve, reject) => {
        options.signal?.addEventListener('abort', () => reject(options.signal?.reason), { once: true });
      }),
    );
    const res = await post({ image });
    expect(res.status).toBe(504);
    const options = upstream.mock.calls[0][1] as RequestInit;
    expect(options.signal?.aborted).toBe(true);
  });
});
