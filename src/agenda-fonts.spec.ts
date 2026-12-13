import { once } from 'node:events';
import { createServer } from './server';

test('serves the bundled Inter and Montserrat font subsets over same-origin routes', async () => {
  const app = createServer({} as Parameters<typeof createServer>[0], {} as Parameters<typeof createServer>[1],
    { store: {}, service: {} } as Parameters<typeof createServer>[2]);
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const root = 'http://127.0.0.1:' + (server.address() as { port: number }).port;
    for (const family of ['inter', 'montserrat']) {
      for (const subset of ['latin', 'cyrillic']) {
        const response = await fetch(root + '/assets/agenda-fonts/' + family + '-' + subset + '.woff2');
        expect(response.status).toBe(200);
        expect(response.headers.get('content-type')).toMatch(/font\/woff2/);
        expect(Buffer.from(await response.arrayBuffer()).subarray(0, 4).toString()).toBe('wOF2');
      }
    }
    expect((await fetch(root + '/assets/agenda-fonts/unknown.woff2')).status).toBe(404);
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});
