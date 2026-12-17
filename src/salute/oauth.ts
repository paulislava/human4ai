import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, rename, rm } from 'node:fs/promises';
import { dirname } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import Database from 'better-sqlite3';
import { object, SaluteHttp, SaluteHttpError, string } from './http';

const AUTHORIZE = 'https://online.sberbank.ru/CSAFront/oidc/authorize.do';
const TOKEN = 'https://online.sberbank.ru:4431/CSAFront/api/service/oidc/v3/token';
const COMPANION = 'https://companion.devices.sberbank.ru/v13/smarthome/token';
const CLIENT_ID = 'b1f0f0c6-fcb0-4ece-8374-6b614ebe3d42';
const REDIRECT = 'companionapp://host';
const EXPIRY_MARGIN = 60_000;
export const SALUTE_USER_AGENT = 'Salute+prod%2F24.08.1.15602+%28Android+34%3B+Google+sdk_gphone64_arm64%29';

export interface SaluteTokens {
  accessToken: string;
  refreshToken: string;
  expiresAt: number;
}

interface AuthorizationSession {
  state: string;
  verifier: string;
  expiresAt: number;
}

export function createAuthorization(now = Date.now()): { url: string; session: AuthorizationSession } {
  const state = randomBytes(24).toString('base64url');
  const verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  const url = new URL(AUTHORIZE);
  url.search = new URLSearchParams({
    response_type: 'code',
    client_id: CLIENT_ID,
    redirect_uri: REDIRECT,
    scope: 'openid',
    state,
    nonce: randomBytes(24).toString('base64url'),
    code_challenge: challenge,
    code_challenge_method: 'S256',
    partner_name: 'Салют! Умный дом',
  }).toString();
  return { url: url.href, session: { state, verifier, expiresAt: now + 10 * 60_000 } };
}

function sameText(left: string, right: string): boolean {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
}

export async function finishAuthorization(http: SaluteHttp, sessionValue: unknown, redirect: string): Promise<SaluteTokens> {
  const { state, verifier, expiresAt } = object(sessionValue);
  const invalidRedirect = () => new Error('Некорректный ответ авторизации Сбер ID');
  if (typeof state !== 'string' || !/^[\w-]{32}$/.test(state) ||
      typeof verifier !== 'string' || !/^[\w-]{43}$/.test(verifier) ||
      typeof expiresAt !== 'number' || !Number.isFinite(expiresAt) || Date.now() >= expiresAt) {
    throw new Error('Сессия авторизации Сбер ID истекла или повреждена');
  }
  let url: URL;
  try {
    url = new URL(redirect);
  } catch {
    throw invalidRedirect();
  }
  if (`${url.protocol}//${url.host}` !== REDIRECT || url.username || url.password ||
      (url.pathname !== '' && url.pathname !== '/') || (url.search && url.hash)) {
    throw invalidRedirect();
  }
  const params = url.search ? url.searchParams : new URLSearchParams(url.hash.slice(1));
  const codes = params.getAll('code');
  const states = params.getAll('state');
  const [code] = codes;
  if (!code || code.length > 8192 || codes.length !== 1 || states.length !== 1 || !sameText(states[0], state)) {
    throw invalidRedirect();
  }
  return requestTokens(http, {
    grant_type: 'authorization_code', code, redirect_uri: REDIRECT, code_verifier: verifier,
  }, Date.now);
}

export class SalutePrivateFilesUnsupportedError extends Error {
  constructor() {
    super('Хранилище токенов Сбер ID требует macOS или Linux. В Windows используйте WSL с файлами в файловой системе Linux.');
  }
}

function requirePrivateFiles(): void {
  if (process.platform === 'win32') throw new SalutePrivateFilesUnsupportedError();
}

export async function readPrivateJson(file: string, uid = process.getuid?.()): Promise<unknown> {
  requirePrivateFiles();
  try {
    const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const info = await handle.stat();
      if (!info.isFile() || (info.mode & 0o777) !== 0o600 || info.uid !== uid || info.size > 65536) {
        throw new Error();
      }
      return JSON.parse(await handle.readFile('utf8'));
    } finally {
      await handle.close();
    }
  } catch {
    throw new Error('Не удалось прочитать закрытый файл Сбер ID с правами 0600');
  }
}

