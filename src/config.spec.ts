describe('Telegram proxy config', () => {
  test.each([
    ['http://fixture.example:80', 80],
    ['http://fixture.example', 3128],
    ['https://fixture.example', 443],
  ])('keeps the expected port for %s', (proxy, port) => {
    const original = process.env.TELEGRAM_PROXY;
    process.env.TELEGRAM_PROXY = proxy;
    try {
      jest.isolateModules(() => {
        const { config } = require('./config') as typeof import('./config');
        expect(config.telegram.proxy.port).toBe(port);
      });
    } finally {
      if (original === undefined) delete process.env.TELEGRAM_PROXY;
      else process.env.TELEGRAM_PROXY = original;
    }
  });
});
