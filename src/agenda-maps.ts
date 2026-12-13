export interface AgendaPlace {
  name: string;
  latitude: number;
  longitude: number;
}

export interface AgendaRoute {
  mode: 'walking' | 'transit' | 'driving' | 'bicycle';
  distanceMeters: number;
  durationSeconds: number;
}

interface MapsOptions {
  fetch?: typeof globalThis.fetch;
  wait?: (milliseconds: number) => Promise<void>;
}

type Mode = AgendaRoute['mode'];
type Fetch = typeof globalThis.fetch;
interface GeographicFeature {
  geometry?: { type?: string; coordinates?: unknown[] };
  properties?: {
    name?: string; description?: string; street?: string; housenumber?: string; osm_value?: string;
  };
}
interface YandexMatrix {
  rows?: { elements?: { status?: string; distance?: { value: number }; duration?: { value: number } }[] }[];
}
interface ValhallaResult {
  trip?: {
    status: number;
    units: string;
    summary?: { length: number; time: number };
    legs?: { maneuvers?: { travel_mode: string }[] }[];
  };
}

const modes: readonly Mode[] = ['walking', 'transit', 'driving', 'bicycle'];
const costing: Record<Mode, string> = { walking: 'pedestrian', transit: 'multimodal', driving: 'auto', bicycle: 'bicycle' };
const agent = 'Human4AI agenda (https://github.com/paulislava/human4ai)';
const clientId = 'human4ai.paulislava.space';
// Keep local place names scoped to Yekaterinburg and its surroundings.
const west = 60;
const south = 56.5;
const east = 61.15;
const north = 57.1;
const epoch = () => Date.now();

function validPoint({ latitude, longitude }: Pick<AgendaPlace, 'latitude' | 'longitude'>) {
  return Number.isFinite(latitude) && Math.abs(latitude) <= 90 &&
    Number.isFinite(longitude) && Math.abs(longitude) <= 180;
}

function validLabel(data: unknown): string | undefined {
  if (typeof data !== 'string' || /[\x00-\x1f\x7f]/u.test(data)) return;
  const normalized = data.normalize('NFC').replace(/\s+/gu, ' ').trim();
  return normalized.length > 0 && normalized.length <= 200 ? normalized : undefined;
}

function urlWith(base: string, params: Record<string, string>): URL {
  const url = new URL(base);
  url.search = new URLSearchParams(params).toString();
  return url;
}

function locationFrom(response: { features?: GeographicFeature[] } | undefined): AgendaPlace | undefined {
  if (!Array.isArray(response?.features)) return;
  for (const feature of response.features) {
    const coords = feature?.geometry?.coordinates;
    if (feature?.geometry?.type !== 'Point' || !Array.isArray(coords) || coords.length < 2) continue;
    const [longitude, latitude] = coords;
    if (typeof latitude !== 'number' || latitude < south || latitude > north ||
        typeof longitude !== 'number' || longitude < west || longitude > east ||
        !validPoint({ latitude, longitude })) continue;
    const props = feature.properties;
    if (!props || ['country', 'state', 'county', 'city', 'suburb'].includes(props.osm_value ?? '')) continue;
    const street = validLabel(props.street);
    const number = validLabel(props.housenumber);
    const address = street && number ? street + ', ' + number : undefined;
    const name = validLabel(props.name) ?? address ?? validLabel(props.description);
    if (name) return { name, latitude, longitude };
  }
}

function routeFrom(mode: Mode, distance: unknown, duration: unknown): AgendaRoute | undefined {
  if (typeof distance !== 'number' || typeof duration !== 'number' ||
      !Number.isFinite(distance) || distance < 0 || !Number.isFinite(duration) || duration < 0) return;
  return { mode, distanceMeters: Math.round(distance), durationSeconds: Math.round(duration) };
}

function requests(fetch: Fetch) {
  let active = 0;
  const headers = {
    'User-Agent': agent, 'X-Client-Id': clientId, 'Accept-Language': 'ru', Accept: 'application/json',
  };
  return async function get<T>(url: URL): Promise<T | undefined> {
    if (active >= 24) return;
    active++;
    try {
      const response = await fetch(url, { headers, redirect: 'error', signal: AbortSignal.timeout(5000) });
      if (!response.ok) return;
      return await response.json() as T;
    } catch {
      // Malformed/unavailable routes must not stop the agenda or reveal keys in URLs.
      return;
    } finally {
      active--;
    }
  };
}

function spacesRequests(wait: NonNullable<MapsOptions['wait']>) {
  let tail = Promise.resolve();
  let pending = 0;
  let allowedAt = 0;
  return function enqueue<T>(get: () => Promise<T | undefined>): Promise<T | undefined> {
    if (pending >= 12) return Promise.resolve(undefined);
    pending++;
    const operation = tail.then(async () => {
      const remaining = allowedAt - epoch();
      if (remaining > 0) await wait(remaining);
      allowedAt = epoch() + 1000;
      return get();
    });
    tail = operation.then(() => undefined, () => undefined);
    return operation.finally(() => { pending--; });
  };
}

