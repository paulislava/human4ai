#!/usr/bin/env node
'use strict';
process.umask(0o077);
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const readline = require('node:readline');
const home = process.env.HUMAN4AI_HOME || path.join(os.homedir(), '.human4ai');
const port = Number(process.env.HUMAN4AI_PORT || 3217);
const base = `http://127.0.0.1:${port}`;
const version = require('./package.json').version;
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
async function tokenForHome() {
  fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  const file = path.join(home, 'token');
  try { fs.writeFileSync(file, crypto.randomBytes(32).toString('hex'), { flag: 'wx', mode: 0o600 }); } catch (error) { if (error.code !== 'EEXIST') throw error; }
  for (let i = 0; i < 100; i++) { const token = fs.readFileSync(file, 'utf8').trim(); if (/^[a-f0-9]{64}$/.test(token)) return token; await pause(20); }
  throw new Error('Invalid local token');
}
async function identity(token, management = false) {
  const nonce = crypto.randomBytes(32).toString('hex');
  const response = await fetch(`${base}/_human4ai/identity?nonce=${nonce}`, { redirect: 'error', signal: AbortSignal.timeout(1000) });
  if (response.status === 503) return null;
  if (!response.ok) throw new Error('foreign listener');
  const body = await response.json();
  if ((!management && body.version !== version)
    || typeof body.version !== 'string' || !/^\d+\.\d+\.\d+(?:[-+][\w.+-]+)?$/.test(body.version)
    || !Number.isSafeInteger(body.pid) || body.pid <= 1 || !/^[a-f0-9]{64}$/.test(body.instanceId || '')
    || !/^[a-f0-9]{64}$/.test(body.signature || '')) throw new Error('foreign listener');
  const expected = crypto.createHmac('sha256', token).update(`${nonce}:${body.version}:${body.pid}:${body.instanceId}`).digest();
  if (!crypto.timingSafeEqual(expected, Buffer.from(body.signature, 'hex'))) throw new Error('foreign listener');
  return body;
}
async function connect(token, start, signal) {
  let launched = false;
  for (let i = 0; i < 150; i++) {
    if (signal?.aborted) throw new Error('Остановка');
    try { const result = await identity(token, !start); if (result) return result; }
    catch (error) {
      if (error.message === 'foreign listener' || error instanceof SyntaxError) throw new Error('Порт занят другим процессом');
      if (!start) throw new Error('Daemon не запущен');
      if (!launched) {
        const log = fs.openSync(path.join(home, 'daemon.log'), 'a', 0o600);
        const child = spawn(process.execPath, [path.join(__dirname, 'daemon.js')], { detached: true, stdio: ['ignore', log, log], env: { PATH: process.env.PATH, HOME: process.env.HOME, HUMAN4AI_HOME: home, HUMAN4AI_PORT: String(port) } });
        child.unref(); fs.closeSync(log); launched = true;
      }
    }
    await pause(100);
  }
  throw new Error('Daemon не готов');
}
async function forward(msg, daemon, token, signal) {
  const body = JSON.stringify(msg);
  const nonce = crypto.randomBytes(32).toString('hex');
  const timestamp = String(Date.now());
  const sign = value => crypto.createHmac('sha256', token).update(value).digest();
  const signature = sign(`request:${daemon.instanceId}:${nonce}:${timestamp}:${body}`).toString('hex');
  const response = await fetch(`${base}/mcp`, {
    method: 'POST', headers: {
      'content-type': 'application/json', 'x-human4ai-nonce': nonce,
      'x-human4ai-time': timestamp, 'x-human4ai-signature': signature,
    }, body, redirect: 'error', signal,
  });
  if (!response.ok) throw new Error('HTTP error');
  if (!Object.prototype.hasOwnProperty.call(msg, 'id')) {
    await response.body?.cancel();
    return;
  }
  const result = await response.json();
  const proof = response.headers.get('x-human4ai-signature') || '';
  if (!/^[a-f0-9]{64}$/.test(proof) ||
      !crypto.timingSafeEqual(sign(`response:${daemon.instanceId}:${nonce}:${response.status}:${JSON.stringify(result)}`), Buffer.from(proof, 'hex'))) {
    throw new Error('Invalid response');
  }
  return result;
}

async function main() {
  const token = await tokenForHome();
  if (process.argv[2] === '--call-tool') {
    const name = process.argv[3];
    if (!['stations_list', 'ocr', 'queue_status', 'alice_say', 'salute_say', 'voice_say', 'telegram_send'].includes(name)) throw new Error('Недопустимая команда');
    const args = JSON.parse(fs.readFileSync(0, 'utf8'));
    const signal = AbortSignal.timeout(name === 'ocr' ? 130_000 : 40_000);
    const daemon = await connect(token, true, signal);
    const response = await forward({
      jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args },
    }, daemon, token, signal);
    process.stdout.write(JSON.stringify(response) + '\n');
    return;
  }
  if (process.argv[2] === '--status' || process.argv[2] === '--stop') {
    const info = await connect(token, false);
    if (process.argv[2] === '--stop') {
      process.kill(info.pid, 'SIGTERM');
      for (let i = 0; i < 100; i++) {
        try {
          process.kill(info.pid, 0);
        } catch (error) {
          if (error.code === 'ESRCH') return;
          throw error;
        }
        await pause(50);
      }
      throw new Error('Daemon ещё завершает открытые запросы');
    }
    process.stdout.write(JSON.stringify({ pid: info.pid, version: info.version }) + '\n'); return;
  }
  const sessionId = crypto.randomUUID();
  const pending = new Map(); const controllers = new Set(); let closed = false;
  const output = msg => { if (!closed) process.stdout.write(JSON.stringify(msg) + '\n'); };
  const fail = (id, code, message) => output({ jsonrpc: '2.0', id, error: { code, message } });
  const startup = new AbortController();
  const ready = connect(token, true, startup.signal);
  ready.catch(() => {});
  const input = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  input.on('line', line => {
    let msg; try { msg = JSON.parse(line); } catch (_) { fail(null, -32700, 'Ошибка разбора JSON'); return; }
    if (!msg || typeof msg !== 'object' || Array.isArray(msg) || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') { fail(null, -32600, 'Некорректный запрос'); return; }
    if (msg.method === 'tools/call') {
      msg.params = { ...msg.params, _meta: { ...msg.params?._meta, 'human4ai/session-id': sessionId } };
    }
    const hasId = Object.prototype.hasOwnProperty.call(msg, 'id');
    if (msg.method === 'notifications/cancelled') pending.get(msg.params?.requestId)?.abort();
    const controller = new AbortController(); controllers.add(controller); if (hasId) pending.set(msg.id, controller);
    void (async () => {
      try {
        const daemon = await ready; if (closed || controller.signal.aborted) return;
        const result = await forward(msg, daemon, token, controller.signal);
        if (hasId) output(result);
      } catch (_) { if (hasId && !controller.signal.aborted) fail(msg.id, -32000, 'Локальный daemon недоступен'); }
      finally { controllers.delete(controller); if (hasId && pending.get(msg.id) === controller) pending.delete(msg.id); }
    })();
  });
  const shutdown = () => { closed = true; startup.abort(); for (const c of controllers) c.abort(); input.close(); };
  input.on('close', shutdown); process.on('SIGINT', shutdown); process.on('SIGTERM', shutdown);
}
main().catch(() => { process.stderr.write('Ошибка запуска локального human4ai\n'); process.exitCode = 1; });
