import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const origin = 'https://human4ai.test';
const server = fileURLToPath(new URL('../plugins/human4ai-control/scripts/private-mcp.mjs', import.meta.url));
const services = {
  '/mcp': {
    key: 'human4ai',
    names: ['ask_user', 'wait_answer', 'cancel_ask', 'alice_say', 'salute_say', 'voice_say', 'telegram_send', 'wait_ci', 'queue_status'],
  },
  '/mcp/smart-home': {
    key: 'smart-home',
    names: [
      'create_pairing_code', 'list_switches', 'get_switch', 'create_switch', 'update_switch',
      'delete_switch', 'set_state', 'reset_state', 'history',
    ],
  },
  '/mcp/codex-status': { key: 'codex-status', names: ['codex_status'] },
  '/mcp/plans': { key: 'plans', names: ['show_plan', 'stage_plan'] },
};
const credentials = Object.fromEntries(Object.values(services).map(({ key }) => [key, `${key}-${'t'.repeat(32)}`]));
const protocolVersion = '2025-06-18';

const transportPreload = `
import https from 'node:https';
import childProcess from 'node:child_process';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { syncBuiltinESMExports } from 'node:module';
import { Readable, Writable } from 'node:stream';

let clock;
if (process.env.HUMAN4AI_TEST_MOCK_CLOCK === '1') {
  const { mock } = await import('node:test');
  clock = mock.timers;
  clock.enable({ apis: ['setTimeout'] });
  AbortSignal.timeout = (delay) => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(new DOMException('Test deadline expired', 'TimeoutError')), delay);
    return controller.signal;
  };
}
const pending = new Map();
let sequence = 0;
process.on('message', ({ sequence, status, body, disconnect, elapsed }) => {
  if (elapsed !== undefined) clock.tick(elapsed);
  const complete = pending.get(sequence);
  if (complete) complete({ status, body, disconnect });
});

function upstream(url, { method, headers, body, signal }, receive, fail, headersTimeoutMs) {
  const sequenceId = ++sequence;
  let headersTimer;
  function cleanup() {
    pending.delete(sequenceId);
    clearTimeout(headersTimer);
    signal?.removeEventListener('abort', onAbort);
  }
  function onAbort() {
    cleanup();
    process.send({ sequence: sequenceId, aborted: true });
    fail(signal.reason);
  }
  if (signal?.aborted) {
    onAbort();
    return;
  }
  signal?.addEventListener('abort', onAbort, { once: true });
  if (clock && headersTimeoutMs) {
    headersTimer = setTimeout(() => {
      cleanup();
      process.send({ sequence: sequenceId, headersTimeoutMs });
      fail(new TypeError('fetch failed', { cause: Object.assign(new Error('Headers Timeout Error'), { code: 'UND_ERR_HEADERS_TIMEOUT' }) }));
    }, headersTimeoutMs);
  }
  pending.set(sequenceId, ({ status, body, disconnect }) => {
    cleanup();
    if (disconnect) fail(new Error('Test transport disconnected'));
    else receive(status, body === undefined ? null : JSON.stringify(body));
  });
  process.send({
    sequence: sequenceId,
    url: String(url),
    method,
    authorization: new Headers(headers).get('authorization'),
    request: JSON.parse(body),
  });
}

const jsonHeaders = { 'content-type': 'application/json' };
globalThis.fetch = (url, options) => new Promise((resolve, reject) => {
  // Node's built-in fetch uses Undici's 300s default for response headers.
  upstream(url, options, (status, body) => resolve(new Response(body, { status, headers: jsonHeaders })), reject, 300_000);
});

https.request = (url, options, callback) => {
  const body = [];
  const request = new Writable({
    autoDestroy: false,
    write(chunk, _encoding, done) { body.push(chunk); done(); },
  });
  if (callback) request.on('response', callback);
  request.on('finish', () => {
    upstream(url, { ...options, body: Buffer.concat(body).toString() }, (status, data) => {
      const response = Readable.from(data === null ? [] : [Buffer.from(data)]);
      response.statusCode = status;
      response.headers = jsonHeaders;
      request.emit('response', response);
    }, (error) => request.destroy(error));
  });
  return request;
};
const gitLabDirectory = process.env.HUMAN4AI_TEST_LOCAL_GITLAB;
const gitHubDirectory = process.env.HUMAN4AI_TEST_LOCAL_GITHUB;
if (gitLabDirectory || gitHubDirectory) {
  const original = childProcess.execFile;
  const invoke = promisify(original);
  function curlPath(command, args) {
    if (command !== '/usr/bin/curl' && command !== 'curl') return command;
    const isGitLab = new URL(args.at(-1)).pathname.startsWith('/api/v4/');
    const directory = isGitLab ? gitLabDirectory : gitHubDirectory;
    return join(directory ?? gitLabDirectory ?? gitHubDirectory, 'curl');
  }
  function execFile(command, ...args) { return original(curlPath(command, args[0]), ...args); }
  execFile[promisify.custom] = (command, ...args) => invoke(curlPath(command, args[0]), ...args);
  childProcess.execFile = execFile;
}
syncBuiltinESMExports();
`;
const preload = `data:text/javascript;base64,${Buffer.from(transportPreload).toString('base64')}`;

function tool(name) {
  return {
    name,
    description: `Upstream description of ${name}`,
    inputSchema: { type: 'object', properties: { probe: { type: 'string' } }, additionalProperties: false },
  };
}

function result(source, request) {
  return {
    content: [{ type: 'text', text: `Response from ${source}` }],
    structuredContent: { source, arguments: request.params.arguments },
  };
}

