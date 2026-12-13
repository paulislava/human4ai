import assert from 'node:assert/strict';
import { once } from 'node:events';
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, utimesSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';

const executor = await import('./executor.mjs').catch(error => {
  if (error.code === 'ERR_MODULE_NOT_FOUND' && error.url === new URL('./executor.mjs', import.meta.url).href) return {};
  throw error;
});
const id = 'plan-1';
const sessionId = '85b37713-f076-4bcd-9851-85a184140693';
const plan = 'Обновить файлы приложения.\nПроверить `тест` и $(не команда).';
const statusEndpoint = '/api/codex/plans/execution';

async function fixture(t, options = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'human4ai-execution-test-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const workspace = join(root, 'workspace');
  const profile = join(root, '.codex');
  const stateFile = join(profile, 'state_5.sqlite');
  const historyFile = join(profile, 'thread_history_1.sqlite');
  const rollout = join(profile, 'sessions', 'run.jsonl');
  mkdirSync(workspace);
  mkdirSync(join(profile, 'sessions'), { recursive: true });
  const resultFile = join(root, 'execution-result.json');
  const receivedFile = join(root, 'invocation.json');
  const binary = join(root, 'codex-proxy');
  writeFileSync(binary, `#!${process.execPath}
const fs = require('node:fs');
const invocation = { argv:process.argv.slice(2), cwd:process.cwd(), profile:process.env.CODEX_HOME, input:fs.readFileSync(0,'utf8') };
fs.writeFileSync(${JSON.stringify(receivedFile)}, JSON.stringify(invocation));
`, { mode: 0o700 });
  const state = new DatabaseSync(stateFile);
  state.exec('CREATE TABLE threads (id TEXT PRIMARY KEY, cwd TEXT, rollout_path TEXT, source TEXT)');
  state.prepare('INSERT INTO threads VALUES (?, ?, ?, ?)').run(sessionId, workspace, rollout, 'vscode');
  state.close();
  const history = new DatabaseSync(historyFile);
  history.exec(`
    CREATE TABLE thread_turns (thread_id TEXT, turn_id TEXT, rollout_ordinal INTEGER, status TEXT,
      error_json TEXT, started_at INTEGER, completed_at INTEGER, duration_ms INTEGER)
  `);
  const past = new Date(Date.now() - 30_000);
  const second = Math.trunc(past.getTime() / 1000);
  history.prepare('INSERT INTO thread_turns VALUES (?, ?, 1, ?, NULL, ?, ?, 2000)').run(
    sessionId, 'turn-1', options.active ? 'inProgress' : 'completed', second - 2, options.active ? null : second,
  );
  history.close();
  writeFileSync(rollout, JSON.stringify({
    timestamp: past.toISOString(), type: 'event_msg',
    payload: { type: options.active ? 'task_started' : 'task_complete', turn_id: 'turn-1' },
  }) + '\n');
  utimesSync(rollout, past, past);
  const requests = [];
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    requests.push([req.method, req.url, req.headers.authorization, body ? JSON.parse(body) : null]);
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname === statusEndpoint) {
      const after = url.searchParams.get('after');
      if (after && after !== options.head?.id) return res.writeHead(204).end();
      res.setHeader('Content-Type', 'application/json');
      const job = { id, sessionId, profile: 'codex', plan, model: 'untrusted-remote-model' };
      res.end(JSON.stringify(!after && options.head ? { ...job, ...options.head } : job));
    } else if (req.url.endsWith('/claim')) {
      options.onClaim?.(rollout);
      res.writeHead(options.claimStatus ?? 204).end();
    } else {
      res.writeHead(options.resultStatus?.() ?? 204).end();
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const settings = {
    endpoint: 'http://127.0.0.1:' + server.address().port,
    executionToken: 'fixture-executor',
    executionModel: 'local-model',
    codexPath: binary,
    profileRoots: [root],
  };
  return { settings, workspace, profile, rollout, requests, receivedFile, resultFile };
}

