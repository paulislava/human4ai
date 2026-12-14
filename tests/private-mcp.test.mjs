import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const origin = 'https://human4ai.test';
const server = fileURLToPath(new URL('../plugins/human4ai-control/scripts/private-mcp.mjs', import.meta.url));
const services = {
  '/mcp': {
    key: 'human4ai',
    names: ['ask_user', 'wait_answer', 'cancel_ask', 'alice_say', 'wait_ci', 'queue_status'],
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

async function openMcp(t, { mode = 'all', catalogs = {}, intercept, mockClock = false, ownerToken } = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'human4ai-private-mcp-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const configPath = join(directory, 'mcp.json');
  const effectiveCredentials = ownerToken ? { ownerToken }
    : mode === 'all' ? credentials : { [mode]: credentials[mode] };
  await writeFile(configPath, JSON.stringify({ origin, ...effectiveCredentials }), { mode: 0o600 });
  const child = fork(server, [mode, configPath], {
    execArgv: ['--import', preload],
    env: { ...process.env, HUMAN4AI_TEST_MOCK_CLOCK: mockClock ? '1' : '0' },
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
  return { initialize, request, send, requests, received, headersTimeouts };
}

const byName = (a, b) => a.name.localeCompare(b.name);
const longWait = { url: 'https://gitlab.example/group/repo/-/jobs/123', timeout_seconds: 600 };

test('all exposes the 18 upstream tools with their schemas and routes every call to its service', { timeout: 5000 }, async (t) => {
  const mcp = await openMcp(t);
  await mcp.initialize();
  const listing = await mcp.request('tools/list');
  const expected = Object.values(services).flatMap(({ names }) => names.map(tool));
  assert.equal(listing.result?.tools.length, 18);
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

test('all discovers all 18 tools and calls each endpoint using only the dedicated owner key', { timeout: 5000 }, async (t) => {
  const ownerToken = 'a1'.repeat(32);
  const mcp = await openMcp(t, { ownerToken });
  await mcp.initialize();
  const { result: catalog } = await mcp.request('tools/list');
  assert.equal(catalog.tools.length, 18);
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
