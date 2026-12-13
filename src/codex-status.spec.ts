import Database from 'better-sqlite3';
import express from 'express';
import { AddressInfo } from 'node:net';
import { createCodexStatus } from './codex-status';

const opts = {
  publicUrl: 'https://human4ai.example',
  readToken: 'reader',
  sources: { mac: 'mac-collector', desktop: 'desktop-collector' },
  targets: {
    'living-room': { token: 'living', station: 'midi' },
    office: { token: 'office', station: 'mini' },
  },
};

it('isolates collectors and readers and refreshes the rolling activity window', async () => {
  const db = new Database(':memory:');
  let now = Date.now();
  const status = createCodexStatus(db, opts, () => now);
  const server = express().use(express.json()).use(status.router).listen(0, '127.0.0.1');
  await new Promise<void>(resolve => server.once('listening', resolve));
  const base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  const request = (path: string, key: string, method = 'GET', data?: unknown) =>
    fetch(base + path, {
      method,
      headers: { authorization: 'Bearer ' + key, 'content-type': 'application/json' },
      body: data === undefined ? undefined : JSON.stringify(data),
    });
  try {
    const snapshot = { collectedAt: now, sessions: [
      { id: 'test', title: '<script>alert(1)</script>', profile: 'codex', lastActivityAt: now - 23 * 3600000, goalStatus: 'blocked' },
      { id: 'turn-only', title: 'Только ход', profile: 'codex', lastActivityAt: now - 23 * 3600000, turnStatus: 'completed', turnDurationSeconds: 120 },
      { id: 'with-goal', title: 'Известная цель', profile: 'codex', lastActivityAt: now - 23 * 3600000, goalStatus: 'complete', goalDurationSeconds: 0 },
    ] };
    expect((await request('/api/codex/snapshots/mac', 'desktop-collector', 'PUT', snapshot)).status).toBe(401);
    expect((await request('/api/codex/snapshots/mac', 'mac-collector', 'PUT', snapshot)).status).toBe(204);
    expect((await request('/api/codex/status', 'mac-collector')).status).toBe(401);
    const report = await (await request('/api/codex/status', 'reader')).json();
    expect(report.sessions).toHaveLength(3);
    const open = await (await request('/api/codex/presentations/living-room', 'living', 'POST', { action: 'open', requestId: 'test-open' })).json();
    const station = '/api/codex/presentations/living-room/station-command';
    const command = await (await request(station, 'living')).json();
    expect(command).toMatchObject({ revision: open.presentationId, action: 'open' });
    expect(command.speechText).toContain('Статус Кодекса за последние сутки.');
    expect(command.speechText).toContain('Причина: не указана.');
    expect(command.speechText).not.toContain('Длительность: нет данных');
    expect(command.speechText).not.toContain('2 мин');
    expect(command.speechText).toContain('Известная цель. Цель выполнена. Длительность: 0 с.');
    expect(Date.parse(command.speechExpiresAt)).toBeGreaterThan(now);
    expect((await request(station + '?after=' + open.presentationId, 'living')).status).toBe(204);
    now += 90001;
    expect(await (await request(station, 'living')).json()).not.toHaveProperty('speechText');
    const localUrl = new URL(open.url);
    const redirect = await fetch(base + localUrl.pathname + localUrl.search, { redirect: 'manual' });
    expect(redirect.status).toBe(303);
    expect((await fetch(base + localUrl.pathname + localUrl.search, { redirect: 'manual' })).status).toBe(401);
    const cookie = redirect.headers.get('set-cookie')!.split(';')[0];
    const page = await fetch(base + '/dashboard/codex', { headers: { cookie } });
    const visible = await page.text();
    expect(visible).toContain('&lt;script&gt;');
    expect(visible).not.toContain('Цель · Статус неизвестен');
    expect(visible).not.toContain('Заблокирована · нет данных');
    expect(visible).toMatch(/Только ход.*?Ход завершён<\/span><\/summary>.*?Последний ход · Ход завершён · 2 мин/s);
    expect(visible).toContain('Цель · Цель выполнена · 0 с');
    expect((await request('/api/codex/presentations/living-room', 'living', 'POST', { action: 'close', requestId: 'test-close' })).status).toBe(200);
    expect((await fetch(base + '/dashboard/codex', { headers: { cookie } })).status).toBe(401);
    now += 2 * 3600000;
    expect(status.report().sessions).toHaveLength(0);
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
    db.close();
  }
});

