#!/usr/bin/env node
import { createInterface } from 'node:readline';
import { readFile, stat } from 'node:fs/promises';

const routes = {
  'smart-home': '/mcp/smart-home',
  'codex-status': '/mcp/codex-status',
  plans: '/mcp/plans',
};
const [, , service, configPath] = process.argv;
if (!Object.hasOwn(routes, service) || !configPath) {
  process.stderr.write('Укажите сервис и путь к закрытому файлу настроек.\n');
  process.exit(1);
}
let config;
let endpoint;
try {
  const info = await stat(configPath);
  if (!info.isFile() || (process.platform !== 'win32' && (info.mode & 0o077))) throw new Error();
  config = JSON.parse(await readFile(configPath, 'utf8'));
  const origin = new URL(config.origin);
  if (origin.protocol !== 'https:' || origin.username || origin.password ||
      origin.pathname !== '/' || origin.search || origin.hash ||
      !/^\S{32,}$/.test(config[service])) throw new Error();
  endpoint = new URL(routes[service], origin);
} catch {
  process.stderr.write('Закрытый файл настроек MCP недоступен или имеет неверный формат.\n');
  process.exit(1);
}

const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
for await (const line of input) {
  let request;
  try { request = JSON.parse(line); } catch { continue; }
  if (!request || typeof request !== 'object') continue;
  try {
    const response = await fetch(endpoint, {
      method: 'POST',
      redirect: 'error',
      headers: {
        authorization: 'Bearer ' + config[service],
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'mcp-protocol-version': '2025-06-18',
      },
      body: JSON.stringify(request),
      signal: AbortSignal.timeout(20000),
    });
    if (!response.ok) throw new Error('MCP request failed');
    if (request.id !== undefined && response.status !== 202 && response.status !== 204) {
      const result = await response.json();
      process.stdout.write(JSON.stringify(result) + '\n');
    }
  } catch {
    if (request.id !== undefined) process.stdout.write(JSON.stringify({
      jsonrpc: '2.0', id: request.id, error: { code: -32000, message: 'Сервис Human4AI недоступен или отклонил запрос.' },
    }) + '\n');
  }
}
