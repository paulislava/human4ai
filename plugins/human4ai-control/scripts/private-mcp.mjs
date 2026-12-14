#!/usr/bin/env node
import { createInterface } from 'node:readline';
import { readFile, stat } from 'node:fs/promises';
import { request as httpsRequest } from 'node:https';
import { execFile } from 'node:child_process';
import { delimiter, join, parse as parsePath, resolve } from 'node:path';
import { homedir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';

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

const run = promisify(execFile);
const localGitLabErrors = new Set([
  'ссылка должна относиться к настроенному инстансу GitLab',
  'GitLab не настроен: нужны GITLAB_BASE_URL и токен API или вебхука',
]);
const gitLabOutcomes = new Map([
  ['success', 'success'], ['failed', 'failed'], ['canceled', 'canceled'], ['cancelled', 'canceled'],
  ['skipped', 'skipped'], ['manual', 'manual'], ['blocked', 'manual'],
]);
const gitLabActiveStatuses = new Set([
  'created', 'waiting_for_resource', 'preparing', 'pending', 'running', 'scheduled',
  'waiting_for_callback', 'canceling',
]);

function localGitLabTarget(upstream, rawUrl) {
  const { isError, content } = upstream ?? {};
  if (isError !== true || content?.length !== 1 || content[0]?.type !== 'text' ||
      !localGitLabErrors.has(content[0].text) || typeof rawUrl !== 'string') return null;

  try {
    const text = rawUrl.trim();
    if (/[\u0000-\u0020\u007f\\]/.test(text)) return null;
    const url = new URL(text);
    if (url.protocol !== 'https:' || url.username || url.password) return null;
    const match = url.pathname.match(/^\/(.+?)\/(?:-\/)?(pipelines|jobs)\/(\d+)\/?$/);
    if (!match) return null;
    const [, projectPath, type, rawId] = match;
    const parts = projectPath.split('/').map(decodeURIComponent);
    const id = Number(rawId);
    if (parts.length < 2 || parts.some((part) => !/^[a-z0-9_.-]+$/i.test(part) || ['.', '..', '-'].includes(part)) ||
        !Number.isSafeInteger(id) || id < 1) return null;
    const project = parts.join('/');
    return {
      host: url.host,
      apiUrl: `${url.origin}/api/v4/projects/${encodeURIComponent(project)}/${type}/${id}`,
      state: {
        source: 'local_cli',
        kind: type === 'jobs' ? 'job' : 'pipeline',
        id,
        project,
        url: `${url.origin}/${project}/-/${type}/${id}`,
        status: null,
        outcome: null,
      },
    };
  } catch {
    return null;
  }
}

function localGitLabEnv() {
  // The local commands only need path, user directory and connection settings.
  // In particular, no environment token can override the exact host's token.
  const connectionEnv = [
    'HOME', 'USER', 'LOGNAME', 'TMPDIR', 'XDG_CONFIG_HOME', 'XDG_CACHE_HOME', 'XDG_DATA_HOME', 'XDG_RUNTIME_DIR',
    'GLAB_CONFIG_DIR', 'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'ALL_PROXY',
    'http_proxy', 'https_proxy', 'no_proxy', 'all_proxy', 'SSL_CERT_FILE', 'SSL_CERT_DIR',
  ];
  const path = [process.env.PATH, '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin']
    .filter(Boolean).join(delimiter);
  return {
    ...Object.fromEntries(connectionEnv.map((key) => [key, process.env[key]])),
    PATH: path,
    NO_COLOR: '1',
  };
}

async function glabConfigPath() {
  if (process.env.GLAB_CONFIG_DIR) return resolve(process.env.GLAB_CONFIG_DIR, 'config.yml');

  const home = homedir();
  const isMac = process.platform === 'darwin';
  if (isMac) {
    const legacy = join(home, '.config', 'glab-cli', 'config.yml');
    try {
      await stat(legacy);
      return legacy;
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
  const configHome = process.env.XDG_CONFIG_HOME || (isMac ? join(home, 'Library', 'Application Support') : join(home, '.config'));
  return resolve(configHome, 'glab-cli', 'config.yml');
}

// glab config get token --host can fall back to a top-level token. Read only
// the exact host:port record instead, using the platform's safe YAML parser.
const readGlabToken = `
path, host = ARGV
File.open(path, File::RDONLY | File::NONBLOCK) do |file|
  info = file.stat
  exit unless info.file? && (info.mode & 0077).zero?
  data = file.read(1048577)
  exit if !data || data.bytesize > 1048576
  config = YAML.safe_load(data, permitted_classes: [Date, Time], aliases: false)
  hosts = config['hosts'] if config.is_a?(Hash)
  entry = hosts[host] if hosts.is_a?(Hash)
  token = entry['token'] if entry.is_a?(Hash)
  print token if token.is_a?(String)
end
`;

function localGitLabResult(state, waitStatus) {
  const data = { waitStatus, ...state };
  return { content: [{ type: 'text', text: JSON.stringify(data) }], structuredContent: data };
}

async function readLocalGitLab(target, token, timeoutMs, options) {
  const curl = process.platform === 'darwin' ? '/usr/bin/curl' : 'curl';
  const request = run(curl, [
    '--disable', '--silent', '--show-error', '--proto', '=https',
    '--max-time', String(Math.max(1, timeoutMs) / 1_000),
    '--write-out', '\n%{http_code}', '--header', '@-', '--', target.apiUrl,
  ], options);
  // CURLOPT_FOLLOWLOCATION is off by default. Keep the credential in stdin so
  // it is not visible in the command line or copied into the process environment.
  request.child.stdin.on('error', () => {});
  request.child.stdin.end(`PRIVATE-TOKEN: ${token}\n`);
  const { stdout } = await request;
  const separator = stdout.lastIndexOf('\n');
  if (separator < 0 || !/^2[0-9]{2}$/.test(stdout.slice(separator + 1))) throw new Error();
  return JSON.parse(stdout.slice(0, separator));
}

async function waitWithLocalGitLab(target, requestedSeconds, startedAt, outerSignal) {
  const timeoutMs = Number.isFinite(requestedSeconds) ? Math.max(1_000, Math.min(600_000, requestedSeconds * 1_000)) : 600_000;
  const expiresAt = startedAt + timeoutMs;
  const remainingMs = expiresAt - Date.now();
  let state = target.state;
  if (remainingMs <= 0) return localGitLabResult(state, 'timeout');

  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(), remainingMs);
  const signal = AbortSignal.any([outerSignal, deadline.signal]);
  const options = {
    signal, env: localGitLabEnv(), cwd: parsePath(process.cwd()).root, maxBuffer: 1024 * 1024,
  };
  try {
    signal.throwIfAborted();
    const ruby = process.platform === 'darwin' ? '/usr/bin/ruby' : 'ruby';
    const configPath = await glabConfigPath();
    const { stdout: token } = await run(ruby, ['-rdate', '-ryaml', '-e', readGlabToken, '--', configPath, target.host], options);
    if (!/^[!-~]{1,4096}$/.test(token)) {
      return { isError: true, content: [{ type: 'text', text: 'Для хоста ссылки нужен локальный токен glab.' }] };
    }

    while (Date.now() < expiresAt) {
      const entity = await readLocalGitLab(target, token, expiresAt - Date.now(), options);
      const status = typeof entity?.status === 'string' ? entity.status.toLowerCase() : null;
      const outcome = gitLabOutcomes.get(status) ?? null;
      if (entity?.id !== target.state.id || (!outcome && !gitLabActiveStatuses.has(status))) throw new Error();
      state = { ...state, status, outcome, receivedAt: Date.now() };
      if (outcome) return localGitLabResult(state, 'completed');
      await delay(2_000, undefined, { signal });
    }
    return localGitLabResult(state, 'timeout');
  } catch (error) {
    outerSignal.throwIfAborted();
    if (deadline.signal.aborted || error.code === 28) return localGitLabResult(state, 'timeout');
    const message = error.code === 'ENOENT'
      ? 'Для локального ожидания GitLab CI нужны локальная конфигурация glab, Ruby и curl.'
      : 'Не удалось прочитать статус GitLab CI. Проверьте локальный доступ к хосту ссылки.';
    return { isError: true, content: [{ type: 'text', text: message }] };
  } finally {
    clearTimeout(timer);
  }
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
      const startedAt = Date.now();
      const response = await forward(entry.name, request, signal);
      if (response === undefined) throw new Error();
      if (entry.name === 'human4ai' && params.name === 'wait_ci') {
        const args = params.arguments;
        const target = localGitLabTarget(response.result, args?.url);
        if (target) return result(id, await waitWithLocalGitLab(target, args.timeout_seconds, startedAt, signal));
      }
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
