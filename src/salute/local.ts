import { createHash, randomUUID, timingSafeEqual, X509Certificate } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { Agent } from 'node:https';
import WebSocket, { RawData } from 'ws';
import { validateSpeech } from './cloud';
import { isLocalAddress, resolveSaluteDevice } from './discovery';
import { checkCurrent, SaluteSendError } from './http';

export interface SaluteLocalCommand {
  serial: string;
  product: string;
  token: string;
  certificate: string;
  sourceId: string;
  expiresAt: number;
}

export interface LocalSocket extends EventEmitter {
  readonly readyState?: number;
  ping?(data: Buffer): void;
  send(data: Buffer, callback: (error?: Error) => void): void;
  terminate(): void;
}

const ADDRESS_TTL_MS = 60_000;
const SOCKET_IDLE_MS = 15_000;
const CACHED_HANDSHAKE_MS = 1_500;
const MAX_CACHED_ADDRESSES = 128;
const verifiedAddresses = new Map<string, { address: string; expiresAt: number }>();
const idleConnections = new Map<string, { socket: LocalSocket; certificate: string; timer: NodeJS.Timeout }>();

function takeIdleConnection(key: string) {
  const idle = idleConnections.get(key);
  if (idle) {
    clearTimeout(idle.timer);
    idleConnections.delete(key);
  }
  return idle;
}

function keepIdleConnection(key: string, socket: LocalSocket, certificate: string): void {
  takeIdleConnection(key)?.socket.terminate();
  const timer = setTimeout(() => {
    idleConnections.delete(key);
    socket.terminate();
  }, SOCKET_IDLE_MS).unref();
  idleConnections.set(key, { socket, certificate, timer });
}

function checkIdleConnection(socket: LocalSocket): Promise<boolean> {
  return new Promise(resolve => {
    const nonce = Buffer.from(randomUUID());
    const finish = (alive: boolean) => {
      clearTimeout(timer);
      socket.off('pong', onPong);
      socket.off('close', onClose);
      socket.off('error', onClose);
      resolve(alive);
    };
    const onPong = (value: Buffer) => { if (nonce.equals(value)) finish(true); };
    const onClose = () => finish(false);
    const timer = setTimeout(onClose, 400);
    socket.on('pong', onPong);
    socket.once('close', onClose);
    socket.once('error', onClose);
    try {
      socket.ping?.(nonce);
    } catch {
      onClose();
    }
  });
}

function varint(value: number): Buffer {
  const bytes: number[] = [];
  while (value >= 128) {
    bytes.push((value % 128) | 128);
    value = Math.floor(value / 128);
  }
  return Buffer.from([...bytes, value]);
}

function field(id: number, value: number | Buffer | string): Buffer {
  if (typeof value === 'number') return Buffer.concat([varint(id * 8), varint(value)]);
  const payload = Buffer.isBuffer(value) ? value : Buffer.from(value);
  return Buffer.concat([varint(id * 8 + 2), varint(payload.length), payload]);
}

function speechFrame(command: SaluteLocalCommand, messageId: string, text: string): Buffer {
  // StarCommand / AssistantTextToSpeech158, as documented by ha-sberhome v6.8.1.
  const speech = Buffer.concat([field(1, ''), field(2, text)]);
  return Buffer.concat([
    field(1, 3), field(2, messageId), field(3, command.token),
    field(6, 0), field(7, 'Human4AI'),
    field(8, field(1, field(158, speech))), field(10, 1), field(11, command.sourceId),
  ]);
}

function fields(raw: Buffer): Map<number, number | Buffer> {
  const result = new Map<number, number | Buffer>();
  let offset = 0;
  const read = () => {
    let value = 0;
    for (let shift = 0; shift <= 49 && offset < raw.length; shift += 7) {
      const byte = raw[offset++];
      value += (byte & 127) * 2 ** shift;
      if (byte < 128 && Number.isSafeInteger(value)) return value;
    }
    throw new Error('Некорректный ответ колонки Салюта');
  };
  while (offset < raw.length) {
    const tag = read();
    const id = Math.floor(tag / 8);
    const kind = tag % 8;
    if (!id || id >= 2 ** 29 || result.has(id)) throw new Error('Некорректный ответ колонки Салюта');
    if (kind === 0) {
      result.set(id, read());
    } else if (kind === 2) {
      const length = read();
      if (length > raw.length - offset) throw new Error('Некорректный ответ колонки Салюта');
      result.set(id, raw.subarray(offset, offset + length));
      offset += length;
    } else {
      throw new Error('Некорректный ответ колонки Салюта');
    }
  }
  return result;
}

function checkAck(raw: Buffer, messageId: string): number | undefined {
  try {
    const envelope = fields(raw);
    const id = envelope.get(2);
    if (envelope.get(1) !== 3 || (envelope.get(10) ?? 0) !== 0 ||
        !Buffer.isBuffer(id) || !id.equals(Buffer.from(messageId))) return undefined;
    const code = envelope.get(3) ?? 0;
    if (typeof code !== 'number') return undefined;
    if (code !== 0) return code;
    const body = envelope.get(6);
    if (!Buffer.isBuffer(body)) return undefined;
    const description = fields(body).get(1);
    if (description !== undefined) {
      if (!Buffer.isBuffer(description)) return undefined;
      new TextDecoder('utf-8', { fatal: true }).decode(description);
    }
    return 0;
  } catch {
    return undefined;
  }
}

