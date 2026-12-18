import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventEmitter } from 'node:events';
import { SaluteAuth } from './oauth';
import { Gateway, SaluteCloud } from './cloud';
import { LocalSocket, SaluteLocalCommand, speakSaluteLocal } from './local';

const devices = [
  { id: 'speaker-a', name: { name: 'СберБум' }, group_ids: ['room-a'], full_categories: [{ slug: 'sber_speaker' }] },
  {
    id: 'speaker-b', name: { name: 'SberBoom Mini' }, group_ids: ['room-a'],
    device_info: { product_id: 'sberboom-mini' }, full_categories: [{ slug: 'default' }],
  },
  { id: 'speaker-c', name: 'СберБум Сателлит', group_ids: ['home-b'], full_categories: [{ slug: 'sber_speaker' }] },
  { id: 'lamp-a', name: 'Лампа', group_ids: ['room-a'], full_categories: [{ slug: 'light' }] },
];
const groups = [
  { id: 'room-a', name: 'Гостиная', group_type: 'ROOM', parent_id: 'home-a' },
  { id: 'home-a', name: 'Квартира', group_type: 'HOME' },
  { id: 'home-b', name: 'Дом', group_type: 'HOME' },
];

function fakeGateway() {
  const changes: Array<[string, string]> = [];
  let lastText = '';
  const gateway = jest.fn<ReturnType<Gateway>, Parameters<Gateway>>(async (path, options) => {
    if (path.startsWith('/devices?')) return { result: devices };
    if (path.startsWith('/device_groups?')) return { result: groups };
    if (path === '/scenario/v2/scenario' && !options?.method) return { result: [] };
    if (options?.method === 'POST' && path === '/scenario/v2/scenario') return { result: { id: 'scenario-a' } };
    if (options?.method === 'PUT') {
      lastText = JSON.parse(options.body!).steps[0].tasks[0].pronounce_data.phrase;
      changes.push(['update', lastText]);
      await new Promise(resolve => setImmediate(resolve));
    } else if (path.endsWith('/run')) {
      changes.push(['run', lastText]);
    }
  });
  return { gateway, changes };
}

it('запускает только активный сценарий с одной командой для выбранной колонки', async () => {
  const { gateway: inventory } = fakeGateway();
  const task = {
    type: 'HEAD_DIALOG_COMMAND',
    head_dialog_command_task_data: {
      device_id: 'speaker-a', text: 'Запусти моего агента', content_id: '', content: '',
    },
  };
  const scenario = { id: 'launch', home_id: 'home-a', is_active: true, steps: [{ tasks: [task] }] };
  let saved: unknown = scenario;
  const gateway = jest.fn<ReturnType<Gateway>, Parameters<Gateway>>(async (path, request) => {
    if (path === '/scenario/v2/scenario/launch') return { result: saved };
    if (path.endsWith('/run')) {
      request?.beforeSend?.();
      return {};
    }
    return inventory(path, request);
  });
  const cloud = new SaluteCloud(gateway);
  const beforeSend = jest.fn();
  await cloud.openQuestionSkill('launch', 'speaker-a', beforeSend);
  expect(beforeSend).toHaveBeenCalledTimes(1);
  expect(gateway).toHaveBeenCalledWith('/scenario/v2/scenario/launch/run', expect.objectContaining({ method: 'POST' }));
  gateway.mockClear();

  for (const edited of [
    { ...scenario, home_id: 'home-b' },
    { ...scenario, is_active: false },
    { ...scenario, steps: [{ tasks: [task, task] }] },
    { ...scenario, steps: [{ tasks: [{ ...task, head_dialog_command_task_data: { ...task.head_dialog_command_task_data, text: 'Другая команда' } }] }] },
  ]) {
    saved = edited;
    await expect(cloud.openQuestionSkill('launch', 'speaker-a', beforeSend)).rejects.toMatchObject({ delivery: 'not_sent' });
  }
  saved = scenario;
  await expect(cloud.openQuestionSkill('launch', 'speaker-b', beforeSend)).rejects.toMatchObject({ delivery: 'not_sent' });
  expect(gateway.mock.calls.some(([path]) => path.endsWith('/run'))).toBe(false);
});

