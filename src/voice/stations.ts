import axios from 'axios';
import https from 'node:https';
import { config } from '../config';

/**
 * Колонки в домашней локальной сети.
 *
 * Служба живёт на сервере, а Яндекс-Станции доступны только по LAN: облачный
 * `iot.quasar.yandex.ru` на нашем токене отвечает 401, а официальный
 * `api.iot.yandex.net` колонки видит, но произносить текст не умеет. Поэтому
 * список станций отдаёт `lan-proxy` на домашнем ПК (он сканирует mDNS сам —
 * multicast через прокси не проходит), а на крайний случай есть статический
 * список в конфиге.
 */
export interface Station {
  deviceId: string;
  host: string;
  port: number;
  platform: string;
  /** Человеческое имя: из VOICE_STATION_NAMES, иначе платформа. */
  label: string;
  room?: string;
  provider?: VoiceProvider;
  transports?: ('bridge' | 'local' | 'cloud')[];
}

export type VoiceProvider = 'alice' | 'salute';

export function stationProvider(station: Station): VoiceProvider {
  return station.provider ?? 'alice';
}

export function voiceProvider(value: unknown): VoiceProvider | undefined {
  if (value === 'alice' || value === 'salute') return value;
}

export function providerEnabled(provider: VoiceProvider): boolean {
  const configured = process.env.VOICE_PROVIDERS;
  return configured === undefined || configured.split(',').map((value) => value.trim()).includes(provider);
}

export function resolveVoiceTarget<T extends Station>(
  list: T[], target?: string | null, main?: string | null, provider?: VoiceProvider,
): T | undefined {
  const candidates = provider ? list.filter((station) => stationProvider(station) === provider) : list;
  const wanted = target?.trim().toLowerCase();
  if (!wanted) {
    const defaultId = main?.trim().toLowerCase();
    const preferred = defaultId && (
      candidates.find((station) => station.deviceId.toLowerCase() === defaultId)
      || candidates.find((station) => station.label.toLowerCase() === defaultId)
      || (/^\d+$/.test(defaultId) && candidates.find((station) => station === list[Number(defaultId) - 1]))
    );
    if (preferred) return preferred;
    if (!provider && defaultId) return;
    if (candidates.length <= 1) return candidates[0];
    throw new Error('Укажите колонку явно. Доступно несколько колонок.');
  }
  const id = candidates.find((station) => station.deviceId.toLowerCase() === wanted);
  if (id) return id;
  if (/^\d+$/.test(wanted)) return candidates[Number(wanted) - 1];
  const assistant = wanted === 'алиса' ? 'alice' : wanted === 'салют' ? 'salute' : undefined;
  const names = candidates.filter((station) => station.label.toLowerCase() === wanted);
  const rooms = candidates.filter((station) => station.room?.toLowerCase() === wanted);
  const matches = assistant
    ? candidates.filter((station) => stationProvider(station) === assistant)
    : rooms.length > 1 ? rooms : names.length ? names : rooms;
  if (matches.length > 1) {
    throw new Error(`Название «${target}» неоднозначно. Выберите колонку: ${matches.map((station) => station.label + ' (' + station.deviceId + ')').join(', ')}`);
  }
  return matches[0];
}

const CACHE_TTL_MS = 60_000;
let cache: { stations: Station[]; at: number } | null = null;

/** «device_id:имя, device_id:имя» -> подписи колонок. */
function names(): Map<string, string> {
  const out = new Map<string, string>();
  for (const pair of config.voice.stationNames.split(',')) {
    const entry = pair.trim();
    const firstSeparator = entry.indexOf(':');
    const providerSeparator = entry.startsWith('salute:') ? entry.indexOf(':', 'salute:'.length) : -1;
    const separator = providerSeparator >= 0 ? providerSeparator : firstSeparator;
    if (separator < 0) continue;
    const id = entry.slice(0, separator).trim();
    const name = entry.slice(separator + 1).trim();
    if (id && name) out.set(id, name);
  }
  return out;
}

function rooms(): Map<string, string> {
  const result = new Map<string, string>();
  try {
    const value: unknown = JSON.parse(config.voice.stationRooms);
    if (!value || typeof value !== 'object' || Array.isArray(value)) return result;
    for (const [id, room] of Object.entries(value)) {
      if (id && typeof room === 'string' && room.trim()) result.set(id, room.trim());
    }
  } catch {
    // Установки без списка комнат продолжают использовать имена колонок.
  }
  return result;
}