async function openMcp(t, { mode = 'all', catalogs = {}, intercept, mockClock = false, ownerToken, env } = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'human4ai-private-mcp-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const configPath = join(directory, 'mcp.json');
  const effectiveCredentials = ownerToken ? { ownerToken }
    : mode === 'all' ? credentials : { [mode]: credentials[mode] };
  await writeFile(configPath, JSON.stringify({ origin, ...effectiveCredentials }), { mode: 0o600 });
  const child = fork(server, [mode, configPath], {
    execArgv: ['--import', preload],
    env: { ...process.env, ...env, HUMAN4AI_TEST_MOCK_CLOCK: mockClock ? '1' : '0' },
    stdio: ['pipe', 'pipe', 'pipe', 'ipc'],
  });
  const closed = once(child, 'close');
  t.after(async () => {
    child.kill();
    await closed;
  });
  child.stdin.on('error', () => {});
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', (chunk) => { stderr += chunk; });
  const received = [];
  const requests = [];
  const headersTimeouts = [];
  const inFlight = new Map();
  const input = createInterface({ input: child.stdout });
  input.on('line', (line) => {
    const message = JSON.parse(line);
    received.push(message);
    inFlight.get(message.id)?.resolve(message);
    inFlight.delete(message.id);
  });
  closed.then(([code, signal]) => {
    for (const call of inFlight.values()) {
      call.reject(new Error(`MCP process exited before replying (${code ?? signal}): ${stderr.trim()}`));
    }
    inFlight.clear();
  });
  child.on('message', (message) => {
    const { sequence, url, method, authorization, request, aborted, headersTimeoutMs } = message;
    const reply = (response) => child.send({ sequence, ...response });
    if (headersTimeoutMs !== undefined) {
      headersTimeouts.push(headersTimeoutMs);
      return;
    }
    if (aborted) {
      intercept?.(message, reply);
      return;
    }
    requests.push(message);
    const { origin: requestOrigin, pathname } = new URL(url);
    const service = services[pathname];
    if (requestOrigin !== origin || method !== 'POST' || !service ||
        authorization !== `Bearer ${ownerToken ?? credentials[service.key]}`) {
      reply({ status: 401 });
      return;
    }
    if (intercept?.(message, reply)) return;
    const names = catalogs[pathname] ?? service.names;
    const envelope = { jsonrpc: '2.0', id: request.id };
    if (request.id === undefined) reply({ status: 202 });
    else if (request.method === 'initialize') {
      reply({ status: 200, body: { ...envelope, result: {
        protocolVersion, capabilities: { tools: {} }, serverInfo: { name: service.key, version: '1.0.0' },
      } } });
    } else if (request.method === 'ping') {
      reply({ status: 200, body: { ...envelope, result: {} } });
    } else if (request.method === 'tools/list') {
      reply({ status: 200, body: { ...envelope, result: { tools: names.map(tool) } } });
    } else if (request.method === 'tools/call' && names.includes(request.params.name)) {
      reply({ status: 200, body: { ...envelope, result: result(pathname, request) } });
    } else {
      reply({ status: 200, body: { ...envelope, error: { code: -32601, message: 'Unknown tool or method' } } });
    }
  });

  let nextId = 0;
  function send(method, params, id) {
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
  }
  function request(method, params, id = ++nextId) {
    const promise = new Promise((resolve, reject) => inFlight.set(id, { resolve, reject }));
    send(method, params, id);
    return promise;
  }
  async function initialize() {
    const response = await request('initialize', { protocolVersion, capabilities: {}, clientInfo: { name: 'test', version: '1' } });
    assert.equal(response.result?.protocolVersion, protocolVersion);
    assert.ok(response.result.capabilities.tools);
    send('notifications/initialized');
    return response;
  }
  return { initialize, request, send, requests, received, headersTimeouts, end: () => child.stdin.end() };
}

const byName = (a, b) => a.name.localeCompare(b.name);
const longWait = { url: 'https://gitlab.example/group/repo/-/jobs/123', timeout_seconds: 600 };

test('all exposes upstream tools with their schemas and routes every call to its service', { timeout: 5000 }, async (t) => {
  const mcp = await openMcp(t);
  await mcp.initialize();
  const listing = await mcp.request('tools/list');
  const expected = Object.values(services).flatMap(({ names }) => names.map(tool));
  assert.equal(listing.result?.tools.length, expected.length);
  assert.deepEqual(listing.result.tools.sort(byName), expected.sort(byName));
  assert.deepEqual(new Set(mcp.requests.filter(({ request }) => request.method === 'tools/list').map(({ url }) => new URL(url).pathname)), new Set(Object.keys(services)));
  for (const [pathname, { names }] of Object.entries(services)) {
    for (const name of names) {
      const args = { probe: name };
      const response = await mcp.request('tools/call', { name, arguments: args }, `call-${name}`);
      assert.equal(response.id, `call-${name}`);
      assert.deepEqual(response.result, result(pathname, { params: { arguments: args } }));
    }
  }
});

test('all forwards a stable session ID for Telegram tools and preserves an explicit thread_id', { timeout: 5000 }, async (t) => {
  const first = await openMcp(t);
  const second = await openMcp(t);
  for (const adapter of [first, second]) {
    await adapter.request('tools/call', { name: 'telegram_send', arguments: { text: 'Сообщение' } });
  }
  await first.request('tools/call', { name: 'voice_say', arguments: { text: 'Новость', thread_id: 'explicit-chat' } });

  const calls = (adapter) => adapter.requests
    .filter(({ request }) => request.method === 'tools/call')
    .map(({ request }) => request.params);
  const [message, voice] = calls(first);
  const session = (params) => params._meta?.['human4ai/session-id'];
  assert.ok(session(message));
  assert.ok(session(calls(second)[0]));
  assert.notEqual(session(message), session(calls(second)[0]));
  assert.equal(session(message), session(voice));
  assert.equal(voice.arguments.thread_id, 'explicit-chat');
});

test('all discovers all tools and calls each endpoint using only the dedicated owner key', { timeout: 5000 }, async (t) => {
  const ownerToken = 'a1'.repeat(32);
  const mcp = await openMcp(t, { ownerToken });
  await mcp.initialize();
  const { result: catalog } = await mcp.request('tools/list');
  assert.equal(catalog.tools.length, Object.values(services).flatMap(({ names }) => names).length);
  for (const [path, { names }] of Object.entries(services)) {
    const { result } = await mcp.request('tools/call', { name: names[0], arguments: {} });
    assert.equal(result.structuredContent.source, path);
  }
  assert.equal(new Set(mcp.requests.map(({ authorization }) => authorization)).size, 1);
});