export async function writePrivateJson(file: string, value: unknown, uid = process.getuid?.()): Promise<void> {
  requirePrivateFiles();
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    const handle = await open(temporary, 'wx', 0o600);
    try {
      await handle.writeFile(JSON.stringify(value), 'utf8');
      if (uid !== undefined && uid !== process.getuid?.()) await handle.chown(uid, -1);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(temporary, file);
    const directory = await open(dirname(file), 'r');
    try {
      await directory.sync();
    } finally {
      await directory.close();
    }
  } catch {
    throw new Error('Не удалось сохранить закрытый файл Сбер ID');
  } finally {
    await rm(temporary, { force: true }).catch(() => undefined);
  }
}

export async function withSaluteTokenLock<T>(file: string, operation: () => Promise<T>, uid = process.getuid?.()): Promise<T> {
  requirePrivateFiles();
  const lock = `${file}.lock.sqlite`;
  const deadline = Date.now() + 12_000;
  try {
    const handle = await open(lock, 'wx', 0o600);
    try {
      if (uid !== undefined && uid !== process.getuid?.()) await handle.chown(uid, -1);
    } finally {
      await handle.close();
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
  // Do not independently open/close the SQLite inode while its connection holds a POSIX lock.
  const readinessDeadline = Date.now() + 500;
  while (true) {
    const info = await lstat(lock);
    if (info.isFile() && (info.mode & 0o777) === 0o600 && info.uid === uid) break;
    if (!info.isFile() || info.uid !== 0 || Date.now() >= readinessDeadline) {
      throw new Error('Некорректный владелец или права файла блокировки Сбер ID');
    }
    await setTimeout(25);
  }
  const db = new Database(lock, { timeout: 0, fileMustExist: true });
  try {
    while (true) {
      try {
        // SQLite releases this filesystem lock even if the refresh owner crashes.
        db.exec('BEGIN IMMEDIATE');
        break;
      } catch (error) {
        if ((error as { code?: string }).code !== 'SQLITE_BUSY' || Date.now() >= deadline) {
          throw new Error('Файл токенов Сбер ID занят или недоступен для записи');
        }
        await setTimeout(100);
      }
    }
    return await operation();
  } finally {
    db.close();
  }
}

export function saluteTokenOwner(env: NodeJS.ProcessEnv): number | undefined {
  requirePrivateFiles();
  const input = env.SALUTE_TOKEN_UID;
  const current = process.getuid?.();
  if (input === undefined || input === '') return current;
  const uid = Number(input);
  if (!/^\d+$/.test(input) || !Number.isInteger(uid) || uid < 0 || uid > 4_294_967_294 ||
      (current !== 0 && uid !== current)) {
    throw new Error('Некорректный владелец файла токенов Сбер ID');
  }
  return uid;
}

function validateTokens(value: unknown): SaluteTokens {
  const { accessToken, refreshToken, expiresAt } = object(value);
  if (!string(accessToken) || !string(refreshToken) || typeof expiresAt !== 'number' || !Number.isFinite(expiresAt)) {
    throw new Error('Файл токенов Сбер ID повреждён');
  }
  return { accessToken: accessToken as string, refreshToken: refreshToken as string, expiresAt };
}

function expiredAt(value: unknown, now: number, defaultSeconds: number): number {
  const seconds = value === undefined ? defaultSeconds : Number(value);
  if (!(seconds > 0) || !Number.isFinite(seconds) || !Number.isFinite(now + seconds * 1000)) {
    throw new Error('Сбер ID вернул некорректный срок токена');
  }
  return now + seconds * 1000;
}

async function requestTokens(http: SaluteHttp, params: Record<string, string>, now: () => number): Promise<SaluteTokens> {
  let response: unknown;
  try {
    response = await http(TOKEN, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', RqUID: randomUUID() },
      body: new URLSearchParams({ client_id: CLIENT_ID, ...params }).toString(),
    });
  } catch (error) {
    if (error instanceof SaluteHttpError && error.invalidGrant) throw new Error('Требуется повторный вход через Сбер ID');
    throw error;
  }
  const { access_token, refresh_token, expires_in } = object(response);
  return validateTokens({
    accessToken: access_token, refreshToken: refresh_token ?? params.refresh_token,
    expiresAt: expiredAt(expires_in, now(), 3600),
  });
}

interface CompanionSession {
  access: string;
  token: string;
  expiresAt: number;
}

export class SaluteAuth {
  private accessPending?: { stale?: string; promise: Promise<string> };
  private gatewayPending?: { access: string; promise: Promise<CompanionSession> };
  private companion?: CompanionSession;
  private unpersistedTokens?: SaluteTokens;

  constructor(
    private readonly file: string, private readonly http: SaluteHttp, private readonly now = Date.now,
    private readonly uid = process.getuid?.(),
  ) {}

  async access(stale?: string): Promise<string> {
    if (!this.accessPending) {
      const promise = this.readOrRefresh(stale).finally(() => { this.accessPending = undefined; });
      this.accessPending = { stale, promise };
    }
    const pending = this.accessPending;
    const token = await pending.promise;
    // A stale-token caller may have joined a normal read that completed before a 401.
    return stale && token === stale && pending.stale !== stale ? this.access(stale) : token;
  }

  private async readOrRefresh(stale?: string): Promise<string> {
    const current = validateTokens(await readPrivateJson(this.file, this.uid));
    if (!this.unpersistedTokens && current.expiresAt > this.now() + EXPIRY_MARGIN && current.accessToken !== stale) {
      return current.accessToken;
    }
    return withSaluteTokenLock(this.file, async () => {
      const latest = validateTokens(await readPrivateJson(this.file, this.uid));
      if (latest.refreshToken !== current.refreshToken) this.unpersistedTokens = undefined;
      if (this.unpersistedTokens) {
        await writePrivateJson(this.file, this.unpersistedTokens, this.uid);
        this.unpersistedTokens = undefined;
        return validateTokens(await readPrivateJson(this.file, this.uid)).accessToken;
      }
      if (latest.expiresAt > this.now() + EXPIRY_MARGIN && latest.accessToken !== stale) return latest.accessToken;
      const rotated = await requestTokens(this.http, { grant_type: 'refresh_token', refresh_token: latest.refreshToken }, this.now);
      this.unpersistedTokens = rotated;
      await writePrivateJson(this.file, rotated, this.uid);
      this.unpersistedTokens = undefined;
      return rotated.accessToken;
    }, this.uid);
  }

  async gateway(stale?: string): Promise<string> {
    for (let attempt = 0; attempt < 2; attempt++) {
      const access = await this.access();
      if (this.companion && this.companion.access === access &&
          this.companion.token !== stale && this.companion.expiresAt > this.now() + EXPIRY_MARGIN) {
        return this.companion.token;
      }
      if (this.gatewayPending?.access !== access) {
        const pending = { access, promise: this.refreshGateway(access) };
        this.gatewayPending = pending;
        pending.promise.finally(() => {
          if (this.gatewayPending === pending) this.gatewayPending = undefined;
        }).catch(() => undefined);
      }
      const session = await this.gatewayPending.promise;
      if (session.access === await this.access()) {
        this.companion = session;
        return session.token;
      }
    }
    throw new Error('Учётная запись Сбер ID изменилась во время подключения');
  }

  private async refreshGateway(access: string): Promise<CompanionSession> {
    const exchange = (token: string) => this.http(COMPANION, {
      headers: { Authorization: `Bearer ${token}`, 'User-Agent': SALUTE_USER_AGENT },
    });
    let reply: unknown;
    try {
      reply = await exchange(access);
    } catch (error) {
      if (!(error instanceof SaluteHttpError) || ![401, 403].includes(error.status)) throw error;
      access = await this.access(access);
      reply = await exchange(access);
    }
    const { access_token, token: legacyToken, expires_in } = object(reply);
    const token = string(access_token) ?? string(legacyToken);
    if (!token) throw new Error('Салют вернул некорректный токен умного дома');
    return { access, token, expiresAt: expiredAt(expires_in, this.now(), 86400) };
  }
}
