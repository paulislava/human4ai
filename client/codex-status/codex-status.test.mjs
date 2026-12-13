import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, test } from 'node:test';

const collector = await import('./collect.mjs').catch(error => {
  if (error.code === 'ERR_MODULE_NOT_FOUND' && error.url === new URL('./collect.mjs', import.meta.url).href) return {};
  throw error;
});
const presentation = await import('./office.mjs').catch(error => {
  if (error.code === 'ERR_MODULE_NOT_FOUND' && error.url === new URL('./office.mjs', import.meta.url).href) return {};
  throw error;
});

const now = Date.parse('2026-12-12T20:00:00Z');
const hour = 3_600_000;
const folder = mkdtempSync(join(tmpdir(), 'human4ai-codex-status-'));
after(() => rmSync(folder, { recursive: true, force: true }));

function makeProfile(name, threads, turns, goals, spawned = []) {
  const home = join(folder, name);
  mkdirSync(join(home, 'sessions'), { recursive: true });
  const state = new DatabaseSync(join(home, 'state_5.sqlite'));
  state.exec(`
    CREATE TABLE threads (id TEXT PRIMARY KEY, rollout_path TEXT, cwd TEXT, source TEXT,
      thread_source TEXT, attached_thread_parent_id TEXT, title TEXT, name TEXT, first_user_message TEXT,
      preview TEXT, updated_at INTEGER, updated_at_ms INTEGER);
    CREATE TABLE thread_spawn_edges (child_thread_id TEXT PRIMARY KEY)
  `);
  const insertThread = state.prepare('INSERT INTO threads VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
  for (const row of threads) {
    const { id, source = 'vscode', threadSource = 'user', attachedParent = null, title = 'PRIVATE_PROMPT',
      name = null, cwd = 'C:\\Users\\sensitive-user\\Projects\\example', updated = now } = row;
    const rollout = row.rolloutPath ?? join(home, 'sessions', id + '.jsonl');
    if (row.events) {
      writeFileSync(rollout, row.events.map(x => typeof x === 'string' ? x : JSON.stringify(x)).join('\n') + '\n');
      utimesSync(rollout, new Date(now), new Date(now));
    }
    insertThread.run(id, rollout, cwd, source, threadSource, attachedParent, title, name,
      'PRIVATE_PROMPT', 'PRIVATE_PROMPT', updated / 1000, updated);
  }
  for (const id of spawned) state.prepare('INSERT INTO thread_spawn_edges VALUES (?)').run(id);
  state.close();

  const history = new DatabaseSync(join(home, 'thread_history_1.sqlite'));
  history.exec(`
    CREATE TABLE thread_turns (thread_id TEXT, turn_id TEXT, rollout_ordinal INTEGER, status TEXT,
      error_json TEXT, started_at INTEGER, completed_at INTEGER, duration_ms INTEGER)
  `);
  const insertTurn = history.prepare('INSERT INTO thread_turns VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
  for (const [id, ordinal, status, started, ended, duration, error = null] of turns) {
    insertTurn.run(id, 'turn-' + ordinal, ordinal, status, error && JSON.stringify(error),
      started && started / 1000, ended && ended / 1000, duration);
  }
  history.close();

  const goalsDb = new DatabaseSync(join(home, 'goals_1.sqlite'));
  goalsDb.exec(`
    CREATE TABLE thread_goals (thread_id TEXT PRIMARY KEY, status TEXT, time_used_seconds INTEGER,
      updated_at_ms INTEGER, objective TEXT)
  `);
  for (const [id, status, duration, time] of goals) {
    goalsDb.prepare('INSERT INTO thread_goals VALUES (?, ?, ?, ?, ?)').run(id, status, duration, time, 'PRIVATE_OBJECTIVE');
  }
  goalsDb.close();
  return home;
}

function event(time, payload) {
  return { timestamp: new Date(time).toISOString(), type: 'event_msg', payload };
}

test('publishes only real runs within 24 hours, joins goals, excludes subagents, and deduplicates profiles', () => {
  const first = makeProfile('mac-codex', [
    { id: 'failed', name: 'Сборка TV' },
    { id: 'renamed', name: 'Renamed today' },
    { id: 'no-run' },
    { id: 'child-source', source: '{"subagent":{"thread_spawn":{"parent_thread_id":"failed"}}}' },
    { id: 'child-edge' },
    { id: 'child-attached', attachedParent: 'failed' },
    { id: 'same', title: 'Generated title' },
    { id: 'active-turn', cwd: '/private/path/app' },
  ], [
    ['failed', 0, 'completed', now - 4 * hour, now - 4 * hour + 5_000, 5_000],
    ['failed', 1, 'failed', now - 3 * hour, now - 3 * hour + 15_000, 15_000, {
      codexErrorInfo: { httpConnectionFailed: { httpStatusCode: 502 } }, message: 'PRIVATE_ERROR',
    }],
    ['renamed', 0, 'completed', now - 25 * hour, now - 25 * hour + 5_000, 5_000],
    ['child-source', 0, 'completed', now - hour, now - hour + 1_000, 1_000],
    ['child-edge', 0, 'completed', now - hour, now - hour + 1_000, 1_000],
    ['child-attached', 0, 'completed', now - hour, now - hour + 1_000, 1_000],
    ['same', 0, 'completed', now - 2 * hour, now - 2 * hour + 5_000, 5_000],
    ['active-turn', 0, 'inProgress', now - 4_000, null, null],
  ], [
    ['failed', 'active', 321, now - 4 * hour],
    ['renamed', 'paused', 123, now],
  ], ['child-edge']);
  const second = makeProfile('mac-sokrat', [
    { id: 'same', name: 'New copy' },
    { id: 'sokrat', name: 'Boundary', cwd: '/private/team/tools' },
  ], [
    ['same', 0, 'completed', now - hour, now - hour + 1_000, 1_000],
    ['sokrat', 0, 'interrupted', now - 24 * hour - 1_000, now - 24 * hour, 1_000],
  ], []);
  const result = collector.collectSnapshot?.([
    { name: 'codex', home: first },
    { name: 'codex-sokrat', home: second },
  ], now);

  assert.deepEqual(result, {
    collectedAt: now,
    sessions: [
      {
        id: 'active-turn', title: 'Сессия Codex', profile: 'codex', project: 'app',
        lastActivityAt: now - 4_000, turnStatus: 'in_progress',
      },
      {
        id: 'same', title: 'New copy', profile: 'codex-sokrat', project: 'example',
        lastActivityAt: now - hour + 1_000, turnStatus: 'completed', turnDurationSeconds: 1,
      },
      {
        id: 'failed', title: 'Сборка TV', profile: 'codex', project: 'example',
        lastActivityAt: now - 3 * hour + 15_000, goalStatus: 'active', goalDurationSeconds: 321,
        turnStatus: 'failed', turnDurationSeconds: 15, stopReason: 'connection_error',
      },
      {
        id: 'sokrat', title: 'Boundary', profile: 'codex-sokrat', project: 'tools',
        lastActivityAt: now - 24 * hour, turnStatus: 'interrupted', turnDurationSeconds: 1, stopReason: 'interrupted',
      },
    ],
  });
});

test('uses only lifecycle metadata from rollouts when a projection is missing or stale', () => {
  const external = join(folder, 'outside.jsonl');
  writeFileSync(external, JSON.stringify(event(now - 1_000, { type: 'task_complete', turn_id: 'external' })) + '\n');
  const home = makeProfile('legacy', [
    { id: 'outside', rolloutPath: external },
    { id: 'recently-edited', events: [
      event(now - 26 * hour, { type: 'task_complete', turn_id: 'old', duration_ms: 10_000 }),
      event(now, { type: 'user_message', message: 'PRIVATE_PROMPT' }),
    ] },
    { id: 'legacy-run', name: 'Новая задача', events: [
      event(now - 30_000, { type: 'task_started', turn_id: 'latest' }),
      '{"timestamp":"truncated',
      event(now - 20_000, { type: 'task_complete', turn_id: 'latest', duration_ms: 9_500,
        last_agent_message: 'PRIVATE_OUTPUT', error: { codex_error_info: 'UsageLimitExceeded', message: 'PRIVATE_ERROR' } }),
    ] },
    { id: 'goal-limit', name: 'Проверка', events: [
      event(now - 40_000, { type: 'task_started', turn_id: 'latest' }),
      event(now - 35_000, { type: 'task_complete', turn_id: 'latest', duration_ms: 5_000 }),
    ] },
  ], [
    ['legacy-run', 0, 'completed', now - 2 * hour, now - 2 * hour + 1_000, 1_000],
  ], [
    ['goal-limit', 'budget_limited', 17, now - 34_000],
  ]);
  const snapshot = collector.collectSnapshot?.([{ name: 'codex', home }], now);
  assert.deepEqual(snapshot?.sessions, [
    {
      id: 'legacy-run', title: 'Новая задача', project: 'example', profile: 'codex',
      lastActivityAt: now - 20_000, turnStatus: 'failed', turnDurationSeconds: 10, stopReason: 'usage_limit',
    },
    {
      id: 'goal-limit', title: 'Проверка', project: 'example', profile: 'codex',
      lastActivityAt: now - 35_000, goalStatus: 'budget_limited', goalDurationSeconds: 17,
      turnStatus: 'completed', turnDurationSeconds: 5, stopReason: 'budget_limit',
    },
  ]);
  assert.doesNotMatch(JSON.stringify(snapshot), /PRIVATE_|sensitive-user|outside.jsonl/);
});

test('uploads a snapshot to the source-specific PUT endpoint using a bearer token', async () => {
  if (!collector.uploadSnapshot) assert.fail('Snapshot uploads are unavailable');
  const requests = [];
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    requests.push([req.method, req.url, req.headers.authorization, JSON.parse(body)]);
    res.writeHead(204).end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const snapshot = { collectedAt: now, sessions: [] };
  try {
    await collector.uploadSnapshot({
      endpoint: 'http://127.0.0.1:' + server.address().port,
      source: 'desktop', token: 'fixture-token',
    }, snapshot);
    assert.deepEqual(requests, [['PUT', '/api/codex/snapshots/desktop', 'Bearer fixture-token', snapshot]]);
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});


test('watch mode fetches an authenticated refresh and uploads a fresh snapshot without waiting five hours', async () => {
  const home = makeProfile('watch-profile', [], [], []);
  const directory = join(folder, 'watch');
  mkdirSync(directory);
  writeFileSync(join(directory, 'last-collection'), String(Date.now()));
  const requests = [];
  const refreshId = 'a'.repeat(64);
  let uploaded;
  const complete = new Promise(resolve => { uploaded = resolve; });
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    requests.push([req.method, req.url, req.headers.authorization, body && JSON.parse(body)]);
    if (req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ refreshId }));
    } else {
      res.writeHead(204).end();
      uploaded();
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const settings = join(directory, 'settings.json');
  writeFileSync(settings, JSON.stringify({
    source: 'mac', endpoint: 'http://127.0.0.1:' + server.address().port,
    token: 'fixture-token', profileRoots: [home],
  }));
  const child = spawn(process.execPath, [fileURLToPath(new URL('./run-collector.mjs', import.meta.url)), settings, '--watch']);
  try {
    await Promise.race([
      complete,
      once(child, 'exit').then(([code]) => { throw new Error('Collector exited before refresh: ' + code); }),
      new Promise((_, reject) => setTimeout(() => reject(new Error('Refresh timed out')), 3000)),
    ]);
    assert.equal(requests[0][0], 'GET');
    assert.equal(requests[0][1], '/api/codex/snapshots/mac/refresh');
    assert.equal(requests[0][2], 'Bearer fixture-token');
    assert.equal(requests[1][0], 'PUT');
    assert.equal(requests[1][1], '/api/codex/snapshots/mac');
    assert.equal(requests[1][2], 'Bearer fixture-token');
    assert.equal(requests[1][3].refreshId, refreshId);
    assert.deepEqual(requests[1][3].sessions, []);
  } finally {
    child.kill();
    await new Promise(resolve => server.close(resolve));
  }
});


test('watch mode retries a failed upload with the same pending refresh', { timeout: 15000 }, async () => {
  const home = makeProfile('watch-retry-profile', [], [], []);
  const directory = join(folder, 'watch-retry');
  mkdirSync(directory);
  writeFileSync(join(directory, 'last-collection'), String(Date.now()));
  const refreshId = 'b'.repeat(64);
  const uploads = [];
  let done;
  const completed = new Promise(resolve => { done = resolve; });
  const server = createServer(async (req, res) => {
    if (req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ refreshId }));
      return;
    }
    let body = '';
    for await (const chunk of req) body += chunk;
    uploads.push(JSON.parse(body));
    res.writeHead(uploads.length === 1 ? 503 : 204).end();
    if (uploads.length === 2) done();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const settings = join(directory, 'settings.json');
  writeFileSync(settings, JSON.stringify({
    source: 'desktop', endpoint: 'http://127.0.0.1:' + server.address().port,
    token: 'fixture-token', profileRoots: [home],
  }));
  const child = spawn(process.execPath, [fileURLToPath(new URL('./run-collector.mjs', import.meta.url)), settings, '--watch']);
  try {
    await Promise.race([
      completed,
      once(child, 'exit').then(([code]) => { throw new Error('Collector exited before retry: ' + code); }),
    ]);
    assert.deepEqual(uploads.map(snapshot => snapshot.refreshId), [refreshId, refreshId]);
  } finally {
    child.kill();
    await new Promise(resolve => server.close(resolve));
  }
});

