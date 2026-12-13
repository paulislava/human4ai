import { lookup } from 'node:dns/promises';
import { validateHeaderName, validateHeaderValue } from 'node:http';
import { Agent, request } from 'node:https';
import { BlockList, isIP } from 'node:net';

export class InputError extends Error {}

export interface Webhook {
  url: string;
  method: 'GET' | 'POST';
  query?: Record<string, string | boolean | number>;
  headers?: Record<string, string>;
  json?: unknown;
}

export type SwitchWebhooks = { endpoint: Webhook } | { on: Webhook; off: Webhook };
export type WebhookSender = (webhook: Webhook) => Promise<number>;

const restricted = new BlockList();
for (const [address, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24],
  ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24],
  ['203.0.113.0', 24], ['224.0.0.0', 3],
] as const) restricted.addSubnet(address, prefix, 'ipv4');
for (const [address, prefix] of [
  ['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20],
] as const) restricted.addSubnet(address, prefix, 'ipv6');

const globalV6 = new BlockList();
globalV6.addSubnet('2000::', 3, 'ipv6');
const deniedHeaders = new Set([
  'connection', 'content-length', 'expect', 'forwarded', 'host', 'keep-alive', 'proxy-authorization',
  'proxy-connection', 'te', 'trailer', 'transfer-encoding', 'upgrade', 'content-type', 'via', 'idempotency-key',
]);

export function isPublicAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) return !restricted.check(address, 'ipv4');
  return family === 6 && globalV6.check(address, 'ipv6') && !restricted.check(address, 'ipv6');
}

export function object(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new InputError('Ожидается объект');
  return value as Record<string, unknown>;
}

export function webhookUrl(value: unknown): URL {
  if (typeof value !== 'string' || value.length > 2048 || !/^https:\/\//i.test(value) || /[\u0000-\u0020\\]/.test(value)) {
    throw new InputError('Укажите публичный HTTPS URL');
  }
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new InputError('Укажите публичный HTTPS URL');
  }
  if (url.username || url.password || value.includes('#') || url.port) {
    throw new InputError('URL должен использовать HTTPS на порту 443, без реквизитов и фрагмента');
  }
  const hostname = url.hostname.replace(/^\[|\]$/g, '');
  const dnsName = hostname.replace(/\.$/, '');
  if (isIP(hostname) ? !isPublicAddress(hostname) :
    (!dnsName.includes('.') || /\.(?:localhost|local|localdomain|lan|internal|home\.arpa)$/i.test(dnsName))) {
    throw new InputError('Укажите публичный HTTPS URL');
  }
  return url;
}

function jsonDepth(value: unknown, depth = 0): void {
  if (depth > 12) throw new InputError('Вложенность JSON превышает лимит');
  if (value !== null && typeof value === 'object') {
    for (const child of Object.values(value)) jsonDepth(child, depth + 1);
  }
}

function parseWebhook(value: unknown): Webhook {
  const data = object(value);
  if (Object.keys(data).some(key => !['url', 'method', 'query', 'headers', 'json'].includes(key))) {
    throw new InputError('Неизвестное поле вебхука');
  }
  webhookUrl(data.url);
  const method = data.method ?? 'GET';
  if (method !== 'GET' && method !== 'POST') throw new InputError('Допустимые HTTP-методы — GET и POST');
  const result: Webhook = { url: data.url as string, method };
  if (data.headers !== undefined) {
    const entries = Object.entries(object(data.headers));
    if (entries.length > 20) throw new InputError('Слишком много HTTP-заголовков');
    const headers: Record<string, string> = Object.create(null);
    for (const [key, header] of entries) {
      const name = key.toLowerCase();
      if (deniedHeaders.has(name) || name.startsWith('x-forwarded-') || key.length > 80 ||
          typeof header !== 'string' || header.length > 2048 || Object.hasOwn(headers, name)) {
        throw new InputError('Недопустимый HTTP-заголовок');
      }
      try {
        validateHeaderName(name);
        validateHeaderValue(name, header);
      } catch {
        throw new InputError('Недопустимый HTTP-заголовок');
      }
      headers[name] = header;
    }
    result.headers = headers;
  }
  if (data.query !== undefined) {
    const entries = Object.entries(object(data.query));
    if (entries.length > 32) throw new InputError('Слишком много параметров URL');
    const query: NonNullable<Webhook['query']> = Object.create(null);
    for (const [key, parameter] of entries) {
      if (!key || key.length > 80 || !(
        (typeof parameter === 'string' && parameter.length <= 1024) ||
        typeof parameter === 'boolean' ||
        (typeof parameter === 'number' && Number.isFinite(parameter))
      )) throw new InputError('Недопустимый параметр URL');
      query[key] = parameter;
    }
    result.query = query;
  }
  if (Object.hasOwn(data, 'json')) {
    if (method !== 'POST') throw new InputError('JSON разрешён только для POST');
    jsonDepth(data.json);
    if (Buffer.byteLength(JSON.stringify(data.json)) > 12 * 1024) throw new InputError('JSON превышает лимит');
    result.json = data.json;
  }
  return result;
}

