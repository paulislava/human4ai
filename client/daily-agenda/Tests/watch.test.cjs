const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { mkdtemp, rm, writeFile } = require('node:fs/promises');
const { createServer } = require('node:http');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { test } = require('node:test');

test('the installed client command polls the authenticated completion queue', async () => {
  const settingsDir = await mkdtemp(join(tmpdir(), 'daily-agenda-test-'));
  const completionRequests = [];
  let resolvePolls;
  const twoPolls = new Promise((resolve) => { resolvePolls = resolve; });
  const server = createServer((request, response) => {
    if (request.url === '/api/daily-agenda/reminders/completions/next') {
      completionRequests.push({ method: request.method, authorization: request.headers.authorization });
      if (completionRequests.length === 2) resolvePolls();
    }
    response.writeHead(204).end();
  });
  let client;
  let deadline;
  try {
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const settings = join(settingsDir, 'settings.json');
    await writeFile(settings, JSON.stringify({
      origin: 'http://127.0.0.1:' + server.address().port,
      token: 'test-only-token',
      sourceNames: [],
    }), { mode: 0o600 });

    client = spawn(process.env.DAILY_AGENDA_TEST_BIN, ['--watch', settings], { stdio: 'ignore' });
    await Promise.race([
      twoPolls,
      new Promise((_, reject) => {
        client.once('error', reject);
        client.once('exit', (code) => reject(new Error('Client exited before polling the queue twice, status ' + code)));
        deadline = setTimeout(() => reject(new Error('Client did not poll the queue twice')), 12000);
      }),
    ]);
    assert.deepEqual(completionRequests, Array.from({ length: 2 }, () => ({
      method: 'GET', authorization: 'Bearer test-only-token',
    })));
  } finally {
    clearTimeout(deadline);
    client?.kill();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    await rm(settingsDir, { recursive: true, force: true });
  }
});