test('all discovers and routes tools added by an upstream service', { timeout: 5000 }, async (t) => {
  const pathname = '/mcp/plans';
  const name = 'new_plan_operation';
  const mcp = await openMcp(t, { catalogs: { [pathname]: [...services[pathname].names, name] } });
  await mcp.initialize();
  const listing = await mcp.request('tools/list');
  assert.deepEqual(listing.result?.tools.find((entry) => entry.name === name), tool(name));
  const reply = await mcp.request('tools/call', { name, arguments: { probe: 'new tool' } });
  assert.equal(reply.result?.structuredContent.source, pathname);
});

test('all forwards a 600-second wait_ci and serves another call while it is waiting', { timeout: 5000 }, async (t) => {
  let startWait;
  const waitStarted = new Promise((resolve) => { startWait = resolve; });
  const mcp = await openMcp(t, { mockClock: true, intercept(message, reply) {
    if (message.request?.params?.name !== 'wait_ci') return false;
    startWait({ message, reply });
    return true;
  } });
  await mcp.initialize();
  await mcp.request('tools/list');
  const pending = mcp.request('tools/call', { name: 'wait_ci', arguments: longWait }, 'slow');
  const { message, reply } = await Promise.race([waitStarted, pending.then(() => assert.fail('wait_ci returned before reaching upstream'))]);
  assert.deepEqual(message.request.params.arguments, longWait);
  const fast = await mcp.request('tools/call', { name: 'queue_status', arguments: {} }, 'fast');
  assert.equal(fast.result?.structuredContent.source, '/mcp');
  assert.ok(mcp.received.every(({ id }) => id !== 'slow'));
  reply({
    elapsed: longWait.timeout_seconds * 1000,
    status: 200,
    body: { jsonrpc: '2.0', id: message.request.id, result: result('/mcp', message.request) },
  });
  const response = await pending;
  assert.deepEqual(mcp.headersTimeouts, [], 'the HTTP transport must accept response headers after 600 seconds');
  assert.deepEqual(response, { jsonrpc: '2.0', id: 'slow', result: result('/mcp', message.request) });
});

test('all cancels an in-flight wait without interrupting other calls', { timeout: 5000 }, async (t) => {
  let startWait;
  let observeAbort;
  const waitStarted = new Promise((resolve) => { startWait = resolve; });
  const waitAborted = new Promise((resolve) => { observeAbort = resolve; });
  const mcp = await openMcp(t, { intercept(message) {
    if (message.aborted) observeAbort(message.sequence);
    if (message.request?.params?.name !== 'wait_ci') return false;
    startWait(message.sequence);
    return true;
  } });
  await mcp.initialize();
  await mcp.request('tools/list');
  const pending = mcp.request('tools/call', { name: 'wait_ci', arguments: longWait }, 'cancelled');
  pending.catch(() => {});
  const waiting = await Promise.race([waitStarted, pending.then(() => assert.fail('wait_ci returned before reaching upstream'))]);
  mcp.send('notifications/cancelled', { requestId: 'cancelled' });
  assert.equal(await waitAborted, waiting);
  const fast = await mcp.request('tools/call', { name: 'codex_status', arguments: {} });
  assert.equal(fast.result?.structuredContent.source, '/mcp/codex-status');
});

test('all reports a lost response to a mutation without resending the call', { timeout: 5000 }, async (t) => {
  const mcp = await openMcp(t, { intercept({ request }, reply) {
    if (request?.params?.name !== 'set_state') return false;
    reply({ disconnect: true });
    return true;
  } });
  await mcp.initialize();
  await mcp.request('tools/list');
  const response = await mcp.request('tools/call', { name: 'set_state', arguments: { id: 'test-switch', on: true } });
  assert.ok(response.error || response.result?.isError, 'transport loss must be reported to the caller');
  assert.equal(mcp.requests.filter(({ request }) => request.method === 'tools/call' && request.params.name === 'set_state').length, 1);
});

test('existing single-service mode still lists and calls tools with only that service credential', { timeout: 5000 }, async (t) => {
  const mcp = await openMcp(t, { mode: 'plans' });
  const initialized = await mcp.initialize();
  assert.equal(initialized.result.serverInfo.name, 'plans');
  const pathname = '/mcp/plans';
  assert.deepEqual((await mcp.request('tools/list')).result?.tools, services[pathname].names.map(tool));
  const reply = await mcp.request('tools/call', { name: 'show_plan', arguments: { probe: 'legacy' } });
  assert.equal(reply.result?.structuredContent.source, pathname);
  assert.deepEqual(new Set(mcp.requests.map(({ url }) => url)), new Set([`${origin}${pathname}`]));
});

const unconfiguredGitLabHost = 'ссылка должна относиться к настроенному инстансу GitLab';
const unconfiguredGitLabServer = 'GitLab не настроен: нужны GITLAB_BASE_URL и токен API или вебхука';

function toolError(request, text, isError = true) {
  return { status: 200, body: { jsonrpc: '2.0', id: request.id, result: {
    isError, content: [{ type: 'text', text }],
  } } };
}