it('registers a display and only queues an explicitly approved plan after the exact view opens', async () => {
  const db = new Database(':memory:');
  const enrollment = {
    display: jest.fn().mockResolvedValue('device-1'),
    approval: jest.fn(),
    retireApproval: jest.fn(),
  };
  const status = createCodexStatus(db, {
    ...opts, planToken: 'planner', executionToken: 'executor', agendaToken: 'agenda',
    targets: { ...opts.targets, office: { ...opts.targets.office, deviceName: 'Example display', room: 'Office', approvalName: 'Approve' } },
  }, Date.now, enrollment);
  const server = express().use(express.json()).use(status.router).listen(0, '127.0.0.1');
  await new Promise<void>(resolve => server.once('listening', resolve));
  const base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  const request = (path: string, key: string, method = 'GET', data?: unknown, headers?: Record<string, string>) =>
    fetch(base + path, {
      method, redirect: 'manual',
      headers: { authorization: 'Bearer ' + key, 'content-type': 'application/json', ...headers },
      body: data === undefined ? undefined : JSON.stringify(data),
    });
  const target = '/api/codex/presentations/office';
  const queue = '/api/codex/plans/execution';
  try {
    const time = Date.now();
    const date = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Yekaterinburg' }).format(time);
    const daily = { collectedAt: time, date, events: [], reminders: [{ title: 'Test reminder', dueAt: null, overdue: false }] };
    expect((await request('/api/daily-agenda/snapshot', 'reader', 'PUT', daily)).status).toBe(401);
    expect((await request('/api/daily-agenda/snapshot', 'agenda', 'PUT', daily)).status).toBe(204);
    expect((await request(target + '/daily-agenda', 'living', 'POST', {})).status).toBe(401);
    expect((await request(target + '/daily-agenda', 'office', 'POST', {})).status).toBe(200);
    const agendaCommand = await (await request(target + '/command', 'desktop-collector')).json();
    expect(agendaCommand).not.toHaveProperty('speechChunks');
    expect((await request(target + '/station-command', 'living')).status).toBe(401);
    const stationAgenda = await (await request(target + '/station-command', 'office')).json();
    expect(stationAgenda.speechChunks.join(' ')).toBe('Напоминание 1: Test reminder.');
    expect(stationAgenda.speechChunks.join(' ')).toContain('Test reminder');
    expect(Date.parse(stationAgenda.speechExpiresAt)).toBeGreaterThan(time);
    const agendaOpen = new URL(agendaCommand.url);
    const agendaTicket = await fetch(base + agendaOpen.pathname + agendaOpen.search, { redirect: 'manual' });
    const agendaCookie = agendaTicket.headers.get('set-cookie')!.split(';')[0];
    expect(await (await request('/dashboard/codex', '', 'GET', undefined, { cookie: agendaCookie })).text()).toContain('Test reminder');
    expect((await request(target + '/approve', 'office', 'POST', { presentationId: agendaCommand.revision })).status).toBe(409);
    expect((await request(target + '/device', 'living', 'PUT')).status).toBe(401);
    expect(await (await request(target + '/device', 'office', 'PUT')).json()).toEqual({ deviceId: 'device-1' });
    const prompt = { title: 'Example', target: 'office', html: '<h2>Test plan</h2>', plan: 'Do approved task',
      profile: 'codex', sessionId: 'aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa' };
    const show = async () => {
      const result = await (await request('/mcp/plans', 'planner', 'POST', {
        jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'show_plan', arguments: prompt },
      })).json();
      return result.result.structuredContent.presentationId as string;
    };
    const first = await show();
    expect((await request(target + '/approve', 'office', 'POST', { presentationId: first })).status).toBe(409);
    expect((await request(queue, 'executor')).status).toBe(204);
    const stage = await (await request('/mcp/plans', 'planner', 'POST', {
      jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'stage_plan', arguments: prompt },
    })).json();
    expect(stage.result.structuredContent).toEqual({ status: 'staged' });
    const publish = () => request('/api/codex/presentations/living-room/show-staged-plan', 'living', 'POST', { target: 'office' });
    const active = (await (await publish()).json()).presentationId as string;
    expect(await (await publish()).json()).toEqual({ presentationId: active });
    expect(enrollment.retireApproval).toHaveBeenCalledWith('office', first);
    const cmd = await (await request(target + '/command', 'desktop-collector')).json();
    expect(cmd.revision).toBe(active);
    expect(await (await request(target + '/station-command', 'office')).json()).not.toHaveProperty('speechText');
    const open = new URL(cmd.url);
    const ticket = await fetch(base + open.pathname + open.search, { redirect: 'manual' });
    const cookie = ticket.headers.get('set-cookie')!.split(';')[0];
    const dashboard = await request('/dashboard/codex', '', 'GET', undefined, { cookie });
    expect(dashboard.headers.get('content-security-policy')).not.toContain('connect-src');
    expect(await dashboard.text()).toContain('Do approved task');
    expect((await request(target + '/approve', 'office', 'POST', { presentationId: first })).status).toBe(409);
    const approveInBrowser = (origin: string) => fetch(base + '/dashboard/codex/approve', {
      method: 'POST', redirect: 'manual', headers: { cookie, origin },
      body: new URLSearchParams({ presentationId: active }),
    });
    expect((await approveInBrowser('https://other.example')).status).toBe(403);
    expect((await approveInBrowser('https://human4ai.example')).status).toBe(303);
    expect((await request(target + '/approve', 'office', 'POST', { presentationId: active })).status).toBe(204);
    expect((await request(queue, 'reader')).status).toBe(401);
    expect(await (await request(queue, 'executor')).json()).toEqual({ id: active, sessionId: prompt.sessionId, profile: 'codex', plan: prompt.plan });
    expect((await request(queue + '/' + active + '/claim', 'executor', 'POST')).status).toBe(204);
    expect((await request(queue + '/' + active + '/claim', 'executor', 'POST')).status).toBe(409);
    expect((await request(queue + '/' + active + '/result', 'executor', 'POST', { status: 'completed' })).status).toBe(204);
    expect((await request(queue, 'executor')).status).toBe(204);
    expect((await publish()).status).toBe(404);
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
    db.close();
  }
});

