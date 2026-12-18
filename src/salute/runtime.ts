import { createHash, randomUUID, X509Certificate } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { rootCertificates } from 'node:tls';
import WebSocket from 'ws';
import { Gateway, SaluteCloud, SaluteSpeaker, SaluteVoiceEvent, SaluteVoiceScenario } from './cloud';
import { subscribeToSaluteEvents } from './events';
import { checkCurrent, createSaluteHttp, object, SaluteHttp, SaluteHttpError, SaluteSendError, string } from './http';
import { SaluteLocalCommand, speakSaluteLocal } from './local';
import { SaluteAuth, SALUTE_USER_AGENT, saluteTokenOwner } from './oauth';

const GATEWAY = 'https://gateway.iot.sberdevices.ru/gateway/v1';
const CAST = 'https://staros-api-md.devices.sberbank.ru/device_list';
const WS = 'wss://ws.iot.sberdevices.ru/v1';

export interface SaluteRuntime {
  smartHome: SaluteSmartHome;
  listSpeakers(): Promise<SaluteSpeaker[]>;
  localCommand(speakerId: string): Promise<SaluteLocalCommand | undefined>;
  speakLocal(speakerId: string, text: string, isCurrent?: () => boolean): Promise<void>;
  speakCloud(speakerId: string, text: string, isCurrent?: () => boolean): Promise<void>;
  openQuestionSkill?(speakerId: string, beforeSend: (skillDeviceId: string) => void): Promise<void>;
  listVoiceEvents(homeId: string): Promise<SaluteVoiceEvent[]>;
  provisionVoiceScenario(homeId: string, name: string, phrase: string, aliases?: readonly string[], deviceId?: string): Promise<SaluteVoiceScenario>;
  subscribeVoiceEvents(homeId: string, callback: (event: SaluteVoiceEvent) => void | Promise<void>): () => void;
}

export type SaluteSmartHome = Pick<SaluteCloud,
  'listSmartHomeDevices' | 'getSmartHomeDevice' | 'setSmartHomeDevicePower' | 'listSmartHomeScenarios' | 'runSmartHomeScenario'>;

function cloudId(speakerId: string): string {
  return speakerId.startsWith('salute:') ? speakerId.slice('salute:'.length) : speakerId;
}