async function fakeLocalGitLab(t, { tokens = {}, globalToken, responses = [] } = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'human4ai-test-gitlab-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const calls = join(directory, 'calls.jsonl');
  const overrideNames = ['GLAB_TOKEN', 'GITLAB_TOKEN', 'GITLAB_ACCESS_TOKEN', 'OAUTH_TOKEN', 'CI_JOB_TOKEN',
    'GITLAB_OAUTH_TOKEN', 'GLAB_HOST', 'GITLAB_HOST', 'GITLAB_API_HOST', 'GITLAB_API_TOKEN'];
  const launchEnv = { PATH: directory, HOME: directory, GLAB_CONFIG_DIR: directory, HUMAN4AI_TEST_LOCAL_GITLAB: directory };
  const script = `#!${process.execPath}
const { appendFileSync, readFileSync } = require('node:fs');
const { basename } = require('node:path');
const calls = ${JSON.stringify(calls)};
const tokens = ${JSON.stringify(tokens)};
const globalToken = ${JSON.stringify(globalToken)};
const responses = ${JSON.stringify(responses)};
const command = basename(process.argv[1]);
const args = process.argv.slice(2);
const previous = readFileSync(calls, 'utf8').split('\\n').filter(Boolean).map((line) => JSON.parse(line));
const target = command === 'curl' ? new URL(args.at(-1)).host : args.at(-1);
const header = command === 'curl' ? readFileSync(0, 'utf8') : null;
appendFileSync(calls, JSON.stringify({ command, args, pid: process.pid,
  tokenMatched: header !== null && tokens[target] !== undefined && header === 'PRIVATE-TOKEN: ' + tokens[target] + '\\n',
  overrides: ${JSON.stringify(overrideNames)}.filter((name) => Object.hasOwn(process.env, name)),
  home: process.env.HOME, configDirectory: process.env.GLAB_CONFIG_DIR }) + '\\n');
if (command === 'glab') {
  process.stdout.write((tokens[target] ?? globalToken ?? '') + '\\n');
} else {
  const step = responses[previous.filter(({ command }) => command === 'curl').length];
  if (step === 'hang') setInterval(() => {}, 60000);
  else if (!step) {
    process.stdout.write('unsafe stdout');
    process.stderr.write('unsafe stderr');
    process.exitCode = 1;
  } else process.stdout.write(JSON.stringify(step.data) + '\\n' + step.status);
}
`;
  await writeFile(calls, '');
  await writeFile(join(directory, 'config.yml'), JSON.stringify({
    token: globalToken,
    hosts: Object.fromEntries(Object.entries(tokens).map(([host, token]) => [host, { token }])),
  }), { mode: 0o600 });
  for (const command of ['glab', 'curl']) await writeFile(join(directory, command), script, { mode: 0o755 });
  return {
    directory,
    env: { ...launchEnv, ...Object.fromEntries(overrideNames.map((name) => [name, 'must-not-reach-gitlab'])) },
    calls: async () => (await readFile(calls, 'utf8')).split('\n').filter(Boolean).map((line) => JSON.parse(line)),
  };
}

function rejectExternalGitLab({ request }, reply) {
  if (request?.params?.name !== 'wait_ci') return false;
  reply(toolError(request, unconfiguredGitLabHost));
  return true;
}

async function waitForCurl(local) {
  while (true) {
    const call = (await local.calls()).find(({ command }) => command === 'curl');
    if (call) return call;
    await delay(20);
  }
}

async function waitForExit(pid) {
  while (true) {
    try { process.kill(pid, 0); } catch (error) {
      if (error.code === 'ESRCH') return;
      throw error;
    }
    await delay(20);
  }
}

test('wait_ci reads the host-scoped glab credential and requests only the selected GitLab target', { timeout: 5000 }, async (t) => {
  const tokens = { 'custom-gitlab.test': 'dummy-first-token', 'alternate-ci.test:8443': 'dummy-second-token' };
  const local = await fakeLocalGitLab(t, { tokens, responses: [
    { status: 200, data: { id: 123, status: 'manual', pipeline: { id: 943 }, web_url: 'https://invalid.test/unsafe-stdout' } },
    { status: 200, data: { id: 952, status: 'cancelled' } },
    { status: 200, data: { id: 953, status: 'blocked' } },
  ] });
  const mcp = await openMcp(t, { env: local.env, intercept({ request }, reply) {
    if (request?.params?.name !== 'wait_ci') return false;
    const message = request.params.arguments.url.includes('custom-gitlab.test') ? unconfiguredGitLabHost : unconfiguredGitLabServer;
    reply(toolError(request, message));
    return true;
  } });
  const targets = [
    ['https://custom-gitlab.test/team/sub/project/-/jobs/123?ref=main#log', 'job', 123, 'manual', 'manual'],
    ['https://alternate-ci.test:8443/other/repo/-/pipelines/952', 'pipeline', 952, 'cancelled', 'canceled'],
    ['https://alternate-ci.test:8443/other/repo/-/pipelines/953', 'pipeline', 953, 'blocked', 'manual'],
  ];
  for (const [url, kind, id, status, outcome] of targets) {
    const response = await mcp.request('tools/call', { name: 'wait_ci', arguments: { url } });
    assert.equal(response.result?.isError, undefined, response.result?.content[0]?.text);
    const state = response.result.structuredContent;
    assert.deepEqual(JSON.parse(response.result.content[0].text), state);
    assert.equal(state.waitStatus, 'completed');
    assert.equal(state.source, 'local_cli');
    assert.equal(state.kind, kind);
    assert.equal(state.id, id);
    assert.equal(state.status, status);
    assert.equal(state.outcome, outcome);
    assert.equal(state.url, url.split('?')[0]);
    assert.equal(state.project, kind === 'job' ? 'team/sub/project' : 'other/repo');
  }
  const calls = await local.calls();
  assert.ok(calls.every(({ command }) => command === 'curl'));
  const http = calls.filter(({ command }) => command === 'curl');
  assert.deepEqual(http.map(({ args }) => args.at(-1)), [
    'https://custom-gitlab.test/api/v4/projects/team%2Fsub%2Fproject/jobs/123',
    'https://alternate-ci.test:8443/api/v4/projects/other%2Frepo/pipelines/952',
    'https://alternate-ci.test:8443/api/v4/projects/other%2Frepo/pipelines/953',
  ]);
  for (const { args, tokenMatched } of http) {
    assert.ok(tokenMatched);
    assert.equal(args[0], '--disable');
    assert.equal(args[args.indexOf('--proto') + 1], '=https');
    assert.equal(args[args.indexOf('--header') + 1], '@-');
    assert.doesNotMatch(args.join(' '), /dummy-(first|second)-token|--location/);
  }
  for (const call of calls) {
    assert.deepEqual(call.overrides, []);
    assert.equal(call.home, local.directory);
    assert.equal(call.configDirectory, local.directory);
  }
});

test('wait_ci ignores a global token for another port or host and rejects redirects', { timeout: 5000 }, async (t) => {
  const tokens = { 'gitlab.example': 'dummy-token' };
  const local = await fakeLocalGitLab(t, { tokens, globalToken: 'dummy-global-token', responses: [
    { status: 302, data: { id: 123, status: 'success', location: 'https://unexpected.test/secret' } },
  ] });
  const mcp = await openMcp(t, { env: local.env, intercept: rejectExternalGitLab });
  for (const url of [
    longWait.url.replace('.example/', '.example:8443/'),
    longWait.url.replace('gitlab.example/', 'unconfigured.test/'),
    longWait.url,
  ]) {
    const { result } = await mcp.request('tools/call', { name: 'wait_ci', arguments: { ...longWait, url } });
    assert.equal(result?.isError, true);
    assert.doesNotMatch(JSON.stringify(result), /dummy-token|unexpected\.test/);
  }
  const calls = await local.calls();
  assert.deepEqual(calls.filter(({ command }) => command === 'curl').map(({ args }) => args.at(-1)), [
    'https://gitlab.example/api/v4/projects/group%2Frepo/jobs/123',
  ]);
  assert.ok(calls.find(({ command }) => command === 'curl').tokenMatched);
});

