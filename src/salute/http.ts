import { readFile } from 'node:fs/promises';
import { request as httpsRequest } from 'node:https';
import { rootCertificates } from 'node:tls';

export interface HttpRequest {
  method?: 'GET' | 'POST' | 'PUT' | 'DELETE';
  headers?: Record<string, string>;
  body?: string;
  beforeSend?: () => void;
}

export type SaluteHttp = (url: string, request?: HttpRequest) => Promise<unknown>;
export type SaluteJson = Record<string, unknown>;

export function object(value: unknown): SaluteJson {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as SaluteJson : {};
}

export function string(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value : undefined;
}

export class SaluteHttpError extends Error {
  constructor(readonly status: number, readonly invalidGrant = false) {
    super(`Салют вернул HTTP ${status}`);
  }
}

export class SaluteSendError extends Error {
  constructor(readonly delivery: 'not_sent' | 'unknown', message: string) {
    super(message);
  }
}

export function checkCurrent(isCurrent?: () => boolean): void {
  if (isCurrent && !isCurrent()) {
    throw new SaluteSendError('not_sent', 'Запрос на озвучивание Салютом уже завершён');
  }
}

export function createSaluteHttp(caFile?: string): SaluteHttp {
  return async (url, options = {}) => {
    let ca: string[] | undefined;
    if (caFile) {
      try {
        ca = [...rootCertificates, await readFile(caFile, 'utf8')];
      } catch {
        throw new Error('Не удалось загрузить сертификаты для API Салюта');
      }
    }

    options.beforeSend?.();
    return new Promise((resolve, reject) => {
      const transportError = () => new Error('Не удалось получить ответ API Салюта');
      const headers: Record<string, string> = { Accept: 'application/json', ...options.headers };
      if (options.body !== undefined) headers['Content-Length'] = String(Buffer.byteLength(options.body));
      const request = httpsRequest(url, { method: options.method, ca, headers }, response => {
        const chunks: Buffer[] = [];
        let bytes = 0;
        response.on('data', (chunk: Buffer) => {
          bytes += chunk.length;
          if (bytes > 8 * 1024 * 1024) request.destroy(transportError());
          else chunks.push(chunk);
        });
        response.on('error', () => reject(transportError()));
        response.on('aborted', () => reject(transportError()));
        response.on('end', () => {
          const status = response.statusCode ?? 0;
          let value: unknown;
          let invalidJson = false;
          const payload = Buffer.concat(chunks).toString('utf8');
          if (payload) {
            try {
              value = JSON.parse(payload);
            } catch {
              invalidJson = true;
            }
          }
          if (status < 200 || status >= 300) {
            reject(new SaluteHttpError(status, (status === 400 || status === 401) && object(value).error === 'invalid_grant'));
          } else if (invalidJson) {
            reject(new Error('Некорректный ответ API Салюта'));
          } else {
            resolve(value);
          }
        });
      });
      const timeout = setTimeout(() => request.destroy(transportError()), 10_000);
      request.on('close', () => clearTimeout(timeout));
      request.on('error', () => reject(transportError()));
      request.end(options.body);
    });
  };
}
