#!/usr/bin/env node
import { createInterface } from 'node:readline';
import { readFile, stat } from 'node:fs/promises';
import { request as httpsRequest } from 'node:https';

const protocolVersion = '2025-06-18';
const routes = {
  human4ai: '/mcp',
  'smart-home': '/mcp/smart-home',
  'codex-status': '/mcp/codex-status',
  plans: '/mcp/plans',
};

const [, , service, configPath] = process.argv;
const unified = service === 'all';
if ((!unified && (service === 'human4ai' || !Object.hasOwn(routes, service))) || !configPath) {
  process.stderr.write('Укажите сервис и путь к закрытому файлу настроек.\n');
  process.exit(1);
}

const endpoints = new Map();
try {
  const info = await stat(configPath);
  if (!info.isFile() || (process.platform !== 'win32' && (info.mode & 0o077))) throw new Error();
  const config = JSON.parse(await readFile(configPath, 'utf8'));
  const origin = new URL(config.origin);
  if (origin.protocol !== 'https:' || origin.username || origin.password ||
      origin.pathname !== '/' || origin.search || origin.hash) throw new Error();

  const services = unified ? Object.keys(routes) : [service];
  const ownerToken = config.ownerToken;
  if (ownerToken !== undefined && (!unified || typeof ownerToken !== 'string' ||
      !/^[a-f0-9]{64}$/.test(ownerToken) || services.some((name) => Object.hasOwn(config, name)))) {
    throw new Error();
  }
  const tokens = new Set();
  for (const name of services) {
    const token = ownerToken ?? config[name];
    if (ownerToken === undefined && (typeof token !== 'string' || !/^\S{32,}$/.test(token) || tokens.has(token))) {
      throw new Error();
    }
    tokens.add(token);
    endpoints.set(name, { url: new URL(routes[name], origin), token });
  }
} catch {
  process.stderr.write('Закрытый файл настроек MCP недоступен или имеет неверный формат.\n');
  process.exit(1);
}

function forwardHttps(url, { method, headers, body, signal }) {
  // The core MCP can take 600 seconds before sending response headers.
  // Use only the request deadline set by forward(), including while reading the body.
  return new Promise((resolve, reject) => {
    const upstream = httpsRequest(url, { method, headers, signal, agent: false }, async (response) => {
      try {
        const status = response.statusCode;
        if (status < 200 || status >= 300) {
          response.destroy();
          throw new Error();
        }
        const chunks = [];
        for await (const chunk of response) chunks.push(chunk);
        if (status === 202 || status === 204) resolve();
        else resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch (error) {
        reject(error);
      }
    });
    upstream.once('error', reject);
    upstream.end(body);
  });
}

async function forward(name, request, signal) {
  signal.throwIfAborted();
  const { url, token } = endpoints.get(name);
  const timeoutMs = name === 'human4ai' && request.method === 'tools/call' ? 620_000 : 20_000;
  const controller = new AbortController();
  const abort = () => controller.abort();
  const timer = setTimeout(abort, timeoutMs);
  signal.addEventListener('abort', abort, { once: true });
  try {
    const options = {
      method: 'POST',
      headers: {
        authorization: 'Bearer ' + token,
        'content-type': 'application/json',
        accept: unified ? 'application/json' : 'application/json, text/event-stream',
        'mcp-protocol-version': protocolVersion,
      },
      body: JSON.stringify(request),
      signal: controller.signal,
    };
    if (unified) return await forwardHttps(url, options);
    const response = await fetch(url, { ...options, redirect: 'error' });
    if (!response.ok) throw new Error();
    if (request.id === undefined || response.status === 202 || response.status === 204) return;
    return await response.json();
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', abort);
  }
}

let catalog;
let discoveryId = 0;

async function discoverTools(signal) {
  const listings = await Promise.all([...endpoints.keys()].map(async (name) => {
    const response = await forward(name, {
      jsonrpc: '2.0', id: ++discoveryId, method: 'tools/list',
    }, signal);
    if (!Array.isArray(response?.result?.tools) || response.result.nextCursor) throw new Error();
    return { name, tools: response.result.tools };
  }));

  const discovered = new Map();
  for (const { name, tools } of listings) {
    for (const tool of tools) {
      if (typeof tool?.name !== 'string' || !tool.name || discovered.has(tool.name)) throw new Error();
      discovered.set(tool.name, { name, tool });
    }
  }
  catalog = discovered;
  return discovered;
}

function result(id, value) {
  return { jsonrpc: '2.0', id, result: value };
}

function error(id, code, message) {
  return { jsonrpc: '2.0', id, error: { code, message } };
}

async function callUnified(request, signal) {
  const { id, method, params } = request;
  switch (method) {
    case 'initialize':
      return result(id, {
        protocolVersion,
        capabilities: { tools: {} },
        serverInfo: { name: 'human4ai', title: 'Human4AI', version: '1.0.0' },
      });
    case 'ping':
      return result(id, {});
    case 'tools/list': {
      const listing = await discoverTools(signal);
      return result(id, { tools: [...listing.values()].map(({ tool }) => tool) });
    }
    case 'tools/call': {
      const listing = catalog ?? await discoverTools(signal);
      const entry = listing.get(params?.name);
      if (!entry) return error(id, -32602, 'Неизвестный инструмент Human4AI.');
      const response = await forward(entry.name, request, signal);
      if (response === undefined) throw new Error();
      return response;
    }
    default:
      return error(id, -32601, 'Метод MCP не поддерживается.');
  }
}

const active = new Map();

function send(response) {
  process.stdout.write(JSON.stringify(response) + '\n');
}

async function dispatch(request) {
  const { id, method, params } = request;
  if (unified && method === 'notifications/cancelled') {
    active.get(params?.requestId)?.abort();
    return;
  }
  if (unified && id === undefined) return;

  const key = id === undefined ? Symbol() : id;
  if (active.has(key)) return;

  const controller = new AbortController();
  active.set(key, controller);
  try {
    const response = unified
      ? await callUnified(request, controller.signal)
      : await forward(service, request, controller.signal);
    if (response !== undefined && !controller.signal.aborted) send(response);
  } catch {
    if (!controller.signal.aborted && id !== undefined) {
      controller.abort();
      send(error(id, -32000, 'Сервис Human4AI недоступен или отклонил запрос.'));
    }
  } finally {
    active.delete(key);
  }
}

function parseRequest(line) {
  try {
    const request = JSON.parse(line);
    if (request && typeof request === 'object' && !Array.isArray(request)) return request;
  } catch {}
}

const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
if (unified) {
  input.on('line', (line) => {
    const request = parseRequest(line);
    if (request) void dispatch(request);
  });
  input.on('close', () => {
    for (const controller of active.values()) controller.abort();
  });
} else {
  for await (const line of input) {
    const request = parseRequest(line);
    if (request) await dispatch(request);
  }
}