test('wait_ci keeps upstream errors for other requests and rejects invalid local targets', { timeout: 5000 }, async (t) => {
  const local = await fakeLocalGitLab(t);
  const mcp = await openMcp(t, { env: local.env, intercept({ request }, reply) {
    if (!request?.params?.arguments?.expected) return false;
    const { expected, isError } = request.params.arguments;
    reply(toolError(request, expected, isError));
    return true;
  } });
  const cases = [
    ['wait_ci', 'https://custom-gitlab.test/team/project/-/jobs/123', 'unauthorized', true],
    ['wait_ci', 'https://custom-gitlab.test/team/project/-/jobs/123', unconfiguredGitLabHost, false],
    ['set_state', 'https://custom-gitlab.test/team/project/-/jobs/123', unconfiguredGitLabHost, true],
    ['wait_ci', 'https://github.test/team/project/actions/runs/123/job/456', unconfiguredGitLabHost, true],
    ['wait_ci', 'https://user:password@custom-gitlab.test/team/project/-/jobs/123', unconfiguredGitLabHost, true],
    ['wait_ci', 'http://custom-gitlab.test/team/project/-/jobs/123', unconfiguredGitLabHost, true],
    ['wait_ci', 'https://custom-gitlab.test/team/%2Fapi/-/jobs/123', unconfiguredGitLabHost, true],
    ['wait_ci', 'https://custom-gitlab.test/team/project/-/jobs/0', unconfiguredGitLabHost, true],
  ];
  for (const [name, url, expected, isError] of cases) {
    const { result } = await mcp.request('tools/call', { name, arguments: { url, expected, isError } });
    assert.equal(result?.isError, isError);
    assert.equal(result?.content[0].text, expected);
  }
  assert.deepEqual(await local.calls(), []);
});

test('wait_ci local deadline returns the last state without leaking CLI output', { timeout: 5000 }, async (t) => {
  const local = await fakeLocalGitLab(t, {
    tokens: { 'gitlab.example': 'dummy-token' },
    responses: [{ status: 200, data: { id: 123, status: 'running' } }],
  });
  const mcp = await openMcp(t, { env: local.env, intercept: rejectExternalGitLab });
  const { result: timeout } = await mcp.request('tools/call', { name: 'wait_ci', arguments: { ...longWait, timeout_seconds: 1 } });
  assert.equal(timeout?.structuredContent?.waitStatus, 'timeout');
  assert.equal(timeout.structuredContent.status, 'running');
  assert.equal(timeout.structuredContent.outcome, null);
  const { result: failure } = await mcp.request('tools/call', { name: 'wait_ci', arguments: longWait });
  assert.equal(failure?.isError, true);
  assert.doesNotMatch(JSON.stringify(failure), /unsafe stdout|unsafe stderr|must-not-reach-gitlab|dummy-token/);
  assert.equal((await local.calls()).filter(({ command }) => command === 'curl').length, 2);
});

for (const ending of ['MCP cancellation', 'stdin close']) {
  test(`${ending} stops local wait_ci and its request process`, { timeout: 5000 }, async (t) => {
    const local = await fakeLocalGitLab(t, { tokens: { 'gitlab.example': 'dummy-token' }, responses: ['hang'] });
    const mcp = await openMcp(t, { env: local.env, intercept: rejectExternalGitLab });
    const pending = mcp.request('tools/call', { name: 'wait_ci', arguments: longWait }, 'local-wait');
    pending.catch(() => {});
    const { pid } = await Promise.race([waitForCurl(local), pending.then(() => assert.fail('wait_ci returned before requesting GitLab'))]);
    t.after(() => {
      try { process.kill(pid, 'SIGKILL'); } catch (error) { if (error.code !== 'ESRCH') throw error; }
    });
    const fast = await mcp.request('tools/call', { name: 'queue_status', arguments: {} });
    assert.equal(fast.result?.structuredContent.source, '/mcp');
    if (ending === 'MCP cancellation') mcp.send('notifications/cancelled', { requestId: 'local-wait' });
    else mcp.end();
    await waitForExit(pid);
    assert.ok(mcp.received.every(({ id }) => id !== 'local-wait'));
  });
}

const unconfiguredGitHubHost = 'сервер GitHub Actions не совпадает с GITHUB_CI_BASE_URL';
const unavailableGitHub = 'Ожидание GitHub Actions недоступно';
const githubJobUrl = 'https://forge.example/owner/repo/actions/runs/42/job/9';
const githubTokenOverrides = ['GH_TOKEN', 'GITHUB_TOKEN', 'GH_ENTERPRISE_TOKEN', 'GITHUB_ENTERPRISE_TOKEN', 'GH_HOST'];