describe('Salute transports', () => {
  it('serializes a single OAuth refresh across local/cloud callers and persists the rotated credential privately', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'salute-test-'));
    const file = join(dir, 'token.json');
    try {
      await writeFile(file, JSON.stringify({ accessToken: 'old', refreshToken: 'refresh-old', expiresAt: 0 }), { mode: 0o600 });
      const calls: string[] = [];
      const auth = new SaluteAuth(file, async (_url, request) => {
        const bearer = request?.headers?.Authorization;
        if (bearer) {
          calls.push(bearer);
          return { access_token: 'gateway-new', expires_in: 3600 };
        }
        expect(new URLSearchParams(request?.body).get('refresh_token')).toBe('refresh-old');
        expect(request?.headers?.RqUID).toMatch(/^[0-9a-f-]{36}$/);
        calls.push('refresh');
        await new Promise(resolve => setImmediate(resolve));
        return { access_token: 'access-new', refresh_token: 'refresh-new', expires_in: 3600 };
      });
      await expect(Promise.all([auth.access(), auth.gateway(), auth.access()])).resolves.toEqual([
        'access-new', 'gateway-new', 'access-new',
      ]);
      expect(calls).toEqual(['refresh', 'Bearer access-new']);
      expect(JSON.parse(await readFile(file, 'utf8')).refreshToken).toBe('refresh-new');
      expect((await stat(file)).mode & 0o777).toBe(0o600);
    } finally {
      await rm(dir, { force: true, recursive: true });
    }
  });

  it('stops using a cached cloud token after reauthorization replaces the credential file', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'salute-reauth-'));
    const file = join(dir, 'token.json');
    const save = (name: string) => writeFile(file, JSON.stringify({
      accessToken: name, refreshToken: `refresh-${name}`, expiresAt: Date.now() + 600_000,
    }), { mode: 0o600 });
    try {
      await save('first');
      const auth = new SaluteAuth(file, async (_url, request) => ({
        access_token: request?.headers?.Authorization, expires_in: 3600,
      }));
      await expect(auth.gateway()).resolves.toBe('Bearer first');
      await save('second');
      await expect(auth.gateway()).resolves.toBe('Bearer second');
    } finally {
      await rm(dir, { force: true, recursive: true });
    }
  });

  it('lists only speakers, with exact home and room across multiple homes', async () => {
    const { gateway } = fakeGateway();
    await expect(new SaluteCloud(gateway).speakers()).resolves.toEqual([
      { id: 'speaker-a', name: 'СберБум', homeId: 'home-a', homeName: 'Квартира', roomId: 'room-a', roomName: 'Гостиная' },
      { id: 'speaker-b', name: 'SberBoom Mini', homeId: 'home-a', homeName: 'Квартира', roomId: 'room-a', roomName: 'Гостиная' },
      { id: 'speaker-c', name: 'СберБум Сателлит', homeId: 'home-b', homeName: 'Дом' },
    ]);
  });

  it('runs each TTS with its own text and suppresses obsolete runs', async () => {
    const { gateway, changes } = fakeGateway();
    const cloud = new SaluteCloud(gateway);
    await Promise.all([cloud.speak('speaker-a', 'Один'), cloud.speak('speaker-b', 'Два')]);
    await expect(cloud.speak('speaker-a', 'Три', () => false)).rejects.toMatchObject({ delivery: 'not_sent' });
    expect(changes).toEqual([['update', 'Один'], ['run', 'Один'], ['update', 'Два'], ['run', 'Два']]);
    const creation = gateway.mock.calls.find(([path, req]) => path === '/scenario/v2/scenario' && req?.method === 'POST')?.[1];
    expect(JSON.parse(creation!.body!).steps[0].tasks).toEqual([{ type: 'PRONOUNCE_COMMAND', pronounce_data: { device_ids: ['speaker-a'], phrase: 'Проверка Human4AI' } }]);
    const update = gateway.mock.calls.find(([, req]) => req?.method === 'PUT')?.[1];
    expect(JSON.parse(update!.body!).steps[0].tasks[0].pronounce_data.device_ids).toEqual(['speaker-a']);
  });

  it('provisions an exact phrase-only scenario and accepts only verified voice events from its home', async () => {
    const voice = {
      id: 'event-a', account_id: 'account-a', object_type: 'SCENARIO', object_id: 'scenario-a', type: 'SUCCESS',
      event_time: '2026-12-17T07:51:56.123456Z', data: { start_scenario_reason: { type: 'PHRASES' } },
    };
    const gateway = jest.fn<ReturnType<Gateway>, Parameters<Gateway>>(async (path, request) => {
      if (path.startsWith('/scenario/v2/event?')) {
        expect(new URLSearchParams(path.split('?')[1]).get('home_id')).toBe('home-a');
        return { events: [
          voice,
          { ...voice, id: 'event-unreported', data: { start_scenario_reason: null } },
          { ...voice, id: 'event-b', data: { start_scenario_reason: { type: 'TIME' } } },
          { ...voice, id: 'event-c', home_id: 'home-b' },
          { ...voice, id: 'event-d', type: 'FAILURE' },
          { ...voice, id: 'event-e', account_id: null },
        ] };
      }
      if (path === '/scenario/v2/scenario' && request?.method === 'POST') {
        expect(JSON.parse(request.body!)).toMatchObject({
          home_id: 'home-a', steps: [{ tasks: [{ type: 'PRONOUNCE_COMMAND', pronounce_data: { device_ids: ['speaker-a'], phrase: '' } }], condition: {
            nested_conditions_data: { conditions: [{ type: 'PHRASES', phrases_data: { phrases: ['Ответь да'] } }] },
          } }],
        });
        return { result: { id: 'scenario-a', account_id: 'account-a' } };
      }
      return { result: [] };
    });
    const cloud = new SaluteCloud(gateway);
    await expect(cloud.provisionVoiceScenario('home-a', 'Human4AI Да', 'Ответь да', [], 'speaker-a')).resolves.toEqual({
      scenarioId: 'scenario-a', accountId: 'account-a',
    });
    const event = {
      eventId: 'event-a', accountId: 'account-a', homeId: 'home-a',
      scenarioId: 'scenario-a', occurredAt: Date.parse(voice.event_time), triggerType: 'PHRASES',
    };
    await expect(cloud.listVoiceEvents('home-a')).resolves.toEqual([
      event, { ...event, eventId: 'event-unreported', triggerType: 'UNREPORTED' },
    ]);
  });

  it('adds another answer phrase to the existing scenario without creating it twice', async () => {
    let saved: Record<string, unknown> | undefined;
    const updates: string[] = [];
    const gateway = jest.fn<ReturnType<Gateway>, Parameters<Gateway>>(async (path, options) => {
      if (!options?.method) return { scenarios: saved ? [saved] : [] };
      updates.push(options.method);
      if (path.endsWith('/run')) throw new Error('Провизия не запускает сценарий');
      saved = { ...JSON.parse(options.body!), id: 'choice-one', account_id: 'owner' };
      return saved;
    });
    const cloud = new SaluteCloud(gateway, 'test');
    await cloud.provisionVoiceScenario('home-a', 'Ответ первый', 'ответ первый', [], 'speaker-a');
    const aliases = ['ответь агенту вариант один'];
    await cloud.provisionVoiceScenario('home-a', 'Ответ первый', 'ответ первый', aliases, 'speaker-a');
    await cloud.provisionVoiceScenario('home-a', 'Ответ первый', 'ответ первый', aliases, 'speaker-a');
    expect(updates).toEqual(['POST', 'PUT']);
    expect(saved).toMatchObject({ steps: [{ condition: { nested_conditions_data: {
      conditions: [{ phrases_data: { phrases: ['ответ первый', ...aliases] } }],
    } } }] });
  });

  it.each([
    ['ответ второй', 'ответь агенту вариант два', 'вариант два'],
    ['повтори вопрос', 'повтори мой вопрос', 'следующий вопрос'],
  ])('reuses the active «%s» scenario when Sber omits its description', async (phrase, oldAlias, newAlias) => {
    let saved: Record<string, unknown> | undefined;
    let duplicateActive = false;
    const methods: string[] = [];
    const gateway: Gateway = async (_path, options) => {
      if (!options?.method) {
        if (!saved) return { scenarios: [] };
        const { description: _description, ...visible } = saved;
        return { scenarios: [{ ...visible, id: 'older-copy', is_active: duplicateActive }, visible] };
      }
      methods.push(options.method);
      saved = { ...JSON.parse(options.body!), id: 'managed-scenario' };
      return saved;
    };
    const cloud = new SaluteCloud(gateway);
    const setup = (aliases: string[]) => cloud.provisionVoiceScenario(
      'home-a', `Human4AI · ${phrase}`, phrase, aliases, 'speaker-a',
    );

    await setup([oldAlias]);
    const aliases = [oldAlias, newAlias];
    await expect(setup(aliases)).resolves.toMatchObject({ scenarioId: 'managed-scenario' });
    await expect(setup(aliases)).resolves.toMatchObject({ scenarioId: 'managed-scenario' });
    duplicateActive = true;
    await expect(setup(aliases)).rejects.toThrow('несколько совпадающих сценариев');
    expect(methods).toEqual(['POST', 'PUT']);
  });

  it('обновляет только прежний пустой сценарий с совпадающими фразами и отвергает чужое действие', async () => {
    let saved: any;
    const methods: string[] = [];
    const gateway: Gateway = async (_path, options) => {
      if (!options?.method) return { scenarios: saved ? [saved] : [] };
      methods.push(options.method);
      saved = { ...JSON.parse(options.body!), id: 'owned' };
      return saved;
    };
    const cloud = new SaluteCloud(gateway);
    await cloud.provisionVoiceScenario('home-a', 'Ответ', 'ответ да', [], 'speaker-a');
    saved.steps[0].tasks = [];
    await cloud.provisionVoiceScenario('home-a', 'Ответ', 'ответ да', [], 'speaker-a');
    expect(saved.steps[0].tasks[0].pronounce_data.device_ids).toEqual(['speaker-a']);
    saved.steps[0].tasks = null;
    await cloud.provisionVoiceScenario('home-a', 'Ответ', 'ответ да', [], 'speaker-a');
    delete saved.steps[0].tasks;
    await cloud.provisionVoiceScenario('home-a', 'Ответ', 'ответ да', [], 'speaker-a');
    const id = saved.id;
    await cloud.provisionVoiceScenario('home-a', 'Ответ', 'ответ да', [], 'speaker-b');
    expect(saved.id).toBe(id);
    expect(methods).toEqual(['POST', 'PUT', 'PUT', 'PUT', 'PUT']);
    expect(saved.steps[0].tasks[0].pronounce_data.device_ids).toEqual(['speaker-b']);
    saved.steps[0].tasks[0].pronounce_data.phrase = 'Другая команда';
    await expect(cloud.provisionVoiceScenario('home-a', 'Ответ', 'ответ да', [], 'speaker-a')).rejects.toThrow('изменён');
  });

  it('не создаёт TTS сценарий после отмены во время поиска', async () => {
    const { gateway } = fakeGateway();
    let current = true;
    const wrapped: Gateway = async (path, options) => {
      const result = await gateway(path, options);
      if (path === '/scenario/v2/scenario' && !options?.method) current = false;
      return result;
    };
    await expect(new SaluteCloud(wrapped).speak('speaker-a', 'Секретный ответ', () => current)).rejects.toMatchObject({ delivery: 'not_sent' });
    expect(gateway.mock.calls.some(([path, options]) => path === '/scenario/v2/scenario' && options?.method === 'POST')).toBe(false);
  });

  it('never retries after an ambiguous cloud run', async () => {
    const { gateway } = fakeGateway();
    const cloud = new SaluteCloud((path, options) => {
      if (path.endsWith('/run')) {
        gateway.mock.calls.push([path, options]);
        return Promise.reject(new Error('Connection lost'));
      }
      return gateway(path, options);
    });
    await expect(cloud.speak('speaker-a', 'Привет')).rejects.toMatchObject({ delivery: 'unknown' });
    expect(gateway.mock.calls.filter(([path]) => path.endsWith('/run'))).toHaveLength(1);
  });

  it('classifies failed device trust before any native write', async () => {
    const deps = {
      resolve: jest.fn(async () => '192.168.1.42'),
      connect: jest.fn(async () => { throw new Error('private fixture'); }),
    };
    await expect(speakSaluteLocal(command, 'Привет', undefined, deps)).rejects.toMatchObject({ delivery: 'not_sent' });
    expect(deps.connect).toHaveBeenCalledWith('192.168.1.42', 'fixture-certificate');
  });

  it('sends native text and succeeds only on a correlated binary ACK', async () => {
    const socket = new EventEmitter() as LocalSocket;
    socket.terminate = jest.fn();
    socket.send = jest.fn((data, done) => {
      // Envelope starts with the version and a UUID-sized correlation field.
      expect(data.subarray(0, 4)).toEqual(Buffer.from([8, 3, 18, 36]));
      expect(data.includes(Buffer.from('Привет'))).toBe(true);
      expect(data.includes(Buffer.from('fixture.jwt.signature'))).toBe(true);
      expect(data.includes(Buffer.from([0xf2, 0x09]))).toBe(true); // AssistantTextToSpeech158
      const ack = Buffer.concat([data.subarray(0, 40), Buffer.from([50, 0])]);
      socket.emit('message', Buffer.concat([ack.subarray(0, 4), Buffer.alloc(36), ack.subarray(40)]), true);
      socket.emit('message', ack, true);
      done();
    });
    await expect(speakSaluteLocal(command, 'Привет', undefined, {
      resolve: async () => '192.168.1.42',
      connect: async () => socket,
    })).resolves.toBeUndefined();
    expect(socket.send).toHaveBeenCalledTimes(1);
    expect(socket.terminate).toHaveBeenCalledTimes(1);
  });

  it('does not classify a disconnect after a native write as safe to retry', async () => {
    const socket = new EventEmitter() as LocalSocket;
    socket.terminate = jest.fn();
    socket.send = jest.fn(() => socket.emit('close'));
    await expect(speakSaluteLocal(command, 'Привет', undefined, {
      resolve: async () => '192.168.1.42',
      connect: async () => socket,
    })).rejects.toMatchObject({ delivery: 'unknown' });
    expect(socket.send).toHaveBeenCalledTimes(1);
  });

  it('reuses a verified address when discovery goes quiet between announcements', async () => {
    const speaker = { ...command, serial: 'discovery-quiet' };
    const oldSocket = Object.assign(acknowledgingSocket(), { readyState: 1 });
    const newSocket = acknowledgingSocket();
    const resolve = jest.fn().mockResolvedValueOnce('192.168.1.42').mockRejectedValue(new Error('mDNS timeout'));
    const connect = jest.fn().mockResolvedValueOnce(oldSocket).mockResolvedValueOnce(newSocket);

    await speakSaluteLocal(speaker, 'Яблоко или персик?', undefined, { resolve, connect });
    await expect(speakSaluteLocal({ ...speaker, certificate: 'current-certificate' }, 'Ответ принят', undefined, { resolve, connect }))
      .resolves.toBeUndefined();

    expect(resolve).toHaveBeenCalledTimes(1);
    expect(connect.mock.calls).toEqual([
      ['192.168.1.42', 'fixture-certificate'],
      ['192.168.1.42', 'current-certificate', 1_500],
    ]);
    expect(oldSocket.send).toHaveBeenCalledTimes(1);
    expect(oldSocket.terminate).toHaveBeenCalledTimes(1);
    expect(newSocket.send).toHaveBeenCalledTimes(1);
  });

  it('rediscovers once if the cached address fails verification before speech', async () => {
    const speaker = { ...command, serial: 'changed-address' };
    const socket = acknowledgingSocket();
    const resolve = jest.fn().mockResolvedValueOnce('192.168.1.42').mockResolvedValueOnce('192.168.1.43');
    const connect = jest.fn()
      .mockResolvedValueOnce(socket)
      .mockRejectedValueOnce(new Error('Peer certificate changed'))
      .mockResolvedValueOnce(socket);

    await speakSaluteLocal(speaker, 'Яблоко или персик?', undefined, { resolve, connect });
    await expect(speakSaluteLocal(speaker, 'Ответ принят', undefined, { resolve, connect })).resolves.toBeUndefined();

    expect(resolve).toHaveBeenCalledTimes(2);
    expect(connect.mock.calls.map(([address]) => address)).toEqual(['192.168.1.42', '192.168.1.42', '192.168.1.43']);
    expect(socket.send).toHaveBeenCalledTimes(2);
  });

  it('sends consecutive announcements on the same open authenticated connection', async () => {
    const speaker = { ...command, serial: 'open-connection' };
    const socket = Object.assign(acknowledgingSocket(), {
      readyState: 1,
      ping: jest.fn((nonce: Buffer): void => { socket.emit('pong', nonce); }),
    });
    const resolve = jest.fn().mockResolvedValue('192.168.1.42');
    const connect = jest.fn().mockResolvedValue(socket);

    await speakSaluteLocal(speaker, 'Яблоко или персик?', undefined, { resolve, connect });
    await speakSaluteLocal(speaker, 'Ответ принят', undefined, { resolve, connect });

    expect(connect).toHaveBeenCalledTimes(1);
    expect(socket.ping).toHaveBeenCalledTimes(1);
    expect(socket.send).toHaveBeenCalledTimes(2);
    expect(socket.terminate).not.toHaveBeenCalled();
  });

  it('replaces an idle connection that no longer answers before sending speech', async () => {
    const speaker = { ...command, serial: 'unresponsive-connection' };
    const idleSocket = Object.assign(acknowledgingSocket(), {
      readyState: 1,
      ping: jest.fn(),
    });
    const freshSocket = acknowledgingSocket();
    const resolve = jest.fn().mockResolvedValue('192.168.1.42');
    const connect = jest.fn().mockResolvedValueOnce(idleSocket).mockResolvedValueOnce(freshSocket);

    await speakSaluteLocal(speaker, 'Яблоко или персик?', undefined, { resolve, connect });
    await speakSaluteLocal(speaker, 'Ответ принят', undefined, { resolve, connect });

    expect(idleSocket.send).toHaveBeenCalledTimes(1);
    expect(idleSocket.ping).toHaveBeenCalledTimes(1);
    expect(idleSocket.terminate).toHaveBeenCalledTimes(1);
    expect(freshSocket.send).toHaveBeenCalledTimes(1);
    expect(connect).toHaveBeenCalledTimes(2);
  });
});