test('watch mode retains scheduled collection against an older server', { timeout: 5000 }, async () => {
  const home = makeProfile('watch-legacy-profile', [], [], []);
  const directory = join(folder, 'watch-legacy');
  mkdirSync(directory);
  const methods = [];
  let done;
  const completed = new Promise(resolve => { done = resolve; });
  const server = createServer(async (req, res) => {
    methods.push(req.method);
    for await (const _ of req) { /* consume body */ }
    res.writeHead(req.method === 'GET' ? 404 : 204).end();
    if (req.method === 'PUT') done();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const settings = join(directory, 'settings.json');
  writeFileSync(settings, JSON.stringify({
    source: 'mac', endpoint: 'http://127.0.0.1:' + server.address().port,
    token: 'fixture-token', profileRoots: [home],
  }));
  const child = spawn(process.execPath, [fileURLToPath(new URL('./run-collector.mjs', import.meta.url)), settings, '--watch']);
  try {
    await Promise.race([
      completed,
      once(child, 'exit').then(([code]) => { throw new Error('Collector exited before scheduled upload: ' + code); }),
    ]);
    assert.deepEqual(methods, ['GET', 'PUT']);
  } finally {
    child.kill();
    await new Promise(resolve => server.close(resolve));
  }
});

test('office applies authenticated presentation commands once, with retry and a same-origin presentation URL', async () => {
  if (!presentation.pollOffice) assert.fail('Office presentation polling is unavailable');
  const origin = 'https://human4ai.example';
  const requested = [];
  const applied = [];
  const commands = [
    { revision: '1', action: 'open', url: origin + '/dashboard/codex/open?ticket=fixture' },
    { revision: '1', action: 'open', url: origin + '/dashboard/codex/open?ticket=retry' },
    { revision: '2', action: 'open', url: 'https://other.example/dashboard/codex/open?ticket=wrong' },
    { revision: '3', action: 'close' },
    null,
  ];
  const fetchCommand = async (url, init) => {
    requested.push([url.toString(), init.headers.Authorization]);
    const command = commands.shift();
    return command ? Response.json(command) : new Response(null, {status: 204});
  };
  let firstOpen = true;
  const browser = {
    async open(url) {
      if (firstOpen) {
        firstOpen = false;
        throw new Error('Failed to launch');
      }
      applied.push(['open', url]);
    },
    async close() { applied.push(['close']); },
  };
  const poll = presentation.pollOffice({ endpoint: origin, source: 'desktop', token: 'fixture-token' }, browser, fetchCommand);
  await assert.rejects(poll(), /launch/);
  await poll();
  await assert.rejects(poll(), /presentation URL/);
  await poll();
  await poll();
  const target = origin + '/api/codex/presentations/office/command';
  assert.deepEqual(requested, [
    [target, 'Bearer fixture-token'],
    [target, 'Bearer fixture-token'],
    [target + '?after=1', 'Bearer fixture-token'],
    [target + '?after=1', 'Bearer fixture-token'],
    [target + '?after=3', 'Bearer fixture-token'],
  ]);
  assert.deepEqual(applied, [['open', origin + '/dashboard/codex/open?ticket=retry'], ['close']]);
});