function credential(value: unknown, sourceId: string): SaluteLocalCommand | undefined {
  const row = object(value);
  const product = string(row.product);
  const deviceId = string(row.deviceId);
  const certificate = string(row.certificate);
  const token = string(object(row.sberCastInfo).token);
  if (!product || !deviceId || !certificate || !token || token.length > 16_384 || certificate.length > 16_384) return;
  const serial = deviceId.startsWith(`${product}_`) ? deviceId.slice(product.length + 1) : deviceId;
  if (!/^[\w-]+$/.test(product) || !/^[\w-]+$/.test(serial) || product.length + serial.length + 1 > 63) return;
  try {
    const parts = token.split('.');
    if (parts.length !== 3 || !parts.every(part => /^[A-Za-z0-9_-]+$/.test(part))) return;
    const exp = object(JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'))).exp;
    if (typeof exp !== 'number' || !Number.isFinite(exp) || exp * 1000 <= Date.now()) return;
    const cert = new X509Certificate(certificate);
    const expiresAt = Math.min(exp * 1000, Date.parse(cert.validTo));
    if (!Number.isFinite(expiresAt) || expiresAt <= Date.now() || Date.parse(cert.validFrom) > Date.now()) return;
    return { serial, product, certificate, token, sourceId, expiresAt };
  } catch {
    return;
  }
}

export function createSaluteRuntime(env: NodeJS.ProcessEnv = process.env, injectedHttp?: SaluteHttp): SaluteRuntime | undefined {
  const file = env.SALUTE_TOKEN_FILE?.trim();
  if (!file) return;
  const caFile = env.SALUTE_CA_FILE?.trim();
  const http = injectedHttp ?? createSaluteHttp(caFile);
  const auth = new SaluteAuth(file, http, Date.now, saluteTokenOwner(env));
  const instanceId = env.SALUTE_INSTANCE_ID?.trim() || file;
  const namespace = createHash('sha256').update(instanceId).digest('hex');
  const sourceId = `sberhome-audio_${namespace.slice(0, 24)}`;

  const gateway: Gateway = async (path, options) => {
    const request = (token: string) => http(`${GATEWAY}${path}`, {
      ...options,
      headers: { ...options?.headers, 'X-AUTH-jwt': token, 'User-Agent': SALUTE_USER_AGENT, 'x-trace-id': randomUUID() },
    });
    let token: string;
    try {
      token = await auth.gateway();
    } catch (error) {
      if (options?.beforeSend) throw new SaluteSendError('not_sent', 'Не удалось подготовить авторизацию Салюта');
      throw error;
    }
    try {
      return await request(token);
    } catch (error) {
      // Never repeat the non-idempotent run or a create after an uncertain response.
      if (!(error instanceof SaluteHttpError) || error.status !== 401 ||
          (options?.method === 'POST' || options?.method === 'DELETE')) throw error;
      return request(await auth.gateway(token));
    }
  };
  const cloud = new SaluteCloud(gateway, namespace);

  let castPending: { access: string; promise: Promise<SaluteLocalCommand[]> } | undefined;
  let castCache: { access: string; devices: SaluteLocalCommand[] } | undefined;
  let castExpiry = 0;
  const loadCast = async (sberId: string) => {
    const url = `${CAST}?${new URLSearchParams({ device_id: sourceId })}`;
    const request = (token: string) => http(url, {
      headers: { Authorization: `Bearer ${token}`, 'User-Agent': SALUTE_USER_AGENT, 'x-trace-id': randomUUID() },
    });
    let response: unknown;
    try {
      response = await request(sberId);
    } catch (error) {
      if (!(error instanceof SaluteHttpError) || error.status !== 401) throw error;
      sberId = await auth.access(sberId);
      response = await request(sberId);
    }
    const { deviceList } = object(response);
    if (!Array.isArray(deviceList)) throw new Error('Салют вернул некорректный список локальных колонок');
    const devices = deviceList.map(device => credential(device, sourceId))
      .filter((device): device is SaluteLocalCommand => device !== undefined);
    if (deviceList.length && !devices.length) throw new Error('Салют не выдал допуск для локальных колонок');
    if (sberId !== await auth.access()) throw new Error('Учётная запись Сбер ID изменилась во время подключения');
    castCache = { access: sberId, devices };
    castExpiry = Math.min(Date.now() + 60_000, ...devices.map(device => device.expiresAt - 15_000));
    return devices;
  };

  const localCommand = async (speakerId: string) => {
    const receiver = await cloud.speakerIdentity(cloudId(speakerId));
    if (!receiver?.serial) return;
    const access = await auth.access();
    if (castPending?.access !== access && (castCache?.access !== access || castExpiry <= Date.now())) {
      const pending = { access, promise: loadCast(access) };
      castPending = pending;
      pending.promise.finally(() => {
        if (castPending === pending) castPending = undefined;
      }).catch(() => undefined);
    }
    const devices = castPending?.access === access ? await castPending.promise : castCache?.devices ?? [];
    const matches = devices.filter(device => receiver.serial === device.serial ||
      receiver.serial === `${device.product}_${device.serial}`);
    if (matches.length === 1) return { ...matches[0] };
  };

  const autoOpenScenarioId = env.SALUTE_AUTO_OPEN_SCENARIO_ID?.trim();
  return {
    smartHome: cloud,
    listSpeakers: () => cloud.speakers(),
    ...(autoOpenScenarioId && {
      openQuestionSkill: (speakerId: string, beforeSend: (skillDeviceId: string) => void) =>
        cloud.openQuestionSkill(autoOpenScenarioId, cloudId(speakerId),
          () => beforeSend(env.SALUTE_AUTO_OPEN_SKILL_DEVICE_ID?.trim() || cloudId(speakerId))),
    }),
    localCommand,
    speakLocal: async (speakerId, text, isCurrent) => {
      checkCurrent(isCurrent);
      let command: SaluteLocalCommand | undefined;
      try {
        command = await localCommand(speakerId);
      } catch {
        throw new SaluteSendError('not_sent', 'Не удалось получить локальный допуск Салюта');
      }
      if (!command) throw new SaluteSendError('not_sent', 'Для колонки нет локального допуска Салюта');
      return speakSaluteLocal(command, text, isCurrent);
    },
    speakCloud: (speakerId, text, isCurrent) => cloud.speak(cloudId(speakerId), text, isCurrent),
    listVoiceEvents: homeId => cloud.listVoiceEvents(homeId),
    provisionVoiceScenario: (homeId, name, phrase, aliases, deviceId) => cloud.provisionVoiceScenario(homeId, name, phrase, aliases, deviceId),
    subscribeVoiceEvents: (homeId, onEvent) => {
      let rejectedToken: string | undefined;
      return subscribeToSaluteEvents({
        read: () => cloud.listVoiceEvents(homeId),
        onEvent,
        connect: async () => {
          const ca = caFile ? [...rootCertificates, await readFile(caFile, 'utf8')] : undefined;
          const token = await auth.gateway(rejectedToken);
          const url = `${WS}?${new URLSearchParams({ topic: 'SCENARIO_WIDGETS', device_type: 'UNKNOWN', desired_home_id: homeId })}`;
          const socket = new WebSocket(url, {
            ca, headers: { Authorization: `Bearer ${token}` }, handshakeTimeout: 5_000,
            followRedirects: false, perMessageDeflate: false, maxPayload: 65_536,
          });
          socket.on('unexpected-response', (_request, response) => {
            if (response.statusCode === 401) rejectedToken = token;
            response.resume();
            socket.terminate();
          });
          socket.once('open', () => { rejectedToken = undefined; });
          return socket;
        },
      });
    },
  };
}
