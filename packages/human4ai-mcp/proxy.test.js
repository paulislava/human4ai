const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync, execFileSync } = require('child_process');
beforeAll(() => execFileSync(path.join(__dirname, '../../node_modules/.bin/tsc'), ['-p', path.join(__dirname, 'tsconfig.json')]));
const bin = path.join(__dirname, 'bin.js');
jest.setTimeout(30000);
const freePort = async () => { const s = http.createServer(); await new Promise(r => s.listen(0, '127.0.0.1', r)); const p = s.address().port; await new Promise(r => s.close(r)); return p; };
const environment = (home, port) => ({ PATH: process.env.PATH, HOME: process.env.HOME, HUMAN4AI_HOME: home, HUMAN4AI_PORT: String(port) });
const run = (env, arg) => spawnSync(process.execPath, [bin, arg], { env, encoding: 'utf8', timeout: 5000 });
function client(env, cwd) {
  const child = spawn(process.execPath, [bin], { env, cwd, stdio: 'pipe' });
  let buffer = ''; const replies = new Map();
  child.stdout.on('data', data => { buffer += data; let i; while ((i = buffer.indexOf('\n')) >= 0) { const line = buffer.slice(0, i); buffer = buffer.slice(i + 1); const msg = JSON.parse(line); replies.get(msg.id)?.(msg); } });
  return { child, request(id, method, params) { return new Promise((resolve, reject) => { const timer = setTimeout(() => reject(new Error(`no ${method} response`)), 8000); replies.set(id, msg => { clearTimeout(timer); resolve(msg); }); child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, ...(method === 'initialize' ? { params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '1' } } } : { params }) }) + '\n'); }); } };
}
test('два клиента используют один daemon; EOF и перезапуск daemon', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'human4ai-test-')); const port = await freePort(); const env = environment(home, port);
  const a = client(env), b = client(env);
  try {
    const [one, two] = await Promise.all([a.request(1, 'initialize'), b.request(2, 'initialize')]);
    expect(one.result.serverInfo).toBeDefined(); expect(two.result.serverInfo).toBeDefined();
    const first = JSON.parse(run(env, '--status').stdout); expect(first.pid).toBeGreaterThan(0);
    a.child.stdin.end();
    expect((await b.request(3, 'tools/list')).result.tools.length).toBeGreaterThan(0);
    expect(JSON.parse(run(env, '--status').stdout).pid).toBe(first.pid);
    expect(run(env, '--stop').status).toBe(0);
    const c = client(env);
    try { expect((await c.request(4, 'initialize')).result).toBeDefined(); expect(JSON.parse(run(env, '--status').stdout).pid).not.toBe(first.pid); } finally { c.child.stdin.end(); }
  } finally { a.child.kill(); b.child.kill(); run(env, '--stop'); fs.rmSync(home, { recursive: true, force: true }); }
});
test('локальный MCP передаёт контекст сессии для прогресса без thread_id', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'human4ai-session-'));
  const env = environment(home, await freePort());
  const c = client(env);
  try {
    const { result } = await c.request(1, 'tools/call', {
      name: 'notify_progress',
      arguments: { text: 'Сборка завершена', kind: 'result', event_id: 'build' },
    });
    expect(result.isError).toBeUndefined();
    expect(['disabled', 'muted']).toContain(result.structuredContent.status);
  } finally {
    c.child.kill();
    run(env, '--stop');
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('CLI использует подписанный однократный вызов той же локальной службы', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'human4ai-voice-cli-'));
  const env = environment(home, await freePort());
  try {
    for (const name of ['stations_list', 'ocr']) {
      const call = spawnSync(process.execPath, [bin, '--call-tool', name], {
        env, input: '{}', encoding: 'utf8', timeout: 12_000,
      });
      expect(call.status).toBe(0);
      const result = JSON.parse(call.stdout).result;
      if (name === 'stations_list') expect(result.structuredContent).toEqual({ stations: [] });
      else expect(result.isError).toBe(true);
    }
    const invoked = spawnSync(process.execPath, [bin, '--call-tool', 'queue_status'], {
      env, input: '{}', encoding: 'utf8', timeout: 12_000,
    });
    expect(invoked.status).toBe(0);
    expect(JSON.parse(invoked.stdout).result.structuredContent).toEqual({
      pending: [], stations: [], station_details: [],
    });
    expect(JSON.parse(run(env, '--status').stdout).pid).toBeGreaterThan(0);
  } finally {
    run(env, '--stop');
    fs.rmSync(home, { recursive: true, force: true });
  }
});
test('чужой процесс на порту не запускает SQLite', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'human4ai-test-')); const headers = []; const server = http.createServer((req, res) => { headers.push(req.headers.authorization); res.end('foreign'); });
  await new Promise(r => server.listen(0, '127.0.0.1', r)); const env = environment(home, server.address().port); const c = client(env);
  try { const result = await c.request(1, 'initialize'); expect(result.error).toBeDefined(); expect(fs.existsSync(path.join(home, 'human4ai.sqlite'))).toBe(false); expect(headers.length).toBeGreaterThan(0); expect(headers.every(value => value === undefined)).toBe(true); }
  finally { c.child.kill(); await new Promise(r => server.close(r)); fs.rmSync(home, { recursive: true, force: true }); }
});