function acknowledgingSocket(): LocalSocket {
  const socket = new EventEmitter() as LocalSocket;
  socket.terminate = jest.fn();
  socket.send = jest.fn((data, done) => {
    socket.emit('message', Buffer.concat([data.subarray(0, 40), Buffer.from([50, 0])]), true);
    done();
  });
  return socket;
}

const command: SaluteLocalCommand = {
  serial: 'serial',
  product: 'STAND',
  token: 'fixture.jwt.signature',
  certificate: 'fixture-certificate',
  sourceId: 'sberhome-audio_test',
  expiresAt: Number.MAX_SAFE_INTEGER,
};

it('расширяет старые алиасы без создания нового сценария', async () => {
  let saved: any;
  const methods: string[] = [];
  const gateway: Gateway = async (_path, options) => {
    if (!options?.method) return { scenarios: saved ? [saved] : [] };
    methods.push(options.method);
    saved = { ...JSON.parse(options.body!), id: 'same' };
    return saved;
  };
  const cloud = new SaluteCloud(gateway);
  const legacy = ['ответь агенту вариант два'];
  await cloud.provisionVoiceScenario('home', 'Ответ', 'ответ второй', legacy, 'speaker');
  await cloud.provisionVoiceScenario('home', 'Ответ', 'ответ второй', [...legacy, 'вариант два', 'ответ два', 'вариант второй'], 'speaker');
  expect(methods).toEqual(['POST', 'PUT']);
  expect(saved.steps[0].condition.nested_conditions_data.conditions[0].phrases_data.phrases).toEqual(['ответ второй', ...legacy, 'вариант два', 'ответ два', 'вариант второй']);
});


it('мигрирует ранее созданное слышимое действие в бесшумное', async () => {
  let saved: any;
  const methods: string[] = [];
  const gateway: Gateway = async (_path, request) => {
    if (!request?.method) return { scenarios: saved ? [saved] : [] };
    methods.push(request.method);
    saved = { ...JSON.parse(request.body!), id: 'same' };
    return saved;
  };
  const cloud = new SaluteCloud(gateway);
  await cloud.provisionVoiceScenario('home', 'Ответ', 'ответ да', [], 'speaker');
  saved.steps[0].tasks[0].pronounce_data.phrase = 'Проверяю голосовой ответ';
  await cloud.provisionVoiceScenario('home', 'Ответ', 'ответ да', [], 'speaker');
  expect(methods).toEqual(['POST', 'PUT']);
  expect(saved.steps[0].tasks[0].pronounce_data.phrase).toBe('');
});