async function fakeLocalGitHub(t, { credentials = {}, responses = {}, supportsNoRefresh = true } = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'human4ai-test-github-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const calls = join(directory, 'calls.jsonl');
  const script = `#!${process.execPath}
const { appendFileSync, readFileSync } = require('node:fs');
const { basename } = require('node:path');
const callLog = ${JSON.stringify(calls)};
const credentials = ${JSON.stringify(credentials)};
const responses = ${JSON.stringify(responses)};
const command = basename(process.argv[1]);
const args = process.argv.slice(2);
const overrides = ${JSON.stringify(githubTokenOverrides)}.filter((name) => Object.hasOwn(process.env, name));
if (command === 'gh') {
  const host = args[args.indexOf('--hostname') + 1];
  appendFileSync(callLog, JSON.stringify({ command, args, overrides, configDir: process.env.GH_CONFIG_DIR }) + '\\n');
  if (!${supportsNoRefresh} && args.includes('--no-refresh')) {
    process.stderr.write('unknown flag: --no-refresh\\n');
    process.exitCode = 1;
  } else if (credentials[host] && args[0] === 'auth' && args[1] === 'token') {
    process.stdout.write(credentials[host] + '\\n');
  } else {
    process.stderr.write('unsafe CLI output');
    process.exitCode = 1;
  }
} else {
  const url = args.at(-1);
  const { index, host, status, data, hang } = responses[url] ?? {};
  const headers = readFileSync(0, 'utf8').split('\\n');
  const tokenMatched = !!credentials[host] && headers.includes('Authorization: Bearer ' + credentials[host]);
  appendFileSync(callLog, JSON.stringify({ command, args, overrides, tokenMatched, pid: process.pid }) + '\\n');
  if (hang) setInterval(() => {}, 60000);
  else if (status) {
    const previous = readFileSync(callLog, 'utf8').split('\\n').filter(Boolean).map(JSON.parse)
      .filter((call) => call.command === 'curl' && call.args.at(-1) === url).length;
    process.stdout.write(JSON.stringify(index ? data[previous - 1] : data) + '\\n' + status);
  } else process.exitCode = 1;
}
`;
  await writeFile(calls, '');
  for (const command of ['gh', 'curl']) await writeFile(join(directory, command), script, { mode: 0o755 });
  return {
    directory,
    env: {
      PATH: directory, HOME: directory, GH_CONFIG_DIR: directory, HUMAN4AI_TEST_LOCAL_GITHUB: directory,
      ...Object.fromEntries(githubTokenOverrides.map((name) => [name, 'must-not-reach-github'])),
    },
    calls: async () => (await readFile(calls, 'utf8')).split('\n').filter(Boolean).map(JSON.parse),
  };
}

function rejectGitHub(message = unconfiguredGitHubHost) {
  return ({ request }, reply) => {
    if (request?.params?.name !== 'wait_ci') return false;
    reply(toolError(request, message));
    return true;
  };
}

test('wait_ci reads the local gh account for GitHub.com, custom GHES and the tenant of GHE.com', { timeout: 5000 }, async (t) => {
  const ownerToken = 'd'.repeat(64);
  const targets = [
    {
      url: 'https://github.com/owner/repo/actions/runs/12?check_suite_focus=true#logs',
      api: 'https://api.github.com/repos/owner/repo/actions/runs/12',
      host: 'github.com', message: 'GitHub run 12 не найден или недоступен',
      state: { kind: 'run', id: 12, runId: 12, outcome: 'success' },
      data: { id: 12, status: 'completed', conclusion: 'success', head_branch: 'main', head_sha: 'c0ffee', name: 'Check' },
    },
    {
      url: 'https://forge.example:8443/owner/re.po/actions/runs/42/job/9',
      api: 'https://forge.example:8443/api/v3/repos/owner/re.po/actions/jobs/9',
      host: 'forge.example:8443', message: unconfiguredGitHubHost,
      state: { kind: 'job', id: 9, runId: 42, outcome: 'failed' },
      data: { id: 9, run_id: 42, status: 'completed', conclusion: 'failure' },
    },
    {
      url: 'https://tenant.ghe.com/owner/repo/runs/42/jobs/10',
      api: 'https://api.tenant.ghe.com/repos/owner/repo/actions/jobs/10',
      host: 'tenant.ghe.com', message: 'для GitHub Enterprise нужен GITHUB_CI_API_TOKEN',
      state: { kind: 'job', id: 10, runId: 42, outcome: 'manual' },
      data: { id: 10, run_id: 42, status: 'waiting', conclusion: null },
    },
    {
      url: 'https://forge.example:8443/owner/re.po/actions/runs/42/attempts/2',
      api: 'https://forge.example:8443/api/v3/repos/owner/re.po/actions/runs/42/attempts/2',
      host: 'forge.example:8443', message: 'нужна ссылка GitLab вида /group/project/-/pipelines/123 или /-/jobs/456',
      state: { kind: 'run', id: 42, runId: 42, attempt: 2, outcome: 'canceled' },
      data: { id: 42, run_attempt: 2, status: 'completed', conclusion: 'cancelled' },
    },
    {
      url: 'https://tenant.ghe.com/owner/repo/actions/jobs/11/',
      api: 'https://api.tenant.ghe.com/repos/owner/repo/actions/jobs/11',
      host: 'tenant.ghe.com', message: unconfiguredGitLabHost,
      state: { kind: 'job', id: 11, runId: 29, outcome: 'skipped' },
      data: { id: 11, run_id: 29, status: 'completed', conclusion: 'neutral' },
    },
  ];
  const local = await fakeLocalGitHub(t, {
    credentials: { 'github.com': 'dummy-public', 'forge.example:8443': 'dummy-server', 'tenant.ghe.com': 'dummy-tenant' },
    responses: Object.fromEntries(targets.map(({ api, data, host }) => [api, { status: 200, data, host }])),
  });
  const mcp = await openMcp(t, { env: local.env, ownerToken, intercept({ request }, reply) {
    if (request?.params?.name !== 'wait_ci') return false;
    const { message } = targets.find(({ url }) => url === request.params.arguments.url);
    reply(toolError(request, message));
    return true;
  } });
  for (const { url, state: expected, data } of targets) {
    const { result } = await mcp.request('tools/call', { name: 'wait_ci', arguments: { url } });
    assert.equal(result?.isError, undefined, result?.content[0]?.text);
    const state = result.structuredContent;
    assert.deepEqual(JSON.parse(result.content[0].text), state);
    assert.deepEqual({
      kind: state.kind, id: state.id, runId: state.runId, outcome: state.outcome,
      ...(state.attempt !== undefined ? { attempt: state.attempt } : {}),
    }, expected);
    assert.equal(state.waitStatus, 'completed');
    assert.equal(state.status, data.status);
    assert.equal(state.conclusion, data.conclusion);
    assert.equal(state.name, data.name);
    assert.equal(state.ref, data.head_branch);
    assert.equal(state.sha, data.head_sha);
    assert.equal(state.source, 'local_cli');
    assert.equal(state.url, url.split('?')[0].replace(/\/$/, ''));
  }
  assert.deepEqual(mcp.requests.filter(({ request }) => request.method === 'tools/call')
    .map(({ authorization, request }) => [authorization, request.params.arguments.url]),
  targets.map(({ url }) => ['Bearer ' + ownerToken, url]));
  const calls = await local.calls();
  assert.deepEqual(calls.filter(({ command }) => command === 'gh').map(({ args }) => args),
    targets.map(({ host }) => ['auth', 'token', '--hostname', host, '--no-refresh']));
  assert.deepEqual(calls.filter(({ command }) => command === 'curl').map(({ args }) => args.at(-1)),
    targets.map(({ api }) => api));
  for (const call of calls) {
    assert.deepEqual(call.overrides, []);
    assert.doesNotMatch(call.args.join(' '), /dummy-|--location/);
    if (call.command === 'gh') {
      assert.equal(call.configDir, local.directory);
    } else {
      assert.equal(call.tokenMatched, true);
      assert.equal(call.args[0], '--disable');
      assert.equal(call.args.some((arg) => /^-[a-z]*L[a-z]*$/i.test(arg)), false);
      assert.equal(call.args[call.args.indexOf('--proto') + 1], '=https');
      assert.equal(call.args[call.args.indexOf('--header') + 1], '@-');
    }
  }
});

