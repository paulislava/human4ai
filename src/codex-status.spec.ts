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
  const status = createCodexStatus(db, opts, async () => {}, () => now);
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
    ] };
    expect((await request('/api/codex/snapshots/mac', 'desktop-collector', 'PUT', snapshot)).status).toBe(401);
    expect((await request('/api/codex/snapshots/mac', 'mac-collector', 'PUT', snapshot)).status).toBe(204);
    expect((await request('/api/codex/status', 'mac-collector')).status).toBe(401);
    const report = await (await request('/api/codex/status', 'reader')).json();
    expect(report.sessions).toHaveLength(1);
    const open = await (await request('/api/codex/presentations/living-room', 'living', 'POST', { action: 'open', requestId: 'test-open' })).json();
    const localUrl = new URL(open.url);
    const redirect = await fetch(base + localUrl.pathname + localUrl.search, { redirect: 'manual' });
    expect(redirect.status).toBe(303);
    expect((await fetch(base + localUrl.pathname + localUrl.search, { redirect: 'manual' })).status).toBe(401);
    const cookie = redirect.headers.get('set-cookie')!.split(';')[0];
    const page = await fetch(base + '/dashboard/codex', { headers: { cookie } });
    expect(await page.text()).toContain('&lt;script&gt;');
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
  }, async () => {}, Date.now, enrollment);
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
    const open = new URL(cmd.url);
    const ticket = await fetch(base + open.pathname + open.search, { redirect: 'manual' });
    const cookie = ticket.headers.get('set-cookie')!.split(';')[0];
    const dashboard = await request('/dashboard/codex', '', 'GET', undefined, { cookie });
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
