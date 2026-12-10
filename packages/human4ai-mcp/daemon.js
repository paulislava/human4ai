'use strict';
process.umask(0o077);
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const home = process.env.HUMAN4AI_HOME || path.join(require('node:os').homedir(), '.human4ai');
const token = fs.readFileSync(path.join(home, 'token'), 'utf8').trim();
process.env.DOTENV_CONFIG_PATH = path.join(home, '.env');
require('dotenv').config({ path: process.env.DOTENV_CONFIG_PATH, quiet: true });
const port = Number(process.env.HUMAN4AI_PORT || 3217);
process.env.MCP_TOKEN = token;
process.env.CLIENT_TOKENS = `${token}:local`;
process.env.DATABASE_PATH = path.join(home, 'human4ai.sqlite');
process.env.PUBLIC_URL = `http://127.0.0.1:${port}`;
const version = require('./package.json').version;
const { startRuntime } = require('./dist/index');
const instanceId = crypto.randomBytes(32).toString('hex');
const seen = new Map();
const sign = value => crypto.createHmac('sha256', token).update(value).digest('hex');
function localMcpAuth(req, res, next) {
  const nonce = req.header('x-human4ai-nonce') || '';
  const timestamp = req.header('x-human4ai-time') || '';
  const signature = req.header('x-human4ai-signature') || '';
  const now = Date.now();
  if (!/^[a-f0-9]{64}$/.test(nonce) || !/^\d{13}$/.test(timestamp) || Math.abs(now - Number(timestamp)) > 60000 || !/^[a-f0-9]{64}$/.test(signature)) return res.sendStatus(401);
  for (const [key, expiry] of seen) if (expiry <= now) seen.delete(key);
  const expected = Buffer.from(sign(`request:${instanceId}:${nonce}:${timestamp}:${JSON.stringify(req.body)}`), 'hex');
  if (seen.has(nonce) || seen.size >= 10000 || !crypto.timingSafeEqual(expected, Buffer.from(signature, 'hex'))) return res.sendStatus(401);
  seen.set(nonce, now + 120000);
  req.headers.authorization = `Bearer ${token}`;
  const json = res.json.bind(res);
  res.json = body => { res.setHeader('x-human4ai-signature', sign(`response:${instanceId}:${nonce}:${res.statusCode}:${JSON.stringify(body)}`)); return json(body); };
  next();
}
startRuntime({ host: '127.0.0.1', port, localMcpAuth, intercept(req, res, ready) {
  const [pathname, ...query] = (req.url || '').split('?');
  if (pathname !== '/_human4ai/identity') return false;
  if (req.method !== 'GET') { res.writeHead(405, { Allow: 'GET' }).end(); return true; }
  if (!ready) { res.writeHead(503).end(); return true; }
  const nonce = new URLSearchParams(query.join('?')).get('nonce') || '';
  if (!/^[a-f0-9]{64}$/.test(nonce)) { res.writeHead(400).end(); return true; }
  const pid = process.pid;
  const signature = crypto.createHmac('sha256', token).update(`${nonce}:${version}:${pid}:${instanceId}`).digest('hex');
  res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ version, pid, instanceId, signature })); return true;
} }).then(runtime => {
  let stopping = false;
  const shutdown = () => { if (stopping) return; stopping = true; void runtime.close().then(() => process.exit(0)); };
  process.on('SIGTERM', shutdown); process.on('SIGINT', shutdown);
}).catch(() => { process.exitCode = 1; });