test('wait_ci preserves terminal results and refuses ambiguous GitHub host or unrelated errors', { timeout: 5000 }, async (t) => {
  const local = await fakeLocalGitHub(t);
  const mcp = await openMcp(t, { env: local.env, intercept({ request }, reply) {
    if (!request?.params?.arguments?.expected) return false;
    const { expected, isError } = request.params.arguments;
    reply(toolError(request, expected, isError));
    return true;
  } });
  const invalidTargets = [
    'https://api.github.com/owner/repo/actions/runs/42',
    'https://www.github.com/owner/repo/actions/runs/42',
    'https://github.com:8443/owner/repo/actions/runs/42',
    'https://extra.tenant.ghe.com/owner/repo/actions/runs/42',
    'https://tenant.ghe.com:8443/owner/repo/actions/runs/42',
    'https://account@forge.example/owner/repo/actions/runs/42',
    'https://forge.example./owner/repo/actions/runs/42',
    'http://forge.example/owner/repo/actions/runs/42',
    'https://forge.example/owner/repo/actions/runs/0',
    'https://forge.example/owner/repo/actions/runs/42/attempts/0',
    'https://forge.example/owner%2Fkeys/repo/actions/runs/42',
    'https://forge.example/other/../owner/repo/actions/runs/42',
    'https://forge.example/group/repo/-/jobs/9',
  ];
  const cases = [
    ...invalidTargets.map((url) => ['wait_ci', url, unconfiguredGitHubHost, true]),
    ['set_state', githubJobUrl, unconfiguredGitHubHost, true],
    ['wait_ci', githubJobUrl, 'GitHub API вернул HTTP 302', true],
    ['wait_ci', githubJobUrl, 'GitHub API вернул HTTP 500', true],
    ['wait_ci', githubJobUrl, 'GitHub job 10 не найден или недоступен', true],
    ['wait_ci', githubJobUrl, 'unauthorized', true],
    ['wait_ci', githubJobUrl, JSON.stringify({ waitStatus: 'completed', outcome: 'failed', status: 'completed' }), false],
    ['wait_ci', githubJobUrl, JSON.stringify({ waitStatus: 'timeout', outcome: null, status: 'in_progress' }), false],
  ];
  for (const [name, url, expected, isError] of cases) {
    const { result } = await mcp.request('tools/call', { name, arguments: { url, expected, isError } });
    assert.equal(result?.isError, isError);
    assert.equal(result?.content[0].text, expected);
  }
  assert.deepEqual(await local.calls(), []);
});

test('wait_ci preserves a legacy GitLab job URL when a GitHub job with the same URL shape is unavailable', { timeout: 5000 }, async (t) => {
  const host = 'legacy-ci.example';
  const url = `https://${host}/owner/repo/actions/jobs/11`;
  const gitHubApi = `https://${host}/api/v3/repos/owner/repo/actions/jobs/11`;
  const gitLabApi = `https://${host}/api/v4/projects/owner%2Frepo%2Factions/jobs/11`;
  const gitHub = await fakeLocalGitHub(t, {
    credentials: { [host]: 'dummy-github-token' },
    responses: { [gitHubApi]: { status: 404, host, data: {} } },
  });
  const gitLab = await fakeLocalGitLab(t, {
    tokens: { [host]: 'dummy-gitlab-token' },
    responses: [{ status: 200, data: { id: 11, status: 'success' } }],
  });
  const mcp = await openMcp(t, { env: { ...gitLab.env, ...gitHub.env }, intercept: rejectExternalGitLab });
  const { result } = await mcp.request('tools/call', { name: 'wait_ci', arguments: { url } });
  assert.equal(result?.isError, undefined, result?.content[0]?.text);
  assert.equal(result?.structuredContent?.project, 'owner/repo/actions');
  assert.equal(result?.structuredContent?.outcome, 'success');
  assert.equal(result?.structuredContent?.source, 'local_cli');
  for (const [provider, api] of [[gitHub, gitHubApi], [gitLab, gitLabApi]]) {
    const calls = (await provider.calls()).filter(({ command }) => command === 'curl');
    assert.deepEqual(calls.map(({ args, tokenMatched }) => [args.at(-1), tokenMatched]), [[api, true]]);
  }
});