function connectPinned(host: string, certificate: string, handshakeTimeout = 4_000): Promise<LocalSocket> {
  if (!isLocalAddress(host)) throw new Error('Некорректный локальный адрес колонки Салюта');
  const digest = (raw: Buffer) => createHash('sha256').update(raw).digest();
  const expected = digest(new X509Certificate(certificate).raw);
  return new Promise((resolve, reject) => {
    const agent = new Agent({
      maxCachedSessions: 0,
      ca: certificate,
      allowPartialTrustChain: true,
      rejectUnauthorized: true,
      checkServerIdentity: (_name, peer) => {
        if (!peer.raw || !timingSafeEqual(expected, digest(peer.raw))) {
          return new Error('Сертификат колонки не совпадает с сертификатом Салюта');
        }
      },
    });
    const socket = new WebSocket(`wss://${host}:20000`, {
      agent,
      followRedirects: false,
      handshakeTimeout,
      perMessageDeflate: false,
      maxPayload: 65_536,
    });
    socket.once('close', () => agent.destroy());
    socket.once('open', () => resolve(socket));
    socket.on('error', () => reject(new Error('Не удалось подключиться к проверенной колонке Салюта')));
  });
}

function exchange(socket: LocalSocket, command: SaluteLocalCommand, text: string): Promise<void> {
  const messageId = randomUUID();
  const frame = speechFrame(command, messageId, text);
  return new Promise((resolve, reject) => {
    const finish = (error?: Error) => {
      clearTimeout(timeout);
      socket.off('message', handleMessage);
      socket.off('close', handleClose);
      socket.off('error', handleClose);
      if (error) reject(error);
      else resolve();
    };
    const handleClose = () => finish(new Error('Колонка Салюта закрыла соединение'));
    const handleMessage = (data: RawData, isBinary: boolean) => {
      if (!isBinary || !Buffer.isBuffer(data)) return;
      const code = checkAck(data, messageId);
      if (code === undefined) return;
      finish(code ? new Error('Колонка Салюта отклонила запрос') : undefined);
    };
    const timeout = setTimeout(() => finish(new Error('Колонка Салюта не подтвердила озвучивание')), 4_000);
    socket.on('message', handleMessage);
    socket.once('close', handleClose);
    socket.once('error', handleClose);
    try {
      socket.send(frame, error => { if (error) finish(error); });
    } catch (error) {
      finish(error as Error);
    }
  });
}

export async function speakSaluteLocal(
  command: SaluteLocalCommand,
  text: string,
  isCurrent?: () => boolean,
  deps = { resolve: resolveSaluteDevice, connect: connectPinned },
): Promise<void> {
  let socket: LocalSocket | undefined;
  let attempted = false;
  try {
    validateSpeech(text);
    checkCurrent(isCurrent);
    if (!Number.isFinite(command.expiresAt) || command.expiresAt <= Date.now() ||
        !command.sourceId.startsWith('sberhome-audio_') || !command.token || !command.certificate) {
      throw new Error('Срок локального допуска Салюта истёк');
    }
    const key = JSON.stringify([command.product, command.serial]);
    const cached = verifiedAddresses.get(key);
    const idle = takeIdleConnection(key);
    if (idle) {
      if (cached && cached.expiresAt > Date.now() && idle.certificate === command.certificate &&
          idle.socket.readyState === WebSocket.OPEN && await checkIdleConnection(idle.socket) &&
          idle.socket.readyState === WebSocket.OPEN && cached.expiresAt > Date.now()) {
        socket = idle.socket;
      } else {
        idle.socket.terminate();
      }
    }
    const reusedConnection = socket !== undefined;
    let address: string;
    if (!socket && cached && cached.expiresAt > Date.now()) {
      checkCurrent(isCurrent);
      if (command.expiresAt <= Date.now()) throw new Error('Срок локального допуска Салюта истёк');
      try {
        socket = await deps.connect(cached.address, command.certificate, CACHED_HANDSHAKE_MS);
      } catch {
        // No speech frame has been written. Discovery may find a new address.
        if (verifiedAddresses.get(key) === cached) verifiedAddresses.delete(key);
      }
    }
    if (socket && cached) {
      address = cached.address;
    } else {
      checkCurrent(isCurrent);
      address = await deps.resolve(command);
      checkCurrent(isCurrent);
      if (command.expiresAt <= Date.now()) throw new Error('Срок локального допуска Салюта истёк');
      socket = await deps.connect(address, command.certificate);
    }
    checkCurrent(isCurrent);
    if (command.expiresAt <= Date.now()) throw new Error('Срок локального допуска Салюта истёк');
    if (!reusedConnection) {
      verifiedAddresses.delete(key);
      verifiedAddresses.set(key, { address, expiresAt: Date.now() + ADDRESS_TTL_MS });
      if (verifiedAddresses.size > MAX_CACHED_ADDRESSES) {
        const oldest = verifiedAddresses.keys().next();
        if (!oldest.done) {
          verifiedAddresses.delete(oldest.value);
          takeIdleConnection(oldest.value)?.socket.terminate();
        }
      }
    }
    attempted = true;
    await exchange(socket, command, text);
    if (socket.readyState === WebSocket.OPEN && verifiedAddresses.has(key)) {
      keepIdleConnection(key, socket, command.certificate);
      socket = undefined;
    }
  } catch (error) {
    if (error instanceof SaluteSendError) throw error;
    throw new SaluteSendError(attempted ? 'unknown' : 'not_sent',
      attempted ? 'Колонка Салюта не подтвердила озвучивание' : 'Не удалось установить проверенное соединение с колонкой Салюта');
  } finally {
    socket?.terminate();
  }
}