it('streams accepted snapshots only to an authorized current status window', async () => {
  const WebSocket = (await import('ws')).default;
  const db = new Database(':memory:');
  let now = Date.now();
  const status = createCodexStatus(db, opts, () => now);
  const server = express().use(express.json()).use(status.router).listen(0, '127.0.0.1');
  status.attach(server);
  await new Promise<void>(resolve => server.once('listening', resolve));
  const base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  const put = (snapshot: unknown) => fetch(base + '/api/codex/snapshots/mac', { method: 'PUT', headers: { authorization: 'Bearer mac-collector', 'content-type': 'application/json' }, body: JSON.stringify(snapshot) });
  let ws: InstanceType<typeof WebSocket> | undefined;
  try {
    expect((await put({ collectedAt: now - 5 * 3600000 + 1, sessions: [
      { id: 'old', title: 'Уходящая сессия', profile: 'codex', lastActivityAt: now - 24 * 3600000 + 1 },
    ] })).status).toBe(204);
    const opened = await (await fetch(base + '/api/codex/presentations/living-room', { method: 'POST', headers: { authorization: 'Bearer living', 'content-type': 'application/json' }, body: JSON.stringify({ action: 'open', requestId: 'live' }) })).json();
    const url = new URL(opened.url);
    const ticket = await fetch(base + url.pathname + url.search, { redirect: 'manual' });
    const cookie = ticket.headers.get('set-cookie')!.split(';')[0];
    const connect = (origin: string, value = cookie) => new WebSocket(base.replace('http:', 'ws:') + '/dashboard/codex/live', { headers: { origin, cookie: value } });
    const page = await fetch(base + '/dashboard/codex', { headers: { cookie } });
    expect(page.headers.get('content-security-policy')).toContain("connect-src 'self' wss://human4ai.example");
    expect(await page.text()).toContain('/dashboard/codex/live');
    const noCookie = connect('https://human4ai.example', '');
    await expect(new Promise((resolve, reject) => { noCookie.once('open', resolve); noCookie.once('error', reject); })).rejects.toThrow();
    const bad = connect('https://other.example');
    await expect(new Promise((resolve, reject) => { bad.once('open', resolve); bad.once('error', reject); })).rejects.toThrow();
    ws = connect('https://human4ai.example');
    const initial = new Promise<void>((resolve, reject) => { ws!.once('message', () => resolve()); ws!.once('error', reject); });
    await initial;
    const aging = new Promise<string>(resolve => ws!.once('message', data => resolve(data.toString())));
    now += 2;
    expect(JSON.parse(await aging)).toMatchObject({ type: 'update' });
    expect(await (await fetch(base + '/dashboard/codex', { headers: { cookie } })).text()).not.toContain('Уходящая сессия');
    const message = new Promise<string>(resolve => ws!.once('message', data => resolve(data.toString())));
    now += 1;
    expect((await put({ collectedAt: now, sessions: [{ id: 'live', title: 'Новый статус', profile: 'codex', lastActivityAt: now }] })).status).toBe(204);
    expect(JSON.parse(await message)).toMatchObject({ type: 'update' });
    const closed = new Promise<void>(resolve => ws!.once('close', () => resolve()));
    await fetch(base + '/api/codex/presentations/living-room', { method: 'POST', headers: { authorization: 'Bearer living', 'content-type': 'application/json' }, body: JSON.stringify({ action: 'close', requestId: 'close-live' }) });
    await closed;
    const revoked = connect('https://human4ai.example');
    await expect(new Promise((resolve, reject) => { revoked.once('open', resolve); revoked.once('error', reject); })).rejects.toThrow();
    const reopened = await (await fetch(base + '/api/codex/presentations/living-room', { method: 'POST', headers: { authorization: 'Bearer living', 'content-type': 'application/json' }, body: JSON.stringify({ action: 'open', requestId: 'expiry' }) })).json();
    const secondUrl = new URL(reopened.url);
    const secondTicket = await fetch(base + secondUrl.pathname + secondUrl.search, { redirect: 'manual' });
    const secondCookie = secondTicket.headers.get('set-cookie')!.split(';')[0];
    const expiring = connect('https://human4ai.example', secondCookie);
    await new Promise<void>((resolve, reject) => { expiring.once('open', resolve); expiring.once('error', reject); });
    const expired = new Promise<void>(resolve => expiring.once('close', () => resolve()));
    now += 3600001;
    await expired;
  } finally {
    ws?.terminate();
    await new Promise<void>(resolve => server.close(() => resolve()));
    db.close();
  }
});

