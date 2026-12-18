'use strict';

const { Buffer } = require('node:buffer');

const DEFAULT_API_URL = 'https://human4ai.paulislava.space/api';
const DEFAULT_REQUEST_TIMEOUT_MS = 11 * 60 * 1000;
const ASK_STATUSES = new Set(['pending', 'answered', 'timeout', 'taken', 'skipped', 'failed']);

class Human4aiError extends Error {
  constructor(message, status, body = null) {
    super(message);
    this.name = 'Human4aiError';
    this.status = status;
    this.body = body;
  }
}

class Human4aiClient {
  #token;
  #baseUrl;
  #requestTimeoutMs;
  #fetch;

  constructor(options) {
    if (typeof options?.token !== 'string' || !options.token.trim()) {
      throw new TypeError('human4ai: нужен token');
    }

    this.#token = options.token;
    this.#baseUrl = normalizeBaseUrl(options.baseUrl ?? DEFAULT_API_URL);
    this.#requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    this.#fetch = options.fetch ?? globalThis.fetch;
    if (typeof this.#fetch !== 'function') {
      throw new TypeError('human4ai: нужен встроенный fetch или параметр fetch');
    }
  }

  async ask(input) {
    if (typeof input?.question !== 'string' || !input.question.trim()) {
      throw new TypeError('human4ai: нужен question');
    }

    const body = {
      question: input.question.trim(),
      kind: input.kind,
      channel: input.channel,
      thread_id: input.threadId,
      thread_title: input.threadTitle,
      context: input.context,
      link: input.link,
      options: input.options,
      station: input.station,
      timeout_ms: input.timeoutMs,
    };
    const timeoutMs = input.timeoutMs > 0 ? input.timeoutMs + 30_000 : this.#requestTimeoutMs;
    const { payload, status } = await this.#post('/ask/solve', body, timeoutMs);
    if (
      typeof payload?.id !== 'string' ||
      !ASK_STATUSES.has(payload.status) ||
      (payload.answer !== null && typeof payload.answer !== 'string')
    ) {
      throw new Human4aiError('human4ai: некорректный ответ /ask/solve', status);
    }
    return payload;
  }

  async ocr(input) {
    const image = encodeImage(input?.image);
    const { payload, status } = await this.#post('/ocr', { image }, this.#requestTimeoutMs);
    if (typeof payload?.text !== 'string') {
      throw new Human4aiError('human4ai: некорректный ответ /ocr', status);
    }
    return payload;
  }

  async #post(path, body, timeoutMs) {
    const signal = AbortSignal.timeout(timeoutMs);
    let response;
    try {
      response = await this.#fetch(this.#baseUrl + path, {
        method: 'POST',
        headers: { 'X-Token': this.#token, 'Content-Type': 'application/json' },
        redirect: 'error',
        cache: 'no-store',
        body: JSON.stringify(body),
        signal,
      });
    } catch {
      const reason = signal.aborted ? 'таймаут запроса' : 'сбой соединения';
      throw new Human4aiError('human4ai: ' + path + ' — ' + reason, 0);
    }

    let payload = null;
    try {
      payload = await response.json();
    } catch {
      if (signal.aborted) {
        throw new Human4aiError('human4ai: ' + path + ' — таймаут чтения ответа', 0);
      }
    }

    if (!response.ok) {
      throw new Human4aiError('human4ai: ' + path + ' — HTTP ' + response.status, response.status, payload);
    }
    return { payload, status: response.status };
  }
}

function normalizeBaseUrl(value) {
  const url = new URL(value);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new TypeError('human4ai: baseUrl должен быть адресом HTTP(S) API');
  }
  const path = url.pathname.replace(/\/+$/, '') || '/api';
  return url.origin + path;
}

function encodeImage(image) {
  if (typeof image === 'string' && image.trim()) return image.trim();
  if ((image instanceof Uint8Array || image instanceof ArrayBuffer) && image.byteLength > 0) {
    const bytes = image instanceof ArrayBuffer ? new Uint8Array(image) : image;
    return Buffer.from(bytes).toString('base64');
  }
  throw new TypeError('human4ai: нужно изображение (image)');
}

module.exports = Human4aiClient;
module.exports.default = Human4aiClient;
module.exports.Human4aiClient = Human4aiClient;
module.exports.Human4ai = Human4aiClient;
module.exports.Human4aiError = Human4aiError;