export function parseWebhooks(data: Record<string, unknown>): SwitchWebhooks | undefined {
  if (data.endpoint !== undefined) {
    if (data.on !== undefined || data.off !== undefined) throw new InputError('Укажите endpoint или пару on/off');
    const endpoint = parseWebhook(data.endpoint);
    if (endpoint.method === 'POST' && endpoint.json !== undefined) object(endpoint.json);
    return { endpoint };
  }
  if (data.on !== undefined || data.off !== undefined) return { on: parseWebhook(data.on), off: parseWebhook(data.off) };
  return undefined;
}

export function selectWebhook(webhooks: SwitchWebhooks, value: boolean): Webhook {
  if (!('endpoint' in webhooks)) return value ? webhooks.on : webhooks.off;
  const endpoint = webhooks.endpoint;
  return endpoint.method === 'GET'
    ? { ...endpoint, query: { ...endpoint.query, on: value } }
    : { ...endpoint, json: { ...(endpoint.json as object | undefined), on: value } };
}

const networkTimeout = 2300;
let resolutions = 0;

async function publicAddresses(hostname: string) {
  const family = isIP(hostname);
  if (family) return [{ address: hostname, family }];
  if (resolutions >= 24) throw new Error('DNS unavailable');
  resolutions += 1;
  try {
    const resolved = await lookup(hostname, { all: true, verbatim: true });
    if (!resolved.length || resolved.some(({ address }) => !isPublicAddress(address))) throw new Error('DNS rejected');
    return resolved;
  } finally {
    resolutions -= 1;
  }
}

export const sendWebhook: WebhookSender = async (webhook) => {
  const url = webhookUrl(webhook.url);
  for (const [name, value] of Object.entries(webhook.query ?? {})) url.searchParams.set(name, String(value));
  if (Buffer.byteLength(url.pathname + url.search) > 8192) throw new Error('URL too long');
  const hostname = url.hostname.replace(/^\[|\]$/g, '');
  const deadline = AbortSignal.timeout(networkTimeout);
  const addresses = await new Promise<Awaited<ReturnType<typeof publicAddresses>>>((resolve, reject) => {
    deadline.addEventListener('abort', () => reject(new Error('DNS timeout')), { once: true });
    publicAddresses(hostname).then(resolve, reject);
  });
  const selected = addresses[0];
  const agent = new Agent({ keepAlive: false });
  const body = webhook.json === undefined ? undefined : JSON.stringify(webhook.json);
  try {
    return await new Promise<number>((resolve, reject) => {
      const outgoing = request(url, {
        method: webhook.method,
        agent,
        signal: deadline,
        family: selected.family,
        maxHeaderSize: 8192,
        rejectUnauthorized: true,
        headers: {
          ...webhook.headers,
          ...(body === undefined ? {} : {
            'Content-Type': 'application/json',
            'Content-Length': Buffer.byteLength(body),
          }),
        },
        lookup: (_hostname, options, callback) => {
          // The authorized DNS answer is used for the socket. TLS still verifies the URL hostname.
          if (typeof options === 'object' && options.all) callback(null, [selected]);
          else callback(null, selected.address, selected.family);
        },
      }, response => {
        resolve(response.statusCode ?? 0);
        response.destroy();
      });
      outgoing.on('error', reject);
      outgoing.end(body);
    });
  } finally {
    agent.destroy();
  }
};