test('команда статуса распознаёт подписанный daemon прежней версии', async () => {
  const crypto = require('node:crypto');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'human4ai-old-daemon-'));
  const token = crypto.randomBytes(32).toString('hex');
  fs.writeFileSync(path.join(home, 'token'), token, { mode: 0o600 });
  const version = '1.0.0';
  const instanceId = crypto.randomBytes(32).toString('hex');
  const server = http.createServer((req, res) => {
    const nonce = new URL(req.url, 'http://localhost').searchParams.get('nonce');
    const signature = crypto.createHmac('sha256', token)
      .update(`${nonce}:${version}:${process.pid}:${instanceId}`).digest('hex');
    res.end(JSON.stringify({ version, pid: process.pid, instanceId, signature }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const env = environment(home, server.address().port);
    const status = await new Promise((resolve, reject) => {
      require('node:child_process').execFile(process.execPath, [bin, '--status'], { env, timeout: 5000 },
        (error, stdout) => error ? reject(error) : resolve(JSON.parse(stdout)));
    });
    expect(status).toEqual({ version, pid: process.pid });
  } finally {
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(home, { recursive: true, force: true });
  }
});

 test('daemon не загружает .env рабочего каталога клиента', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'human4ai-cwd-')); const cwd = path.join(root, 'cwd'); fs.mkdirSync(cwd);
  fs.writeFileSync(path.join(cwd, '.env'), 'VOICE_PC_PROXY=not-a-url\nDATABASE_PATH=/invalid/untrusted.sqlite\n');
  const home = path.join(root, 'state'); const env = environment(home, await freePort()); const c = client(env, cwd);
  try { expect((await c.request(1, 'initialize')).result.serverInfo).toBeDefined(); expect(fs.existsSync(path.join(home, 'human4ai.sqlite'))).toBe(true); }
  finally { c.child.kill(); run(env, '--stop'); fs.rmSync(root, { recursive: true, force: true }); }
});

test('подмена daemon после подключения не раскрывает токен и не подделывает ответ', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'human4ai-replace-')); const port = await freePort(); const env = environment(home, port); const c = client(env); let server;
  try {
    expect((await c.request(1, 'initialize')).result).toBeDefined();
    expect(run(env, '--stop').status).toBe(0);
    const received = [];
    server = http.createServer(async (req, res) => { let body = ''; for await (const part of req) body += part; received.push({ auth: req.headers.authorization, body }); res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({jsonrpc:'2.0',id:2,result:{fake:true}})); });
    await new Promise(resolve => server.listen(port, '127.0.0.1', resolve));
    const response = await c.request(2, 'ping');
    const token = fs.readFileSync(path.join(home, 'token'), 'utf8').trim();
    expect(received.length).toBe(1);
    expect(received[0].auth === undefined).toBe(true);
    expect(JSON.stringify(received)).not.toContain(token);
    expect(response.error).toBeDefined();
  } finally { c.child.kill(); if (server) await new Promise(resolve => server.close(resolve)); fs.rmSync(home, { recursive: true, force: true }); }
});

