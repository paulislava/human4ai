const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { mkdtemp, rm, writeFile } = require('node:fs/promises');
const { createServer } = require('node:http');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { test } = require('node:test');
const { WebSocketServer } = require('ws');

test('the installed collector connects and reconnects by WebSocket independently of its completion poll', async () => {
  const settingsDir = await mkdtemp(join(tmpdir(), 'daily-agenda-test-'));
  const completionRequests = [];
  const liveRequests = [];
  let firstPoll;
  let resolvePolls;
  const twoPolls = new Promise((resolve) => { resolvePolls = resolve; });
  const server = createServer((request, response) => {
    if (request.url === '/api/daily-agenda/reminders/completions/next') {
      completionRequests.push({ method: request.method, authorization: request.headers.authorization, refresh: request.headers['x-daily-agenda-refresh'] });
      if (completionRequests.length === 1 && liveRequests.length < 2) {
        // Hold the HTTP poll so it cannot be the mechanism driving the live connection.
        firstPoll = response;
        return;
      }
      if (completionRequests.length === 2) resolvePolls();
    }
    response.writeHead(204).end();
  });
  const sockets = new WebSocketServer({ server });
  sockets.on('connection', (socket, request) => {
    liveRequests.push({ url: request.url, method: request.method, authorization: request.headers.authorization });
    if (liveRequests.length === 1) {
      socket.close(1001);
    } else if (liveRequests.length === 2) {
      socket.send(JSON.stringify({ refresh: 'a'.repeat(64) }));
      firstPoll?.writeHead(204).end();
    }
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
        client.once('exit', (code) => reject(new Error('Client exited during the watch test, status ' + code)));
        deadline = setTimeout(() => reject(new Error(
          'Expected two live connections and two completion polls; observed ' + liveRequests.length + ' and ' + completionRequests.length,
        )), 12000);
      }),
    ]);
    assert.deepEqual(liveRequests, Array.from({ length: 2 }, () => ({
      url: '/api/daily-agenda/live', method: 'GET', authorization: 'Bearer test-only-token',
    })));
    assert.deepEqual(completionRequests, Array.from({ length: 2 }, () => ({
      method: 'GET', authorization: 'Bearer test-only-token', refresh: undefined,
    })));
  } finally {
    clearTimeout(deadline);
    client?.kill();
    for (const socket of sockets.clients) socket.terminate();
    sockets.close();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    await rm(settingsDir, { recursive: true, force: true });
  }
});

test('the live collector reconnects when an apparently open socket stops answering pings', async () => {
  const settingsDir = await mkdtemp(join(tmpdir(), 'daily-agenda-heartbeat-test-'));
  const server = createServer((_request, response) => response.writeHead(204).end());
  const sockets = new WebSocketServer({ server, autoPong: false });
  let resolveReconnect;
  const reconnected = new Promise((resolve) => { resolveReconnect = resolve; });
  let connections = 0;
  let firstSocketPings = 0;
  sockets.on('connection', (socket) => {
    if (++connections === 1) {
      socket.on('ping', () => { firstSocketPings++; });
    } else {
      resolveReconnect();
    }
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
      reconnected,
      new Promise((_, reject) => {
        client.once('error', reject);
        client.once('exit', (code) => reject(new Error('Client detached before reconnecting, status ' + code)));
        deadline = setTimeout(() => reject(new Error(
          'Expected reconnection after missed pong; observed ' + connections + ' connections and ' + firstSocketPings + ' pings',
        )), 27000);
      }),
    ]);
    assert.equal(firstSocketPings, 1);
  } finally {
    clearTimeout(deadline);
    client?.kill();
    for (const socket of sockets.clients) socket.terminate();
    sockets.close();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    await rm(settingsDir, { recursive: true, force: true });
  }
});