test('claims an approved plan before resuming only the specified local profile with the locally chosen model', async t => {
  const f = await fixture(t);
  assert.ok(executor.executionPoll, 'Plan execution is unavailable');
  await executor.executionPoll(f.settings, f.resultFile)();
  assert.deepEqual(f.requests, [
    ['GET', statusEndpoint, 'Bearer fixture-executor', null],
    ['POST', statusEndpoint + '/' + id + '/claim', 'Bearer fixture-executor', null],
    ['POST', statusEndpoint + '/' + id + '/result', 'Bearer fixture-executor', { status: 'completed' }],
  ]);
  const invocation = JSON.parse(readFileSync(f.receivedFile, 'utf8'));
  assert.deepEqual(invocation.argv, ['exec', 'resume', '--model', 'local-model', sessionId, '-']);
  assert.equal(invocation.profile, f.profile);
  assert.equal(invocation.cwd, f.workspace);
  assert.ok(invocation.input.includes(plan));
  assert.equal(existsSync(f.resultFile), false);
});

test('defers a plan whose original local thread has an unfinished turn', async t => {
  const f = await fixture(t, { active: true });
  assert.ok(executor.executionPoll, 'Plan execution is unavailable');
  await executor.executionPoll(f.settings, f.resultFile)();
  assert.deepEqual(f.requests, [
    ['GET', statusEndpoint, 'Bearer fixture-executor', null],
    ['GET', statusEndpoint + '?after=' + id, 'Bearer fixture-executor', null],
  ]);
  assert.equal(existsSync(f.receivedFile), false);
});

test('defers a plan while the original rollout has a writer even after a terminal turn', {
  skip: process.platform !== 'darwin',
}, async t => {
  const f = await fixture(t);
  assert.ok(executor.executionPoll, 'Plan execution is unavailable');
  const writer = openSync(f.rollout, 'a');
  try {
    await executor.executionPoll(f.settings, f.resultFile)();
    assert.deepEqual(f.requests, [
      ['GET', statusEndpoint, 'Bearer fixture-executor', null],
      ['GET', statusEndpoint + '?after=' + id, 'Bearer fixture-executor', null],
    ]);
    assert.equal(existsSync(f.receivedFile), false);
  } finally {
    closeSync(writer);
  }
});

test('continues to an eligible approved plan behind a job for an unavailable profile', async t => {
  const f = await fixture(t, { head: { id: 'unavailable', profile: 'missing-profile' } });
  assert.ok(executor.executionPoll, 'Plan execution is unavailable');
  await executor.executionPoll(f.settings, f.resultFile)();
  assert.deepEqual(f.requests, [
    ['GET', statusEndpoint, 'Bearer fixture-executor', null],
    ['GET', statusEndpoint + '?after=unavailable', 'Bearer fixture-executor', null],
    ['POST', statusEndpoint + '/' + id + '/claim', 'Bearer fixture-executor', null],
    ['POST', statusEndpoint + '/' + id + '/result', 'Bearer fixture-executor', { status: 'completed' }],
  ]);
});

test('a lost claim never launches Codex', async t => {
  const f = await fixture(t, { claimStatus: 503 });
  assert.ok(executor.executionPoll, 'Plan execution is unavailable');
  await assert.rejects(executor.executionPoll(f.settings, f.resultFile)(), /claim.*503/i);
  assert.equal(existsSync(f.receivedFile), false);
  assert.equal(f.requests.length, 2);
});

test('checks for a new writer after claim and retries only the previously recorded failure result', async t => {
  let posted = 0;
  const f = await fixture(t, {
    onClaim: path => writeFileSync(path, JSON.stringify({
      timestamp: new Date().toISOString(), type: 'event_msg', payload: { type: 'task_started', turn_id: 'turn-2' },
    }) + '\n'),
    resultStatus: () => ++posted === 1 ? 503 : 204,
  });
  assert.ok(executor.executionPoll, 'Plan execution is unavailable');
  await assert.rejects(executor.executionPoll(f.settings, f.resultFile)(), /result.*503/i);
  assert.equal(existsSync(f.resultFile), true);
  assert.equal(existsSync(f.receivedFile), false);
  await executor.executionPoll(f.settings, f.resultFile)();
  assert.deepEqual(f.requests.slice(2), Array(2).fill(
    ['POST', statusEndpoint + '/' + id + '/result', 'Bearer fixture-executor', { status: 'failed', reason: 'thread_changed' }],
  ));
  assert.equal(existsSync(f.resultFile), false);
  assert.equal(existsSync(f.receivedFile), false);
});

test('retires a local result that the server no longer recognizes', async t => {
  const f = await fixture(t, { resultStatus: () => 404 });
  assert.ok(executor.executionPoll, 'Plan execution is unavailable');
  await executor.executionPoll(f.settings, f.resultFile)();
  assert.equal(existsSync(f.resultFile), false);
  assert.equal(f.requests.at(-1)[1], statusEndpoint + '/' + id + '/result');
});