test('daemon отклоняет повтор подписанного запроса и подмену тела', async () => {
  const crypto = require('node:crypto'); const home = fs.mkdtempSync(path.join(os.tmpdir(), 'human4ai-auth-')); const port = await freePort(); const env = environment(home, port); const c = client(env);
  try {
    expect((await c.request(1, 'initialize')).result).toBeDefined();
    const token = fs.readFileSync(path.join(home, 'token'), 'utf8').trim(); const nonce = crypto.randomBytes(32).toString('hex'); const timestamp = String(Date.now()); const body = JSON.stringify({jsonrpc:'2.0',id:5,method:'ping'});
    const identityUrl = `http://127.0.0.1:${port}/_human4ai/identity?nonce=${crypto.randomBytes(32).toString('hex')}`;
    expect((await fetch(identityUrl, { method: 'POST' })).status).toBe(405);
    const identity = await (await fetch(identityUrl)).json();
    const signature = crypto.createHmac('sha256', token).update(`request:${identity.instanceId}:${nonce}:${timestamp}:${body}`).digest('hex');
    const headers = {'content-type':'application/json','x-human4ai-nonce':nonce,'x-human4ai-time':timestamp,'x-human4ai-signature':signature}; const url = `http://127.0.0.1:${port}/mcp`;
    expect((await fetch(url, {method:'POST',headers,body:JSON.stringify({jsonrpc:'2.0',id:5,method:'tools/list'})})).status).toBe(401);
    expect((await fetch(url, {method:'POST',headers,body})).status).toBe(200);
    expect((await fetch(url, {method:'POST',headers,body})).status).toBe(401);
  } finally { c.child.kill(); run(env, '--stop'); fs.rmSync(home, {recursive:true,force:true}); }
});

test('подписанный запрос нельзя повторить после перезапуска daemon', async () => {
  const crypto = require('node:crypto'); const home = fs.mkdtempSync(path.join(os.tmpdir(), 'human4ai-restart-auth-')); const port = await freePort(); const env = environment(home, port); const a = client(env); let b;
  try {
    expect((await a.request(1, 'initialize')).result).toBeDefined(); const token = fs.readFileSync(path.join(home, 'token'), 'utf8').trim(); const base = `http://127.0.0.1:${port}`;
    const identity = await (await fetch(`${base}/_human4ai/identity?nonce=${crypto.randomBytes(32).toString('hex')}`)).json();
    const nonce = crypto.randomBytes(32).toString('hex'); const timestamp = String(Date.now()); const body = JSON.stringify({jsonrpc:'2.0',id:5,method:'ping'});
    const instance = identity.instanceId ? `${identity.instanceId}:` : '';
    const signature = crypto.createHmac('sha256', token).update(`request:${instance}${nonce}:${timestamp}:${body}`).digest('hex'); const headers = {'content-type':'application/json','x-human4ai-nonce':nonce,'x-human4ai-time':timestamp,'x-human4ai-signature':signature};
    expect((await fetch(`${base}/mcp`, {method:'POST',headers,body})).status).toBe(200);
    expect(run(env, '--stop').status).toBe(0); b = client(env); expect((await b.request(2, 'initialize')).result).toBeDefined();
    expect((await fetch(`${base}/mcp`, {method:'POST',headers,body})).status).toBe(401);
    expect((await a.request(3, 'ping')).error).toBeDefined();
  } finally { a.child.kill(); b?.child.kill(); run(env, '--stop'); fs.rmSync(home, {recursive:true,force:true}); }
});