function requestCache<T>(ttl: number, keep: (value: T) => boolean) {
  const entries = new Map<string, { value: Promise<T>; expiry: number }>();
  return function cached(key: string, get: () => Promise<T>): Promise<T> {
    const existing = entries.get(key);
    if (existing && existing.expiry > epoch()) return existing.value;
    for (const [id, entry] of entries) if (entry.expiry <= epoch()) entries.delete(id);
    if (entries.size >= 100) return get();
    const entry = {
      value: get().then(value => {
        entry.expiry = epoch() + (keep(value) ? ttl : 60000);
        if (ttl === 0) entries.delete(key);
        return value;
      }, error => {
        entries.delete(key);
        throw error;
      }),
      expiry: Infinity,
    };
    entries.set(key, entry);
    return entry.value;
  };
}

export function createAgendaMaps(env: NodeJS.ProcessEnv, options: MapsOptions = {}) {
  const searchKey = env.YANDEX_MAPS_SEARCH_KEY?.trim();
  const routingKey = env.YANDEX_MAPS_ROUTING_KEY?.trim();
  const publicMaps = env.AGENDA_PUBLIC_MAPS === '1';
  const get = requests(options.fetch ?? globalThis.fetch);
  const wait = options.wait ?? (ms => new Promise<void>(resolve => setTimeout(resolve, ms)));
  const publicSearch = spacesRequests(wait);
  const publicRoute = spacesRequests(wait);
  const cachePlaces = requestCache<AgendaPlace | undefined>(searchKey ? 0 : 30 * 60 * 1000, Boolean);
  const cacheRoutes = requestCache<AgendaRoute[]>(routingKey ? 0 : 5 * 60 * 1000, routes => routes.length > 0);

  async function resolve(query: string): Promise<AgendaPlace | undefined> {
    const normalized = validLabel(query)?.replace(/^(?:в|на) /iu, '');
    if (!normalized || normalized.length < 3 || !(searchKey || publicMaps)) return;
    return cachePlaces(normalized.toLocaleLowerCase('ru-RU'), async () => {
      if (searchKey) {
        const search = urlWith('https://search-maps.yandex.ru/v1/', {
          apikey: searchKey, text: normalized, lang: 'ru_RU',
          bbox: west + ',' + south + '~' + east + ',' + north, rspn: '1', results: '4',
        });
        const result = locationFrom(await get<{ features?: GeographicFeature[] }>(search));
        if (result) return result;
      }
      if (!publicMaps) return;
      const search = urlWith('https://photon.komoot.io/api/', {
        q: normalized, lat: '56.837', lon: '60.603', bbox: [west, south, east, north].join(','), limit: '4',
      });
      return locationFrom(await publicSearch(() => get<{ features?: GeographicFeature[] }>(search)));
    });
  }

  async function routes(from: AgendaPlace, to: AgendaPlace): Promise<AgendaRoute[]> {
    if (!validPoint(from) || !validPoint(to) || !(routingKey || publicMaps)) return [];
    const origins = from.latitude + ',' + from.longitude;
    const destinations = to.latitude + ',' + to.longitude;
    return cacheRoutes(origins + '|' + destinations, async () => {
      const journeys = modes.map(async mode => {
        if (routingKey) {
          const url = urlWith('https://api.routing.yandex.net/v2/distancematrix', {
            apikey: routingKey, origins, destinations, mode,
          });
          const response = await get<YandexMatrix>(url);
          const element = response?.rows?.[0]?.elements?.[0];
          if (element?.status === 'OK') {
            const result = routeFrom(mode, element.distance?.value, element.duration?.value);
            if (result) return result;
          }
        }
        if (!publicMaps) return;
        const url = urlWith('https://valhalla1.openstreetmap.de/route', {
          json: JSON.stringify({
            locations: [
              { lat: from.latitude, lon: from.longitude }, { lat: to.latitude, lon: to.longitude },
            ],
            costing: costing[mode], units: 'kilometers',
            directions_type: mode === 'transit' ? 'maneuvers' : 'none',
          }),
        });
        const trip = (await publicRoute(() => get<ValhallaResult>(url)))?.trip;
        if (trip?.status !== 0 || trip.units !== 'kilometers' || !trip.summary) return;
        if (mode === 'transit' && (!Array.isArray(trip.legs) || !trip.legs.some(
          leg => Array.isArray(leg?.maneuvers) && leg.maneuvers.some(maneuver => maneuver?.travel_mode === 'transit'),
        ))) return;
        const { length, time } = trip.summary;
        if (typeof length === 'number') return routeFrom(mode, length * 1000, time);
      });
      return (await Promise.all(journeys)).filter((route): route is AgendaRoute => route !== undefined);
    });
  }

  return { resolve, routes };
}

export type AgendaMaps = ReturnType<typeof createAgendaMaps>;
