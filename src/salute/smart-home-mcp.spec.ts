import Database from 'better-sqlite3';
import express from 'express';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { AddressInfo } from 'node:net';
import { createSmartHomeRouter } from '../smart-home';
import { Gateway, SaluteCloud } from './cloud';

const token = 'salute-smart-home-test-token';
const lamp = {
  id: 'lamp-1', name: 'Лампа', group_ids: ['room-1'], full_categories: [{ slug: 'light' }],
  reported_state: [{ key: 'on_off', type: 'BOOL', bool_value: false }],
};
const home = { id: 'home-1', name: 'Дом', group_type: 'HOME' };
const room = { id: 'room-1', name: 'Гостиная', group_type: 'ROOM', parent_id: home.id };
const scene = { id: 'scene-1', name: 'Вечерний свет', home_id: home.id, is_active: true };

it('offers Sber Home inventory and runs a known active scenario through the private smart home MCP', async () => {
  const gateway = jest.fn<ReturnType<Gateway>, Parameters<Gateway>>(async (path, options) => {
    if (path.startsWith('/devices?')) return { devices: [lamp] };
    if (path.startsWith('/device_groups?')) return { groups: [home, room] };
    if (path === '/devices/lamp-1') return { result: lamp };
    if (path === '/devices/lamp-1/state' && options?.method === 'PUT') return {};
    if (path === '/scenario/v2/scenario') return { scenarios: [scene, { ...scene, id: 'inactive', is_active: false }] };
    if (path.endsWith('/run') && options?.method === 'POST') return {};
    throw new Error('Unexpected gateway request');
  });
  const db = new Database(':memory:');
  const app = express();
  const options = { db, salute: new SaluteCloud(gateway) };
  app.use(createSmartHomeRouter({
    mcpToken: token,
    redirectUri: 'https://social.yandex.net/broker/redirect',
    encryptionKey: Buffer.alloc(32, 63),
  }, options));
  const server = createServer(app).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp/smart-home`;
  const rpc = async (method: string, params?: object, key = token) => {
    const response = await fetch(url, {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: 1, jsonrpc: '2.0', method, params }),
    });
    return response.ok ? (await response.json()).result : response.status;
  };
  const call = (name: string, args: object = {}) => rpc('tools/call', { name, arguments: args });
  try {
    expect(await rpc('tools/list', undefined, 'wrong-token')).toBe(401);
    expect((await rpc('tools/list')).tools.map((tool: { name: string }) => tool.name)).toEqual(expect.arrayContaining([
      'salute_list_devices', 'salute_list_scenarios', 'salute_run_scenario', 'list_switches',
    ]));
    expect((await call('salute_list_devices')).structuredContent).toEqual({
      homes: [{ id: 'home-1', name: 'Дом' }],
      rooms: [{ id: 'room-1', name: 'Гостиная', homeId: 'home-1' }],
      devices: [{ id: 'lamp-1', name: 'Лампа', homeId: 'home-1', roomId: 'room-1', category: 'light' }],
    });
    expect((await call('salute_list_scenarios', { home_id: 'home-1' })).structuredContent).toMatchObject({
      scenarios: [{ id: 'scene-1', name: 'Вечерний свет', active: true }, { id: 'inactive', active: false }],
    });
    expect((await call('salute_run_scenario', { scenario_id: 'inactive' })).isError).toBe(true);
    expect((await call('salute_run_scenario', { scenario_id: 'scene-1' })).structuredContent).toEqual({
      accepted: true, scenarioId: 'scene-1',
    });
    expect(gateway.mock.calls.filter(([, options]) => options?.method === 'POST')).toEqual([
      ['/scenario/v2/scenario/scene-1/run', expect.objectContaining({ method: 'POST' })],
    ]);
    expect((await call('salute_get_device', { device_id: 'lamp-1' })).structuredContent).toEqual({
      id: 'lamp-1', name: 'Лампа', canSetPower: true, on: false,
    });
    expect((await call('salute_set_device_power', { device_id: 'lamp-1', on: true })).structuredContent).toEqual({
      accepted: true, deviceId: 'lamp-1', requestedOn: true,
    });
    const write = gateway.mock.calls.find(([, options]) => options?.method === 'PUT');
    expect(write?.[0]).toBe('/devices/lamp-1/state');
    expect(JSON.parse(write?.[1]?.body ?? '{}')).toMatchObject({
      device_id: 'lamp-1',
      desired_state: [{ key: 'on_off', type: 'BOOL', bool_value: true }],
      timestamp: expect.stringMatching(/Z$/),
    });
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
    db.close();
  }
});