export function withStationMetadata<T extends Station>(list: T[]): T[] {
  const labels = names();
  const configuredRooms = rooms();
  let overrides: Record<string, unknown> = {};
  try {
    const value: unknown = JSON.parse(process.env.VOICE_STATION_ROOM_OVERRIDES || '{}');
    if (value && typeof value === 'object' && !Array.isArray(value)) overrides = value as typeof overrides;
  } catch {
    // Старые конфигурации продолжают работать без ручных комнат.
  }
  return list.map((station) => {
    const override = Object.hasOwn(overrides, station.deviceId) ? overrides[station.deviceId] : undefined;
    const room = override === null ? '' : typeof override === 'string' ? override.trim() : configuredRooms.get(station.deviceId)
      ?? (typeof station.room === 'string' ? station.room.trim() : '');
    return {
      ...station,
      label: labels.get(station.deviceId) ?? station.label,
      room: room || undefined,
    };
  });
}

/** Номер и частичное имя разбираются по списку на стороне проигрывателя. */
export function exactStation<T extends Station>(list: T[], wanted: string): T | undefined {
  const lower = wanted.toLowerCase();
  const exact = list.find((station) => station.deviceId === wanted);
  if (exact || /^\d+$/.test(wanted)) return exact;

  return resolveVoiceTarget([...new Map(list.map((station) => [station.deviceId, station])).values()], wanted);
}

/** «device_id:host:port:platform:имя, …» — если прокси не умеет /_stations. */
function fromConfig(): Station[] {
  const out: Station[] = [];
  for (const chunk of config.voice.stations.split(',')) {
    const parts = chunk.split(':').map((p) => p.trim());
    if (parts.length < 4 || !parts[0]) continue;
    out.push({
      deviceId: parts[0],
      host: parts[1],
      port: Number(parts[2]) || 1961,
      platform: parts[3],
      label: parts[4] || parts[3],
    });
  }
  return out;
}

async function fromProxy(): Promise<Station[]> {
  const proxy = config.voice.proxy;
  if (!proxy.url) return [];

  try {
    const response = await axios.get(`${proxy.origin}/_stations`, {
      timeout: 25_000,
      headers: proxy.authHeader ? { Authorization: proxy.authHeader } : undefined,
      // Сертификат прокси самоподписанный: проверять его нечем и незачем —
      // наружу он торчит только через шифрованный frp-туннель.
      httpsAgent: new https.Agent({ rejectUnauthorized: false }),
    });

    const raw = (response.data?.stations ?? []) as Array<Record<string, unknown>>;
    return raw
      .filter((s) => s.device_id && s.host)
      .map((s) => ({
        deviceId: String(s.device_id),
        host: String(s.host),
        port: Number(s.port) || 1961,
        platform: String(s.platform ?? ''),
        label: String(s.label ?? s.platform ?? s.device_id),
      }));
  } catch (error) {
    console.error('[voice] прокси не отдал список колонок:', (error as Error).message);
    return [];
  }
}

/** Колонки: то, что видит прокси, плюс статический список из конфига. */
export async function stations(force = false): Promise<Station[]> {
  if (!force && cache && Date.now() - cache.at < CACHE_TTL_MS) return cache.stations;

  const merged = new Map<string, Station>();
  for (const station of [...(await fromProxy()), ...fromConfig()]) {
    merged.set(station.deviceId, station); // конфиг перекрывает прокси
  }

  const list = withStationMetadata([...merged.values()])
    .sort((a, b) => a.label.localeCompare(b.label) || a.deviceId.localeCompare(b.deviceId));

  cache = { stations: list, at: Date.now() };
  return list;
}

/**
 * Колонка по номеру (как в списке, с 1), имени или device_id.
 * Пусто -> закреплённая VOICE_STATION, иначе первая найденная.
 */
export async function resolveStation(target?: string | null): Promise<Station> {
  const list = await stations();
  if (list.length === 0) {
    throw new Error('колонок не видно: проверь lan-proxy на домашнем ПК');
  }

  const wanted = (target ?? '').trim() || config.voice.station.trim();
  if (!wanted) return list[0];

  const exact = exactStation(list, wanted);
  if (exact) return exact;

  if (/^\d+$/.test(wanted)) {
    const station = list[Number(wanted) - 1];
    if (!station) throw new Error(`нет колонки с номером ${wanted} (всего ${list.length})`);
    return station;
  }

  const low = wanted.toLowerCase();
  const partial = list.find((s) => s.label.toLowerCase().includes(low));
  if (partial) return partial;

  throw new Error(`колонка ${wanted} не найдена`);
}

export function resetStationCache(): void {
  cache = null;
}