it('resolves the number in the viewed agenda and removes it only after the Mac confirms completion', async () => {
  const WebSocket = (await import('ws')).default;
  const db = new Database(':memory:');
  let now = Date.parse("2026-12-13T08:00:00Z");
  const date = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Yekaterinburg' }).format(now);
  const status = createCodexStatus(db, { ...opts, agendaToken: 'agenda' }, () => now);
  const server = express().use(express.json()).use(status.router).listen(0, '127.0.0.1');
  status.attach(server);
  await new Promise<void>(resolve => server.once('listening', resolve));
  const base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  const req = (path: string, key = '', method = 'GET', data?: unknown) => fetch(base + path, {
    method, redirect: 'manual', headers: { authorization: 'Bearer ' + key, 'content-type': 'application/json' },
    body: data === undefined ? undefined : JSON.stringify(data),
  });
  const target = '/api/codex/presentations/living-room';
  const queue = '/api/daily-agenda/reminders/completions';
  const reminders = [
    { id: 'mac-reminder-b', title: 'Second reminder', dueDate: date, dueAt: now, overdue: false },
    { id: 'mac-reminder-a', title: 'First reminder', dueDate: date, dueAt: now - 1, overdue: false },
  ];
  let socket: InstanceType<typeof WebSocket> | undefined;
  try {
    expect((await req('/api/daily-agenda/snapshot', 'agenda', 'PUT', { collectedAt: now, date, events: [], reminders })).status).toBe(204);
    const opened = await (await req(target + '/daily-agenda', 'living', 'POST')).json();
    const complete = (number: number, presentationId = opened.presentationId, key = 'living') =>
      req(target + '/daily-agenda/reminders/' + number + '/complete', key, 'POST', { presentationId });
    expect((await complete(1)).status).toBe(409);
    const command = await (await req(target + '/station-command', 'living')).json();
    expect(command.kind).toBe('daily-agenda');
    const poll = (station = target, key = 'living', signals = true) =>
      req(station + '/station-command?after=' + (station === target ? command.revision : 'reset') +
        (signals ? '&signals=1' : ''), key);
    const ticket = new URL(command.url);
    const cookie = (await req(ticket.pathname + ticket.search)).headers.get('set-cookie')!.split(';')[0];
    const dashboard = () => fetch(base + '/dashboard/codex', { headers: { cookie } }).then(response => response.text());
    const html = await dashboard();
    expect(html).toMatch(/data-reminder-number="1".*First reminder/s);
    expect(html).toMatch(/data-reminder-number="2".*Second reminder/s);
    expect(html).not.toContain('mac-reminder-');
    expect((await complete(1)).status).toBe(409);
    expect((await complete(1, 'different')).status).toBe(409);
    expect((await complete(1, opened.presentationId, 'office')).status).toBe(401);
    const connect = () => new WebSocket(base.replace('http:', 'ws:') + '/dashboard/codex/live', { headers: { cookie, origin: opts.publicUrl } });
    const stale = connect();
    const denied = new Promise<number>(resolve => stale.once('close', resolve));
    await new Promise<void>(resolve => stale.once('open', resolve));
    stale.send('ready:old-presentation');
    expect(await denied).toBe(1008);
    expect((await complete(1)).status).toBe(409);
    socket = connect();
    const nextMessage = () => new Promise<unknown>((resolve, reject) => {
      socket!.once('message', data => resolve(JSON.parse(data.toString())));
      socket!.once('error', reject);
    });
    const ready = nextMessage();
    await new Promise<void>(resolve => socket!.once('open', resolve));
    socket.send('ready:' + opened.presentationId);
    expect(await ready).toEqual({ type: 'agenda-reminders', removed: [], macConnected: false });
    expect((await complete(3)).status).toBe(404);
    expect((await complete(1)).status).toBe(202);
    expect((await complete(1)).status).toBe(202);
    expect((await poll()).status).toBe(204);
    expect((await req(queue + '/next', 'living')).status).toBe(401);
    let job = await (await req(queue + '/next', 'agenda')).json();
    expect(job).toMatchObject({ reminderId: 'mac-reminder-a' });
    expect(await (await req(queue + '/next', 'agenda')).json()).toEqual(job);
    expect(await dashboard()).toContain('First reminder');
    expect((await req(queue + '/' + job.id + '/result', 'agenda', 'POST', { status: 'failed' })).status).toBe(204);
    expect(await dashboard()).toContain('First reminder');
    expect((await poll()).status).toBe(204);
    expect((await complete(1)).status).toBe(202);
    job = await (await req(queue + '/next', 'agenda')).json();
    now = job.expiresAt + 1;
    const update = nextMessage();
    expect((await req(queue + '/' + job.id + '/result', 'agenda', 'POST', { status: 'completed' })).status).toBe(204);
    expect(await update).toEqual({ type: 'agenda-reminders', removed: [1], macConnected: false });
    expect((await poll('/api/codex/presentations/office', 'office')).status).toBe(204);
    expect((await poll(target, 'living', false)).status).toBe(204);
    const signal = await poll();
    expect(signal.status).toBe(200);
    expect(await signal.json()).toEqual({ signal: 'reminder-completed' });
    expect((await poll()).status).toBe(204);
    expect((await req(queue + '/' + job.id + '/result', 'agenda', 'POST', { status: 'completed' })).status).toBe(204);
    expect((await req(queue + '/next', 'agenda')).status).toBe(204);
    expect((await poll()).status).toBe(204);
    expect(await dashboard()).not.toContain('First reminder');
    expect(await dashboard()).toMatch(/data-reminder-number="2".*Second reminder/s);
    expect((await complete(1)).status).toBe(204);
    const closed = new Promise<void>(resolve => socket!.once('close', () => resolve()));
    socket.close();
    await closed;
    expect((await complete(2)).status).toBe(409);
  } finally {
    socket?.terminate();
    status.close();
    await new Promise<void>(resolve => server.close(() => resolve()));
    db.close();
  }
});

