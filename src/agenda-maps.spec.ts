import type { AgendaPlace } from './agenda-maps';

const square = { name: 'Площадь 1905 года', latitude: 56.83782, longitude: 60.59721 };
const mall = { name: 'Гринвич', latitude: 56.83292, longitude: 60.59914 };
const geoFeature = (name: string, coordinates = [square.longitude, square.latitude]) => ({
  geometry: { type: 'Point', coordinates }, properties: { name, city: 'Екатеринбург' },
});
const json = (data: unknown) => new Response(JSON.stringify(data), { headers: { 'Content-Type': 'application/json' } });

function planner(fetch: typeof globalThis.fetch, env: NodeJS.ProcessEnv = { AGENDA_PUBLIC_MAPS: '1' }) {
  const { createAgendaMaps } = require('./agenda-maps') as typeof import('./agenda-maps');
  const wait = async () => undefined;
  return createAgendaMaps(env, { fetch, wait });
}

it('geocodes an inflected place in Yekaterinburg and coalesces and caches duplicate lookups', async () => {
  const fetch = jest.fn<ReturnType<typeof globalThis.fetch>, Parameters<typeof globalThis.fetch>>(
    async () => json({ features: [geoFeature('Площадь 1905 года')] }),
  );
  const maps = planner(fetch);
  const duplicate = Promise.all([maps.resolve('площади 905 года'), maps.resolve('  Площади   905 года ')]);
  await expect(duplicate).resolves.toEqual([square, square]);
  await expect(maps.resolve('площади 905 года')).resolves.toEqual(square);
  expect(fetch).toHaveBeenCalledTimes(1);
  const request = new URL(String(fetch.mock.calls[0][0]));
  expect(request.origin).toBe('https://photon.komoot.io');
  expect(request.searchParams.get('q')).toBe('площади 905 года');
  expect(request.searchParams.get('bbox')).toBeTruthy();
  expect(fetch.mock.calls[0][1]?.headers).toEqual(expect.objectContaining({ 'User-Agent': expect.stringContaining('Human4AI') }));
});

it('finds the mall in an inflected venue name while skipping invalid geometry', async () => {
  const fetch = jest.fn(async () => json({ features: [
    geoFeature('Гринвич', [74, 121]),
    { ...geoFeature('Гринвич', [mall.longitude, mall.latitude]),
      properties: { name: 'Гринвич', city: 'Екатеринбург', osm_value: 'mall', street: 'улица 8 Марта', housenumber: '46' } },
  ] }));
  await expect(planner(fetch).resolve('в Гринвиче')).resolves.toEqual(mall);
});

it('uses fixed geosearch hosts and a regional filter when configured', async () => {
  const fetch = jest.fn<ReturnType<typeof globalThis.fetch>, Parameters<typeof globalThis.fetch>>(
    async () => json({
      features: [{
        geometry: { type: 'Point', coordinates: [mall.longitude, mall.latitude] },
        properties: { name: 'Гринвич' },
      }],
    }),
  );
  const maps = planner(fetch, { YANDEX_MAPS_SEARCH_KEY: 'fixture-search-key' });
  await expect(maps.resolve('Гринвиче')).resolves.toEqual(mall);
  const searched = new URL(String(fetch.mock.calls[0][0]));
  expect(searched.host).toBe('search-maps.yandex.ru');
  expect(searched.searchParams.get('apikey')).toBe('fixture-search-key');
  expect(searched.searchParams.get('rspn')).toBe('1');
});

it('returns independently calculated travel modes without mislabeling an all-walking trip as transit', async () => {
  const fetch = jest.fn<ReturnType<typeof globalThis.fetch>, Parameters<typeof globalThis.fetch>>(async input => {
    const url = new URL(String(input));
    const route = JSON.parse(url.searchParams.get('json')!);
    const variants: Record<string, [number, number]> = {
      pedestrian: [0.95, 720], auto: [2, 420], bicycle: [1.1, 490], multimodal: [0.95, 720],
    };
    const [length, time] = variants[route.costing];
    expect(route.locations).toEqual([
      { lat: square.latitude, lon: square.longitude }, { lat: mall.latitude, lon: mall.longitude },
    ]);
    expect(route.units).toBe('kilometers');
    return json({ trip: { status: 0, units: 'kilometers', summary: { length, time },
      legs: [{ maneuvers: [{ travel_mode: 'pedestrian' }] }],
    } });
  });
  const maps = planner(fetch);
  const routes = [
    { mode: 'walking', distanceMeters: 950, durationSeconds: 720 },
    { mode: 'driving', distanceMeters: 2000, durationSeconds: 420 },
    { mode: 'bicycle', distanceMeters: 1100, durationSeconds: 490 },
  ];
  await expect(Promise.all([maps.routes(square, mall), maps.routes(square, mall)])).resolves.toEqual([routes, routes]);
  expect(fetch).toHaveBeenCalledTimes(4);
  expect(new URL(String(fetch.mock.calls[0][0])).host).toBe('valhalla1.openstreetmap.de');
  expect(fetch.mock.calls[0][1]?.headers).toEqual(expect.objectContaining({ 'X-Client-Id': 'human4ai.paulislava.space' }));
});

it('includes public transit if Yandex Matrix returns a route and ignores failed responses', async () => {
  const fetch = jest.fn<ReturnType<typeof globalThis.fetch>, Parameters<typeof globalThis.fetch>>(async input => {
    const url = new URL(String(input));
    expect(url.host).toBe('api.routing.yandex.net');
    expect(url.searchParams.get('apikey')).toBe('fixture-routing-key');
    expect(url.searchParams.get('origins')).toBe('56.83782,60.59721');
    expect(url.searchParams.get('destinations')).toBe('56.83292,60.59914');
    const mode = url.searchParams.get('mode');
    if (mode === 'bicycle') throw new Error('request failed');
    const result = mode === 'driving' ? { status: 'FAIL' } : {
      status: 'OK', distance: { value: mode === 'transit' ? 1500 : 910 }, duration: { value: 548 },
    };
    return json({ rows: [{ elements: [result] }] });
  });
  const maps = planner(fetch, { YANDEX_MAPS_ROUTING_KEY: 'fixture-routing-key' });
  await expect(maps.routes(square, mall)).resolves.toEqual([
    { mode: 'walking', distanceMeters: 910, durationSeconds: 548 },
    { mode: 'transit', distanceMeters: 1500, durationSeconds: 548 },
  ]);
  expect(fetch).toHaveBeenCalledTimes(4);
});

it('does not query providers without opt-in or for invalid coordinates', async () => {
  const fetch = jest.fn();
  const disabled = planner(fetch, {});
  const invalid: AgendaPlace = { ...mall, latitude: Number.NaN };
  await expect(disabled.resolve('Гринвич')).resolves.toBeUndefined();
  await expect(disabled.routes(square, mall)).resolves.toEqual([]);
  await expect(planner(fetch).routes(square, invalid)).resolves.toEqual([]);
  expect(fetch).not.toHaveBeenCalled();
});