test('wait_ci rejects mismatched run, attempt and redirect from the selected GitHub API', { timeout: 5000 }, async (t) => {
  const host = 'forge.example';
  const base = 'https://forge.example/api/v3/repos/owner/repo/actions';
  const local = await fakeLocalGitHub(t, {
    credentials: { [host]: 'dummy-server' },
    supportsNoRefresh: false,
    responses: {
      [base + '/jobs/9']: { status: 200, host, data: { id: 9, run_id: 43, status: 'completed', conclusion: 'success' } },
      [base + '/runs/42/attempts/2']: { status: 200, host, data: { id: 42, run_attempt: 3, status: 'completed', conclusion: 'success' } },
      [base + '/runs/42']: { status: 302, host, data: { id: 42, status: 'completed', conclusion: 'success', location: 'https://unsafe.test' } },
    },
  });
  const mcp = await openMcp(t, { env: local.env, intercept: rejectGitHub('GitHub API вернул HTTP 403') });
  for (const url of [
    githubJobUrl,
    githubJobUrl.replace('/job/9', '/attempts/2'),
    githubJobUrl.replace('/job/9', ''),
    githubJobUrl.replace('forge.example', 'missing.example'),
  ]) {
    const { result } = await mcp.request('tools/call', { name: 'wait_ci', arguments: { url } });
    assert.equal(result?.isError, true);
    assert.doesNotMatch(JSON.stringify(result), /dummy-server|unsafe\.test|unsafe CLI output|unknown flag|HTTP 403/);
  }
  const calls = await local.calls();
  assert.deepEqual(calls.filter(({ command }) => command === 'curl').map(({ args }) => args.at(-1)),
    [base + '/jobs/9', base + '/runs/42/attempts/2', base + '/runs/42']);
  assert.ok(calls.filter(({ command }) => command === 'curl').every(({ tokenMatched }) => tokenMatched));
  const commands = calls.filter(({ command }) => command === 'gh');
  assert.ok(commands.some(({ args }) => args.includes('--no-refresh')));
  assert.ok(commands.some(({ args }) => !args.includes('--no-refresh')));
});

test('wait_ci spends only the remainder of its deadline waiting for the GitHub API', { timeout: 5000 }, async (t) => {
  const api = 'https://forge.example/api/v3/repos/owner/repo/actions/jobs/9';
  const local = await fakeLocalGitHub(t, {
    credentials: { 'forge.example': 'dummy-server' },
    responses: { [api]: { status: 200, host: 'forge.example', data: { id: 9, run_id: 42, status: 'queued' } } },
  });
  const mcp = await openMcp(t, { env: local.env, intercept({ request }, reply) {
    if (request?.params?.name !== 'wait_ci') return false;
    setTimeout(() => reply(toolError(request, unavailableGitHub)), 300);
    return true;
  } });
  const { result } = await mcp.request('tools/call', { name: 'wait_ci', arguments: { url: githubJobUrl, timeout_seconds: 3 } });
  assert.equal(result?.structuredContent?.waitStatus, 'timeout');
  assert.equal(result.structuredContent.status, 'queued');
  assert.equal(result.structuredContent.outcome, null);
  const [{ args }] = (await local.calls()).filter(({ command }) => command === 'curl');
  assert.ok(Number(args[args.indexOf('--max-time') + 1]) <= 2.7);
});

test('wait_ci polls GitHub again after an in-progress response', { timeout: 6000 }, async (t) => {
  const api = 'https://forge.example/api/v3/repos/owner/repo/actions/jobs/9';
  const local = await fakeLocalGitHub(t, {
    credentials: { 'forge.example': 'dummy-server' },
    responses: { [api]: { status: 200, host: 'forge.example', index: true, data: [
      { id: 9, run_id: 42, status: 'in_progress' },
      { id: 9, run_id: 42, status: 'completed', conclusion: 'timed_out' },
    ] } },
  });
  const mcp = await openMcp(t, { env: local.env, intercept: rejectGitHub('GitHub API вернул HTTP 401') });
  const { result } = await mcp.request('tools/call', { name: 'wait_ci', arguments: { url: githubJobUrl, timeout_seconds: 4 } });
  assert.equal(result?.structuredContent?.waitStatus, 'completed');
  assert.equal(result.structuredContent.conclusion, 'timed_out');
  assert.equal(result.structuredContent.outcome, 'failed');
  assert.equal((await local.calls()).filter(({ command }) => command === 'curl').length, 2);
});

for (const [status, conclusion, outcome] of [
  ['requested', 'action_required', 'manual'],
  ['completed', 'future_conclusion', null],
  ['completed', null],
  ['unsafe status', null],
]) {
  test(`wait_ci handles GitHub status ${status} with conclusion ${conclusion}`, { timeout: 5000 }, async (t) => {
    const host = 'forge.example';
    const api = `https://${host}/api/v3/repos/owner/repo/actions/jobs/9`;
    const local = await fakeLocalGitHub(t, {
      credentials: { [host]: 'dummy-server' },
      responses: { [api]: { status: 200, host, data: { id: 9, run_id: 42, status, conclusion } } },
    });
    const mcp = await openMcp(t, { env: local.env, intercept: rejectGitHub() });
    const { result } = await mcp.request('tools/call', { name: 'wait_ci', arguments: { url: githubJobUrl, timeout_seconds: 2 } });
    if (outcome === undefined) {
      assert.equal(result?.isError, true);
      assert.doesNotMatch(JSON.stringify(result), /unsafe status|dummy-server/);
    } else {
      assert.equal(result?.structuredContent?.waitStatus, 'completed');
      assert.equal(result.structuredContent.status, status);
      assert.equal(result.structuredContent.conclusion, conclusion);
      assert.equal(result.structuredContent.outcome, outcome);
    }
  });
}

test('MCP cancellation aborts a local GitHub request while other tools remain available', { timeout: 5000 }, async (t) => {
  const api = 'https://forge.example/api/v3/repos/owner/repo/actions/jobs/9';
  const local = await fakeLocalGitHub(t, {
    credentials: { 'forge.example': 'dummy-server' },
    responses: { [api]: { host: 'forge.example', hang: true } },
  });
  const mcp = await openMcp(t, { env: local.env, intercept: rejectGitHub() });
  const pending = mcp.request('tools/call', { name: 'wait_ci', arguments: { url: githubJobUrl } }, 'github-wait');
  pending.catch(() => {});
  const { pid } = await Promise.race([waitForCurl(local), pending.then(() => assert.fail('wait_ci returned before requesting GitHub'))]);
  t.after(() => {
    try { process.kill(pid, 'SIGKILL'); } catch (error) { if (error.code !== 'ESRCH') throw error; }
  });
  const fast = await mcp.request('tools/call', { name: 'queue_status', arguments: {} });
  assert.equal(fast.result?.structuredContent.source, '/mcp');
  mcp.send('notifications/cancelled', { requestId: 'github-wait' });
  await waitForExit(pid);
  assert.ok(mcp.received.every(({ id }) => id !== 'github-wait'));
});