it('reads connection status and refreshes the agenda over the authenticated Mac socket', async () => {
  const WebSocket = (await import('ws')).default;
  const db = new Database(':memory:');
  let now = Date.parse('2026-12-13T08:00:00Z');
  const status = createCodexStatus(db, { ...opts, agendaToken: 'agenda', readCalendar: async () => [] }, () => now);
  const server = express().use(express.json()).use(status.router).listen(0, '127.0.0.1');
  status.attach(server);
  await new Promise<void>(resolve => server.once('listening', resolve));
  const base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  const request = (path: string, key = '', method = 'GET', body?: unknown, headers = {}) => fetch(base + path, {
    method, redirect: 'manual', headers: { authorization: 'Bearer ' + key, 'content-type': 'application/json', ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const start = () => request('/api/codex/presentations/living-room/daily-agenda', 'living', 'POST');
  const snapshot = (title: string, refresh?: string) => request('/api/daily-agenda/snapshot', 'agenda', 'PUT', {
    collectedAt: now, date: '2026-12-13', events: [], reminders: [{ title, dueAt: null, overdue: false }],
  }, refresh ? { 'x-daily-agenda-refresh': refresh } : {});
  const live = '/api/daily-agenda/live';
  const connect = (key: string) => new WebSocket(base.replace('http:', 'ws:') + live, {
    headers: { Authorization: 'Bearer ' + key },
  });
  const dashboard = async () => {
    const cmd = await (await request('/api/codex/presentations/living-room/station-command', 'living')).json();
    const ticket = new URL(cmd.url);
    const redirect = await request(ticket.pathname + ticket.search);
    return request('/dashboard/codex', '', 'GET', undefined, { cookie: redirect.headers.get('set-cookie')!.split(';')[0] });
  };
  let mac: InstanceType<typeof WebSocket> | undefined;
  try {
    expect((await request(live, 'living')).status).toBe(401);
    expect(await (await request(live, 'reader')).json()).toEqual({ connected: false });
    const rejected = connect('living');
    await expect(new Promise((resolve, reject) => {
      rejected.once('open', resolve);
      rejected.once('error', reject);
    })).rejects.toThrow();
    expect((await snapshot('Cached reminder')).status).toBe(204);
    expect((await start()).status).toBe(200);
    expect(await (await dashboard()).text()).toContain('Cached reminder');
    mac = connect('agenda');
    await new Promise<void>((resolve, reject) => { mac!.once('open', resolve); mac!.once('error', reject); });
    expect(await (await request(live, 'reader')).json()).toEqual({ connected: true });
    const command = new Promise<{ refresh: string }>(resolve => mac!.once('message', data => resolve(JSON.parse(data.toString()))));
    let prepared = false;
    const preparing = start().then(response => { prepared = true; return response; });
    const { refresh } = await command;
    expect(refresh).toMatch(/^[a-f0-9]{64}$/);
    expect((await snapshot('Unchanged timestamp', refresh)).status).toBe(204);
    expect(prepared).toBe(false);
    now += 1;
    expect((await snapshot('Fresh reminder', refresh)).status).toBe(204);
    expect((await preparing).status).toBe(200);
    expect(await (await dashboard()).text()).toContain('Fresh reminder');
    const secondCommand = new Promise<void>(resolve => mac!.once('message', () => resolve()));
    const interrupted = start();
    await secondCommand;
    const closed = new Promise<void>(resolve => mac!.once('close', () => resolve()));
    mac.close();
    await closed;
    expect((await interrupted).status).toBe(200);
    expect(await (await request(live, 'reader')).json()).toEqual({ connected: false });
    expect(await (await dashboard()).text()).toContain('Fresh reminder');
    mac = connect('agenda');
    await new Promise<void>((resolve, reject) => { mac!.once('open', resolve); mac!.once('error', reject); });
    const waiting = start();
    expect((await waiting).status).toBe(200);
    expect(await (await dashboard()).text()).toContain('Fresh reminder');
  } finally {
    mac?.terminate();
    status.close();
    await new Promise<void>(resolve => server.close(() => resolve()));
    db.close();
  }
}, 8500);

it('shows a draft reminder until an authenticated Mac confirms creation', async () => {
  const WebSocket = (await import('ws')).default;
  const db = new Database(':memory:');
  const now = Date.parse('2026-12-13T08:00:00Z');
  const date = '2026-12-13';
  const status = createCodexStatus(db, { ...opts, agendaToken: 'agenda' }, () => now);
  const server = express().use(express.json()).use(status.router).listen(0, '127.0.0.1');
  status.attach(server);
  await new Promise<void>(resolve => server.once('listening', resolve));
  const base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  const req = (path: string, key = '', method = 'GET', data?: unknown, cookie?: string) => fetch(base + path, {
    method, redirect: 'manual', headers: { authorization: 'Bearer ' + key, 'content-type': 'application/json',
      ...(cookie ? { cookie } : {}) },
    body: data === undefined ? undefined : JSON.stringify(data),
  });
  const target = '/api/codex/presentations/living-room';
  const queue = '/api/daily-agenda/reminders/creations';
  const create = (requestId: string, utterance: string, key = 'living') =>
    req(target + '/daily-agenda/reminders', key, 'POST', { requestId, utterance });
  let socket: InstanceType<typeof WebSocket> | undefined;
  try {
    const reminder = { id: 'test-existing', title: 'Прочитать книгу', dueDate: date, dueAt: now + 5000, overdue: false };
    expect((await req('/api/daily-agenda/snapshot', 'agenda', 'PUT', { collectedAt: now, date, events: [], reminders: [reminder] })).status).toBe(204);
    const opened = await (await req(target + '/daily-agenda', 'living', 'POST')).json();
    const command = await (await req(target + '/station-command', 'living')).json();
    const ticket = new URL(command.url);
    const cookie = (await req(ticket.pathname + ticket.search)).headers.get('set-cookie')!.split(';')[0];
    const dashboard = () => req('/dashboard/codex', '', 'GET', undefined, cookie).then(response => response.text());
    socket = new WebSocket(base.replace('http:', 'ws:') + '/dashboard/codex/live', { headers: { cookie, origin: opts.publicUrl } });
    const nextMessage = () => new Promise<any>(resolve => socket!.once('message', data => resolve(JSON.parse(data.toString()))));
    const ready = nextMessage();
    await new Promise<void>(resolve => socket!.once('open', resolve));
    socket.send('ready:' + opened.presentationId);
    expect(await ready).toMatchObject({ removed: [] });

    const requestId = '08618b37-3a9e-4d14-90e4-91d80b17595e';
    const title = 'Купить чай <зелёный>';
    const utterance = 'в 16:00 ' + title;
    expect((await create(requestId, utterance, 'office')).status).toBe(401);
    expect((await create(requestId, '31 февраля ' + title)).status).toBe(422);
    const pending = nextMessage();
    expect((await create(requestId, utterance)).status).toBe(202);
    expect(await pending).toMatchObject({ drafts: [{ kind: 'reminder', title, state: 'pending' }] });
    expect((await create(requestId, utterance)).status).toBe(202);
    expect((await create(requestId, 'в 16:00 Купить кофе')).status).toBe(409);
    expect((await req(queue + '/next', 'living')).status).toBe(401);
    const job = await (await req(queue + '/next', 'agenda')).json();
    expect(job).toMatchObject({ title, dueDate: date, dueAt: now + 3 * 3600000 });
    expect(await dashboard()).toContain('Купить чай &lt;зелёный&gt;');
    const reminderResult = { id: 'test-created', title, dueDate: job.dueDate, dueAt: job.dueAt, overdue: false };
    const result = (key: string, reminder: unknown) => req(queue + '/' + job.id + '/result', key, 'POST', { status: 'created', reminder });
    expect((await result('living', reminderResult)).status).toBe(401);
    expect((await result('agenda', { ...reminderResult, title: 'Несовпадающее название' })).status).toBe(400);
    const update = nextMessage();
    expect((await result('agenda', reminderResult)).status).toBe(204);
    const confirmed = await update;
    expect(confirmed).toMatchObject({ type: 'agenda-reminders', added: [{ number: 2, title, section: 'today' }] });
    expect(confirmed).not.toHaveProperty('drafts');
    expect((await result('agenda', reminderResult)).status).toBe(204);
    expect((await req(queue + '/next', 'agenda')).status).toBe(204);
    const html = await dashboard();
    expect(html).toMatch(/data-reminder-number="1"[^>]*>.*Прочитать книгу/s);
    expect(html).toMatch(/data-reminder-number="2"[^>]*>.*Купить чай &lt;зелёный&gt;/s);
    expect(html).not.toContain('test-created');
    expect((await req(target + '/daily-agenda/reminders/2/complete', 'living', 'POST', opened)).status).toBe(202);

    const futureId = '08618b37-3a9e-4d14-90e4-91d80b17595f';
    expect((await create(futureId, 'завтра Купить хлеб')).status).toBe(202);
    const future = await (await req(queue + '/next', 'agenda')).json();
    expect(future).toMatchObject({ title: 'Купить хлеб', dueDate: '2026-12-14', dueAt: null });
    const futureUpdate = nextMessage();
    expect((await req(queue + '/' + future.id + '/result', 'agenda', 'POST', { status: 'created',
      reminder: { id: 'test-future', title: future.title, dueDate: future.dueDate, dueAt: null, overdue: false },
    })).status).toBe(204);
    expect(await futureUpdate).toMatchObject({ added: [{ number: 2 }, { number: 3, title: 'Купить хлеб', section: 'upcoming' }] });
    expect(await dashboard()).toMatch(/Предстоящие.*14\.12.*Купить хлеб/s);
    expect((await create('08618b37-3a9e-4d14-90e4-91d80b175951', 'завтра Купить фрукты')).status).toBe(202);
    const failed = await (await req(queue + '/next', 'agenda')).json();
    const failedUpdate = nextMessage();
    expect((await req(queue + '/' + failed.id + '/result', 'agenda', 'POST', { status: 'failed' })).status).toBe(204);
    expect(await failedUpdate).toMatchObject({ drafts: [{ title: 'Купить фрукты', state: 'failed' }] });
  } finally {
    socket?.terminate();
    status.close();
    await new Promise<void>(resolve => server.close(() => resolve()));
    db.close();
  }
});

it('adds and deletes calendar events through the authenticated writer and reports the outcome to the requesting station', async () => {
  const db = new Database(':memory:');
  const now = Date.parse('2026-12-13T08:00:00Z');
  const event = { title: 'Встреча', startAt: now + 2 * 3600000, endAt: now + 3 * 3600000, allDay: false };
  const create = jest.fn().mockResolvedValue(event);
  const remove = jest.fn().mockResolvedValueOnce({ status: 'ambiguous' }).mockResolvedValueOnce({ status: 'deleted', event });
  const options = { ...opts, readCalendar: async () => [], calendarWriter: { create, remove } };
  const status = createCodexStatus(db, options, () => now);
  const server = express().use(express.json()).use(status.router).listen(0, '127.0.0.1');
  status.attach(server);
  await new Promise<void>(resolve => server.once('listening', resolve));
  const base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  const req = (path: string, key = '', method = 'GET', data?: unknown, cookie?: string) => fetch(base + path, {
    method, redirect: 'manual', headers: { authorization: 'Bearer ' + key, 'content-type': 'application/json',
      ...(cookie ? { cookie } : {}) },
    body: data === undefined ? undefined : JSON.stringify(data),
  });
  const target = '/api/codex/presentations/living-room';
  const requestId = '08618b37-3a9e-4d14-90e4-91d80b17595e';
  const send = (action: string, utterance: string, id = requestId, key = 'living') =>
    req(target + '/daily-agenda/calendar', key, 'POST', { action, utterance, requestId: id });
  try {
    const opened = await (await req(target + '/daily-agenda', 'living', 'POST')).json();
    const display = await (await req(target + '/station-command', 'living')).json();
    const ticket = new URL(display.url);
    const cookie = (await req(ticket.pathname + ticket.search)).headers.get('set-cookie')!.split(';')[0];
    const dashboard = () => req('/dashboard/codex', '', 'GET', undefined, cookie).then(response => response.text());
    const poll = () => req(target + '/station-command?signals=1&after=' + opened.presentationId, 'living');
    expect((await send('create', 'в 15:00 Встреча', requestId, 'office')).status).toBe(401);
    expect((await send('create', 'завтра Встреча', '08618b37-3a9e-4d14-90e4-91d80b175951')).status).toBe(202);
    expect(await (await poll()).json()).toMatchObject({ signal: 'calendar-feedback', speechText: 'Назовите время и название события.' });
    expect((await send('create', 'в 15:00 Встреча')).status).toBe(202);
    expect((await send('create', 'в 15:00 Встреча')).status).toBe(202);
    expect(create).toHaveBeenCalledTimes(1);
    expect(create).toHaveBeenCalledWith(expect.objectContaining({ title: event.title, startAt: event.startAt, endAt: event.endAt }));
    expect(await dashboard()).toContain('Встреча');
    expect(await (await poll()).json()).toMatchObject({ signal: 'calendar-feedback', speechText: 'Событие добавлено в календарь.' });
    expect((await poll()).status).toBe(204);
    expect((await send('delete', 'Встреча', '08618b37-3a9e-4d14-90e4-91d80b17595f')).status).toBe(202);
    expect(remove).toHaveBeenCalledWith(expect.objectContaining({ title: 'Встреча' }));
    expect(await dashboard()).toContain('Встреча');
    expect(await (await poll()).json()).toMatchObject({ signal: 'calendar-feedback', speechText: 'Нашла несколько событий. Уточните дату и время.' });
    expect((await send('delete', 'сегодня в 15:00 Встреча', '08618b37-3a9e-4d14-90e4-91d80b175950')).status).toBe(202);
    expect(remove).toHaveBeenLastCalledWith(expect.objectContaining({ title: 'Встреча', startAt: event.startAt }));
    expect(await dashboard()).not.toContain('Встреча');
    expect(await (await poll()).json()).toMatchObject({ signal: 'calendar-feedback', speechText: 'Событие удалено из календаря.' });
  } finally {
    status.close();
    await new Promise<void>(resolve => server.close(() => resolve()));
    db.close();
  }
});

it('calculates travel for a draft event while calendar creation is still outstanding', async () => {
  const WebSocket = (await import('ws')).default;
  const db = new Database(':memory:');
  const now = Date.parse('2026-12-13T08:00:00Z');
  const origin = { name: 'Квартира', latitude: 56.7, longitude: 60.5 };
  const place = { name: 'площадь 1905 года', latitude: 56.8, longitude: 60.6 };
  const routes = [{ mode: 'walking' as const, distanceMeters: 2300, durationSeconds: 1800 }];
  let finishRoute!: (value: typeof routes) => void;
  const routeResult = new Promise<typeof routes>(resolve => { finishRoute = resolve; });
  const maps = { resolve: jest.fn().mockResolvedValue(place), routes: jest.fn().mockReturnValue(routeResult) };
  let finishWrite!: () => void;
  const saving = new Promise<void>(resolve => { finishWrite = resolve; });
  const create = jest.fn().mockImplementation(async ({ title, startAt, endAt, location }) => {
    await saving;
    return { title, startAt, endAt, location, allDay: false };
  });
  const options = { ...opts, readCalendar: async () => [], agendaMaps: maps, agendaOrigin: async () => origin,
    calendarWriter: { create, remove: jest.fn() } };
  const status = createCodexStatus(db, options, () => now);
  const server = express().use(express.json()).use(status.router).listen(0, '127.0.0.1');
  status.attach(server);
  await new Promise<void>(resolve => server.once('listening', resolve));
  const base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  const target = '/api/codex/presentations/living-room';
  const req = (path: string, method = 'GET', data?: unknown, cookie?: string) => fetch(base + path, {
    method, redirect: 'manual', headers: { authorization: 'Bearer living', 'content-type': 'application/json',
      ...(cookie ? { cookie } : {}) },
    body: data === undefined ? undefined : JSON.stringify(data),
  });
  let socket: InstanceType<typeof WebSocket> | undefined;
  try {
    const opened = await (await req(target + '/daily-agenda', 'POST')).json();
    const display = await (await req(target + '/station-command')).json();
    const ticket = new URL(display.url);
    const cookie = (await req(ticket.pathname + ticket.search)).headers.get('set-cookie')!.split(';')[0];
    socket = new WebSocket(base.replace('http:', 'ws:') + '/dashboard/codex/live', { headers: { cookie, origin: opts.publicUrl } });
    const latest: Array<{ drafts?: Array<{ state: string; routes?: unknown[] }>; travel?: unknown; calendarVersion?: number }> = [];
    socket.on('message', value => latest.push(JSON.parse(String(value))));
    await new Promise<void>(resolve => socket!.once('open', resolve));
    socket.send('ready:' + opened.presentationId);
    expect((await req(target + '/daily-agenda/calendar', 'POST', {
      action: 'create', requestId: '08618b37-3a9e-4d14-90e4-91d80b17595e',
      utterance: 'на площади 905 года встречу с друзьями в календарь в 20:00',
    })).status).toBe(202);
    for (let i = 0; i < 10 && !(create.mock.calls.length && maps.routes.mock.calls.length); i++) {
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    expect(latest).toContainEqual(expect.objectContaining({ drafts: [expect.objectContaining({ kind: 'calendar', state: 'pending' })] }));
    expect(create).toHaveBeenCalledWith(expect.objectContaining({ title: 'встречу с друзьями', location: place.name }));
    expect(maps.resolve).toHaveBeenCalledWith('площади 905 года');
    expect(maps.routes).toHaveBeenCalledWith(origin, place);
    finishRoute(routes);
    for (let i = 0; i < 10 && !latest.some(message => message.drafts?.some(draft => draft.routes?.length)); i++) {
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    expect(latest).toContainEqual(expect.objectContaining({ drafts: [expect.objectContaining({ state: 'pending', routes })] }));
    expect(latest.some(message => message.calendarVersion)).toBe(false);
    finishWrite();
    for (let i = 0; i < 10 && !latest.some(message => message.travel); i++) {
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    expect(latest).toContainEqual(expect.objectContaining({
      calendarVersion: 1,
      travel: [{ key: expect.stringMatching(/^[0-9a-f]{64}$/), routes }],
    }));
    expect(maps.routes).toHaveBeenCalledTimes(1);
    const html = await (await req('/dashboard/codex', 'GET', undefined, cookie)).text();
    expect(html).toContain('30 мин');
    expect(html).not.toContain(place.name);
  } finally {
    socket?.terminate();
    status.close();
    await new Promise<void>(resolve => server.close(() => resolve()));
    db.close();
  }
});

it('deletes the numbered calendar event only in the confirmed visible revision of the requesting station', async () => {
  const WebSocket = (await import('ws')).default;
  const db = new Database(':memory:');
  const now = Date.parse('2026-12-13T08:00:00Z');
  const due = { title: 'Встреча', startAt: now + 3600000, endAt: now + 7200000, allDay: false,
    location: 'Гринвич', calendarUid: 'a'.repeat(64) };
  const first = { ...due, startAt: now, endAt: now + 3600000, calendarUid: 'b'.repeat(64) };
  const remove = jest.fn().mockResolvedValue({ status: 'deleted', event: due });
  const options = { ...opts, readCalendar: async () => [first, due], calendarWriter: { create: jest.fn(), remove } };
  const status = createCodexStatus(db, options, () => now);
  const server = express().use(express.json()).use(status.router).listen(0, '127.0.0.1');
  status.attach(server);
  await new Promise<void>(resolve => server.once('listening', resolve));
  const base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  const target = '/api/codex/presentations/living-room';
  const req = (path: string, method = 'GET', data?: unknown, cookie?: string) => fetch(base + path, {
    method, redirect: 'manual', headers: { authorization: 'Bearer living', 'content-type': 'application/json',
      ...(cookie ? { cookie } : {}) },
    body: data === undefined ? undefined : JSON.stringify(data),
  });
  const removeByNumber = (lastDigit: string, utterance: string, presentationId?: string) =>
    req(target + '/daily-agenda/calendar', 'POST', { action: 'delete', utterance, presentationId,
      requestId: '08618b37-3a9e-4d14-90e4-91d80b17595' + lastDigit });
  let socket: InstanceType<typeof WebSocket> | undefined;
  try {
    const opened = await (await req(target + '/daily-agenda', 'POST')).json();
    const poll = () => req(target + '/station-command?signals=1&after=' + opened.presentationId);
    expect((await removeByNumber('a', 'событие 2', opened.presentationId)).status).toBe(202);
    expect(await (await poll()).json()).toMatchObject({ speechText: 'Сначала откройте план дня на этой колонке.' });
    expect(remove).not.toHaveBeenCalled();

    const display = await (await req(target + '/station-command')).json();
    const ticket = new URL(display.url);
    const cookie = (await req(ticket.pathname + ticket.search)).headers.get('set-cookie')!.split(';')[0];
    socket = new WebSocket(base.replace('http:', 'ws:') + '/dashboard/codex/live', { headers: { cookie, origin: opts.publicUrl } });
    const nextMessage = () => new Promise<unknown>(resolve => socket!.once('message', data => resolve(JSON.parse(data.toString()))));
    const ready = nextMessage();
    await new Promise<void>(resolve => socket!.once('open', resolve));
    socket.send('ready:' + opened.presentationId);
    await ready;
    expect((await removeByNumber('b', 'событие 2', 'old')).status).toBe(202);
    expect(await (await poll()).json()).toMatchObject({ speechText: 'Сначала откройте план дня на этой колонке.' });
    expect(remove).not.toHaveBeenCalled();
    expect((await removeByNumber('c', 'событие номер десять', opened.presentationId)).status).toBe(202);
    expect(await (await poll()).json()).toMatchObject({ speechText: 'В открытом плане нет события с таким номером.' });
    expect(remove).not.toHaveBeenCalled();

    const update = nextMessage();
    expect((await removeByNumber('d', 'событие два', opened.presentationId)).status).toBe(202);
    const patch = await update;
    expect(patch).toMatchObject({ removedCalendar: [2] });
    expect(patch).not.toHaveProperty('calendarVersion');
    expect(remove).toHaveBeenCalledTimes(1);
    expect(remove).toHaveBeenCalledWith(expect.objectContaining({ title: 'Встреча', startAt: due.startAt, endAt: due.endAt,
      location: due.location, calendarUid: due.calendarUid }));
    expect(await (await poll()).json()).toMatchObject({ speechText: 'Событие удалено из календаря.' });
    const dashboard = await req('/dashboard/codex', 'GET', undefined, cookie);
    expect(dashboard.headers.get('content-security-policy')).toContain("font-src 'self'");
    const html = await dashboard.text();
    expect(html).toContain('Событие календаря номер 1');
    expect(html).not.toContain('Событие календаря номер 2');
    expect(html).not.toContain(due.calendarUid);
  } finally {
    socket?.terminate();
    status.close();
    await new Promise<void>(resolve => server.close(() => resolve()));
    db.close();
  }
});
