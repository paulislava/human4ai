import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { Server, IncomingMessage } from 'node:http';
import WebSocket, { WebSocketServer } from 'ws';
import Database from 'better-sqlite3';
import { Request, Response, Router, urlencoded } from 'express';
import { PlanQueue } from './codex-plan';
import { agendaExpiresAt, AgendaAddition, AgendaCalendarUpdate, AgendaDraft, AgendaDraftInput, AgendaEvent, AgendaReminder, DailyAgenda, parseAgendaReminder,
  ReminderReference, sameReminder, TravelPatch } from './daily-agenda';
import { agendaDayStart, parseCalendarCreationUtterance, parseCalendarEventNumber, parseReminderUtterance, ReminderSchedule } from './reminder-utterance';
import type { ICloudCalendarWriter } from './icloud-calendar';
import type { AgendaMaps, AgendaPlace, AgendaRoute } from './agenda-maps';
import { resolveCalendarPlace } from './agenda-travel';

const hour = 3600000;
const day = 24 * hour;
const agendaRefreshHeader = 'X-Daily-Agenda-Refresh';
const agendaRefreshWait = 4500;
const agendaHeartbeatInterval = 10000;
const reminderStartWindow = 2 * 60000;
const reminderResultGrace = 15 * 60000;
const labels: Record<string, string> = {
  complete: 'Цель выполнена', completed: 'Ход завершён', active: 'Цель активна',
  in_progress: 'Ход в работе', paused: 'Приостановлена', blocked: 'Заблокирована',
  interrupted: 'Прервана', failed: 'Ошибка', usage_limited: 'Лимит использования',
  budget_limited: 'Лимит бюджета', unknown: 'Статус неизвестен',
};
const reasons: Record<string, string> = {
  usage_limit: 'лимит использования', context_window: 'лимит контекста',
  server_error: 'ошибка сервера', connection_error: 'ошибка соединения',
  policy: 'ограничение политики', interrupted: 'прерывание',
  error: 'ошибка', budget_limit: 'лимит бюджета', paused: 'пауза', blocked: 'блокировка',
};

type Source = 'mac' | 'desktop';
type Session = {
  id: string; title: string; profile: string; project?: string; lastActivityAt: number;
  goalStatus?: string; goalDurationSeconds?: number; turnStatus?: string;
  turnDurationSeconds?: number; stopReason?: string;
};
type Screen = { token: string; station: string; deviceName?: string; room?: string; approvalName?: string };
type Enrollment = {
  display(target: string, screen: Screen): Promise<string>;
  approval(target: string, screen: Screen, revision: string): void;
  retireApproval(target: string, revision: string): void;
};
type Options = {
  publicUrl: string;
  readToken: string;
  planToken?: string;
  executionToken?: string;
  agendaToken?: string;
  readCalendar?: (at: Date) => Promise<AgendaEvent[]>;
  calendarWriter?: ICloudCalendarWriter;
  agendaMaps?: AgendaMaps;
  agendaOrigin?: () => Promise<AgendaPlace | undefined>;
  sources: Record<Source, string>;
  targets: Record<string, Screen>;
};
type Draft = { title: string; html: string; plan: string; sessionId: string; profile: string; expires: number };
type Presentation = {
  id: string; action: 'open' | 'close'; expires: number;
  dailyAgenda?: { numbers: Map<number, ReminderReference>; removed: Set<number>;
    added: AgendaAddition[]; nextNumber: number; calendarVersion: number; removedCalendar: Set<number>;
    travel: Map<string, TravelPatch>; pendingTravel: Set<string>;
    locations: () => string[];
    displayDraft: (input: AgendaDraftInput) => AgendaDraft;
    calendarEvent: (number: number) => AgendaEvent | undefined;
    setTravel: (location: string, routes: readonly AgendaRoute[]) => TravelPatch[];
    updateCalendar: (action: 'create' | 'delete', event: AgendaEvent) => AgendaCalendarUpdate | undefined;
    reminderAddition: (reminder: AgendaReminder & { dueDate: string }, number: number) => AgendaAddition;
    renderLive: (nonce: string, revision: string, removed: ReadonlySet<number>, added: readonly AgendaAddition[],
      drafts: readonly AgendaDraft[]) => string };
  speech?: ({ speechText: string } | { speechChunks: string[] }) & { speechExpiresAt: string };
  plan?: { title: string; html: string; text: string; viewed: boolean; approved: boolean };
};
type CompletionResult = 'completed' | 'not_found' | 'failed';
type ReminderJob = {
  id: string; target: string; reminder: ReminderReference; expires: number; delivered: boolean;
  result?: CompletionResult; soundUntil?: number;
};
type ReminderCreationJob = ReminderSchedule & {
  id: string; target: string; requestKey: string; utterance: string; expiresAt: number; delivered: boolean;
  result?: 'created' | 'failed'; feedback?: string;
};
type ActiveAgendaDraft = AgendaDraftInput & { expiresAt: number };
type CalendarRequest = {
  utterance: string; action: 'create' | 'delete'; target: string; presentationId?: string; expiresAt: number; feedback?: string;
};
const token = () => randomBytes(32).toString('hex');
const validVoiceRequestId = (id: unknown): id is string =>
  typeof id === 'string' && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id);
const digest = (value: string) => createHash('sha256').update(value).digest();
function authorized(req: Request, secret?: string): boolean {
  return matchesBearer(req.header('authorization'), secret);
}
function matchesBearer(authorization: string | undefined, secret?: string): boolean {
  const match = /^Bearer (\S+)$/i.exec(authorization ?? '');
  return Boolean(secret && match && timingSafeEqual(digest(match[1]), digest(secret)));
}
function safeText(value: unknown, limit: number): string | undefined {
  if (typeof value !== 'string') return undefined;
  return value.replace(/[\x00-\x1f\x7f]/g, ' ').trim().slice(0, limit) || undefined;
}
function statusValue(value: unknown): string | undefined {
  return typeof value === 'string' && Object.hasOwn(labels, value) ? value : undefined;
}
function durationValue(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}
function sanitize(input: unknown, asOf: number): Session | undefined {
  if (!input || typeof input !== 'object') return;
  const row = input as Record<string, unknown>;
  const id = safeText(row.id, 128);
  const profile = safeText(row.profile, 48);
  const activity = durationValue(row.lastActivityAt);
  if (!id || !profile || activity === undefined || activity > asOf + 300000 || activity < asOf - day) return;
  return {
    id, profile, lastActivityAt: activity,
    title: safeText(row.title, 160) ?? 'Сессия без названия', project: safeText(row.project, 80),
    goalStatus: statusValue(row.goalStatus), turnStatus: statusValue(row.turnStatus),
    goalDurationSeconds: durationValue(row.goalDurationSeconds),
    turnDurationSeconds: durationValue(row.turnDurationSeconds),
    stopReason: typeof row.stopReason === 'string' && Object.hasOwn(reasons, row.stopReason) ? row.stopReason : undefined,
  };
}
function state(row: Session) {
  return row.goalStatus ?? row.turnStatus ?? 'unknown';
}
function isProblem(row: Session) {
  return ['paused', 'blocked', 'interrupted', 'failed', 'usage_limited', 'budget_limited'].includes(state(row));
}
function duration(seconds: number) {
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor(seconds % 3600 / 60);
  return hours > 0 ? `${hours} ч ${minutes} мин` : minutes > 0 ? `${minutes} мин` : `${seconds} с`;
}

function knownGoal(row: Session) {
  return row.goalStatus && row.goalStatus !== 'unknown' ? row.goalStatus : undefined;
}

function goalTime(row: Session) {
  return knownGoal(row) && row.goalDurationSeconds !== undefined ? duration(row.goalDurationSeconds) : undefined;
}

export function codexStatusOptions(env: NodeJS.ProcessEnv, publicUrl: string): Options | undefined {
  const readToken = env.CODEX_STATUS_READ_TOKEN ?? '';
  if (!readToken) return;
  const sources = { mac: env.CODEX_STATUS_MAC_TOKEN ?? '', desktop: env.CODEX_STATUS_DESKTOP_TOKEN ?? '' };
  const targets: Options['targets'] = {};
  for (const [target, prefix] of [['living-room', 'LIVING'], ['office', 'OFFICE']]) {
    const token = env[`CODEX_STATUS_${prefix}_TOKEN`];
    const station = env[`CODEX_STATUS_${prefix}_STATION`];
    if (token && station) targets[target] = {
      token, station,
      deviceName: safeText(env[`CODEX_STATUS_${prefix}_DEVICE_NAME`], 80),
      room: safeText(env[`CODEX_STATUS_${prefix}_ROOM`], 80),
      approvalName: safeText(env[`CODEX_STATUS_${prefix}_APPROVAL_NAME`], 80),
    };
  }
  const planToken = env.CODEX_PLAN_MCP_TOKEN || undefined;
  const executionToken = env.CODEX_PLAN_EXECUTION_TOKEN || undefined;
  if (Boolean(planToken) !== Boolean(executionToken)) throw new Error('Incomplete Codex plan configuration');
  const agendaToken = env.DAILY_AGENDA_INGEST_TOKEN || undefined;
  const keys = [readToken, planToken ?? '', executionToken ?? '', agendaToken ?? '', ...Object.values(sources), ...Object.values(targets).map(target => target.token)].filter(Boolean);
  if (!publicUrl.startsWith('https://') || keys.some(key => !/^\S{32,}$/.test(key)) || new Set(keys).size !== keys.length) {
    throw new Error('Invalid Codex status configuration');
  }
  return { publicUrl, readToken, planToken, executionToken, agendaToken, sources, targets };
}

export function createCodexStatus(
  db: Database.Database,
  options: Options,
  now = Date.now,
  enrollment?: Enrollment,
) {
  const router = Router();
  const plans = new PlanQueue(db, now);
  const agenda = new DailyAgenda(now, db, options.agendaToken);
  db.exec(`CREATE TABLE IF NOT EXISTS codex_status_snapshots (
    source TEXT PRIMARY KEY, collected_at INTEGER NOT NULL, sessions TEXT NOT NULL
  )`);
  const prune = db.prepare('DELETE FROM codex_status_snapshots WHERE collected_at <= ?');
  prune.run(now() - day);
  const presentations = new Map<string, Presentation>();
  const reminderJobs = new Map<string, ReminderJob>();
  const reminderCreations = new Map<string, ReminderCreationJob>();
  const calendarRequests = new Map<string, CalendarRequest>();
  const agendaDrafts = new Map<string, ActiveAgendaDraft>();
  const agendaLive = new WebSocketServer({ noServer: true, maxPayload: 1024 });
  let agendaClient: { socket: WebSocket; alive: boolean } | undefined;
  let agendaRefresh: { id: string; ready: Promise<void>; finish: () => void } | undefined;
  const agendaConnected = () => agendaClient?.socket.readyState === WebSocket.OPEN;
  function refreshAgenda() {
    if (!agendaConnected()) return;
    if (!agendaRefresh) {
      const id = token();
      let finish!: () => void;
      const ready = new Promise<void>(resolve => {
        const timer = setTimeout(() => finish(), agendaRefreshWait);
        finish = () => {
          clearTimeout(timer);
          agendaRefresh = undefined;
          resolve();
        };
      });
      agendaRefresh = { id, ready, finish };
      agendaClient!.socket.send(JSON.stringify({ refresh: id }));
    }
    return agendaRefresh.ready;
  }
  const requests = new Map<string, { at: number; action: string; result: object }>();
  const tickets = new Map<string, { target: string; id: string; expires: number }>();
  const cookies = new Map<string, { target: string; id: string; expires: number }>();
  const live = new WebSocketServer({ noServer: true, maxPayload: 1024 });
  const liveSessions = new Map<WebSocket, { cookie: string; version: string; ready: boolean }>();
  const publicOrigin = new URL(options.publicUrl);
  const revisions = new Map<string, string>();
  let staged: Draft | undefined;
  let stagedPresentation: { target: string; id: string } | undefined;
  if (enrollment) {
    for (const { id, target } of plans.outstandingSwitches()) {
      enrollment.retireApproval(target, id);
      plans.detachApproval(id);
      plans.retire(id);
    }
  }
  function removeApproval(target: string, id: string) {
    if (!enrollment) return;
    enrollment.retireApproval(target, id);
    plans.detachApproval(id);
  }
  function retirePlan(target: string) {
    const previous = presentations.get(target);
    if (previous?.plan) {
      plans.retire(previous.id);
      removeApproval(target, previous.id);
      delete previous.plan;
    }
  }
  const retention = setInterval(() => {
    if (!db.open) { clearInterval(retention); return; }
    prune.run(now() - day);
    agenda.prune();
    pruneReminderJobs();
    if (staged && staged.expires <= now()) staged = undefined;
    for (const [target, item] of presentations) {
      if (item.expires <= now()) retirePlan(target);
    }
  }, 60000);
  retention.unref();
  const getReport = () => {
    const time = now();
    prune.run(time - day);
    const rows = db.prepare('SELECT * FROM codex_status_snapshots').all() as
      { source: Source; collected_at: number; sessions: string }[];
    const found = new Map<string, Session & { source: Source }>();
    for (const row of rows) {
      for (const item of JSON.parse(row.sessions) as Session[]) {
        if (item.lastActivityAt <= time - day) continue;
        const previous = found.get(item.id);
        if (!previous || previous.lastActivityAt < item.lastActivityAt) found.set(item.id, { ...item, source: row.source });
      }
    }
    const sessions = [...found.values()].sort((a, b) => b.lastActivityAt - a.lastActivityAt || a.id.localeCompare(b.id));
    return {
      from: time - day, to: time, sessions,
      sources: (Object.keys(options.sources) as Source[]).filter(source => options.sources[source]).map(source => {
        const collectedAt = rows.find(row => row.source === source)?.collected_at ?? null;
        return { source, collectedAt, stale: collectedAt === null || collectedAt < time - 5 * hour };
      }),
      counts: {
        completed: sessions.filter(row => row.goalStatus === 'complete').length,
        active: sessions.filter(row => ['active', 'in_progress'].includes(state(row))).length,
        stopped: sessions.filter(isProblem).length,
      },
    };
  };

  router.use(['/api/codex', '/dashboard/codex', '/mcp/codex-status', '/mcp/plans', '/api/daily-agenda'], (_req, res, next) => {
    res.set({ 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff' });
    next();
  });

  router.put('/api/codex/snapshots/:source', (req, res) => {
    const source = req.params.source;
    if ((source !== 'mac' && source !== 'desktop') || !authorized(req, options.sources[source])) {
      return res.status(401).json({ error: 'unauthorized' });
    }
    const data = req.body;
    const collectedAt = durationValue(data?.collectedAt);
    if (collectedAt === undefined || collectedAt <= now() - day || collectedAt > now() + 300000 ||
        !Array.isArray(data?.sessions) || data.sessions.length > 1000) {
      return res.status(400).json({ error: 'invalid_snapshot' });
    }
    const sessions = data.sessions.map((row: unknown) => sanitize(row, collectedAt)).filter(Boolean);
    if (sessions.length !== data.sessions.length) return res.status(400).json({ error: 'invalid_session' });
    prune.run(now() - day);
    const result = db.prepare(`INSERT INTO codex_status_snapshots VALUES (?, ?, ?)
      ON CONFLICT(source) DO UPDATE SET collected_at=excluded.collected_at, sessions=excluded.sessions
      WHERE excluded.collected_at > codex_status_snapshots.collected_at`).run(source, collectedAt, JSON.stringify(sessions));
    if (result.changes) broadcast();
    return res.sendStatus(204);
  });

  router.get(['/api/codex/status', '/api/codex/status/:id'], (req, res) => {
    if (!authorized(req, options.readToken)) return res.status(401).json({ error: 'unauthorized' });
    const report = getReport();
    if (!req.params.id) return res.json(report);
    const session = report.sessions.find(row => row.id === req.params.id);
    return session ? res.json(session) : res.status(404).json({ error: 'not_found' });
  });

  function issueTicket(target: string, id: string) {
    for (const [key, item] of tickets) if (item.expires <= now()) tickets.delete(key);
    if (tickets.size >= 128) tickets.delete(tickets.keys().next().value!);
    const key = token();
    tickets.set(key, { target, id, expires: now() + 120000 });
    return `${options.publicUrl}/dashboard/codex/open?ticket=${key}`;
  }

  function statusSpeech() {
    const report = getReport();
    const summary = report.sessions.length
      ? `Сессий: ${report.sessions.length}. Целей выполнено: ${report.counts.completed}. Активных: ${report.counts.active}. Проблемных: ${report.counts.stopped}.`
      : 'За последние сутки нет данных об активных сессиях.';
    const sources = report.sources.filter(source => source.stale).map(source =>
      source.collectedAt === null ? `Данные ${sourceLabel(source.source)} недоступны.` :
        `Данные ${sourceLabel(source.source)} за ${formatTime(source.collectedAt)}.`);
    const sessions = report.sessions.slice(0, 6).map(row => {
      const elapsed = goalTime(row);
      return `${row.title.slice(0, 75)}. ${labels[state(row)]}.` +
        (elapsed ? ` Длительность: ${elapsed}.` : '') +
        (isProblem(row) ? ` Причина: ${reasons[row.stopReason ?? ''] ?? 'не указана'}.` : '');
    });
    return ['Статус Кодекса за последние сутки.', summary, ...sources, ...sessions].join(' ').slice(0, 1200);
  }

  router.post('/api/codex/presentations/:target', (req, res) => {
    const target = req.params.target;
    const config = Object.hasOwn(options.targets, target) ? options.targets[target] : undefined;
    if (!config || !authorized(req, config.token)) return res.status(401).json({ error: 'unauthorized' });
    res.set('Cache-Control', 'no-store');
    const action = req.body?.action;
    const requestId = req.header('idempotency-key') ?? req.body?.requestId;
    if ((action !== 'open' && action !== 'close') || typeof requestId !== 'string' ||
        !/^[a-zA-Z0-9_-]{1,128}$/.test(requestId)) return res.status(400).json({ error: 'invalid_action' });
    const time = now();
    for (const [key, item] of requests) if (item.at + 10 * 60000 < time) requests.delete(key);
    const key = target + ':' + requestId;
    const previous = requests.get(key);
    if (previous) return previous.action === action ? res.json(previous.result) : res.sendStatus(409);
    if (requests.size >= 512) return res.sendStatus(429);
    const id = token();
    retirePlan(target);
    if (action === 'close' && stagedPresentation?.target === target) {
      staged = undefined;
      stagedPresentation = undefined;
    }
    revisions.set(target, id);
    presentations.set(target, { id, action, expires: time + (action === 'open' ? hour : day),
      ...(action === 'open' ? { speech: { speechText: statusSpeech(), speechExpiresAt: new Date(time + 90000).toISOString() } } : {}),
    });
    for (const [key, item] of cookies) if (item.target === target) cookies.delete(key);
    for (const [key, item] of tickets) if (item.target === target) tickets.delete(key);
    const result = { presentationId: id, ...(action === 'open' && target !== 'office' ? { url: issueTicket(target, id) } : {}) };
    requests.set(key, { at: time, action, result });
    return res.json(result);
  });

  router.put('/api/codex/presentations/:target/device', async (req, res) => {
    const target = req.params.target;
    const config = Object.hasOwn(options.targets, target) ? options.targets[target] : undefined;
    if (!config || !authorized(req, config.token)) return res.status(401).json({ error: 'unauthorized' });
    if (!enrollment || !config.deviceName || !config.room) return res.sendStatus(404);
    try {
      return res.json({ deviceId: await enrollment.display(target, config) });
    } catch {
      return res.status(503).json({ error: 'registration_unavailable' });
    }
  });

  router.get('/api/codex/presentations/:target/station-command', (req, res) => {
    const target = req.params.target;
    const config = Object.hasOwn(options.targets, target) ? options.targets[target] : undefined;
    if (!config || !authorized(req, config.token)) return res.status(401).json({ error: 'unauthorized' });
    res.set('Cache-Control', 'no-store');
    if (req.query.signals === '1') {
      const time = now();
      for (const job of reminderJobs.values()) {
        if (job.target === target && job.soundUntil !== undefined && job.soundUntil > time) {
          delete job.soundUntil;
          return res.json({ signal: 'reminder-completed' });
        }
      }
      for (const request of calendarRequests.values()) {
        if (request.target === target && request.feedback && request.expiresAt > time) {
          const speechText = request.feedback;
          delete request.feedback;
          return res.json({ signal: 'calendar-feedback', speechText });
        }
      }
      for (const job of reminderCreations.values()) {
        if (job.target === target && job.feedback && job.expiresAt + reminderResultGrace > time) {
          const speechText = job.feedback;
          delete job.feedback;
          return res.json({ signal: 'calendar-feedback', speechText });
        }
      }
    }
    return pollPresentation(target, target !== 'office', req, res, true);
  });

  router.get('/api/codex/presentations/office/command', (req, res) => {
    if (!authorized(req, options.sources.desktop)) return res.status(401).json({ error: 'unauthorized' });
    return pollPresentation('office', true, req, res);
  });

  function pollPresentation(target: string, includeUrl: boolean, req: Request, res: Response, includeSpeech = false) {
    const item = presentations.get(target);
    if (!item) {
      if (typeof req.query.after !== 'string' || req.query.after === 'reset') return res.sendStatus(204);
      return res.json({ revision: 'reset', action: 'close' });
    }
    const expired = item.expires <= now();
    const revision = expired ? item.id + '-expired' : item.id;
    if (revision === req.query.after || (expired && !req.query.after)) return res.sendStatus(204);
    if (item.action === 'close' || expired) return res.json({ revision, action: 'close' });
    const speech = includeSpeech && item.speech && Date.parse(item.speech.speechExpiresAt) > now() ? item.speech : {};
    return res.json({ revision, action: 'open', ...(includeUrl ? { url: issueTicket(target, item.id) } : {}),
      ...(item.dailyAgenda ? { kind: 'daily-agenda' } : {}), ...speech });
  }

  router.get('/dashboard/codex/open', (req, res) => {
    const key = typeof req.query.ticket === 'string' ? req.query.ticket : '';
    const ticket = tickets.get(key);
    tickets.delete(key);
    if (!ticket || ticket.expires <= now() || revisions.get(ticket.target) !== ticket.id) return res.sendStatus(401);
    for (const [key, item] of cookies) if (item.expires <= now() || revisions.get(item.target) !== item.id) cookies.delete(key);
    if (cookies.size >= 64) cookies.delete(cookies.keys().next().value!);
    const access = token();
    cookies.set(access, { ...ticket, expires: now() + hour });
    res.cookie('codex_dashboard', access, { httpOnly: true, secure: true, sameSite: 'strict', path: '/dashboard/codex', maxAge: hour });
    return res.redirect(303, '/dashboard/codex');
  });

  function browserSession(req: { headers: IncomingMessage['headers'] }) {
    const access = /(?:^|;\s*)codex_dashboard=([0-9a-f]{64})(?:;|$)/.exec(req.headers.cookie ?? '')?.[1];
    const session = cookies.get(access ?? '');
    return session && session.expires > now() && revisions.get(session.target) === session.id ? session : undefined;
  }

  function livePresentation(req: { headers: IncomingMessage['headers'] }) {
    const session = browserSession(req);
    const presentation = session && presentations.get(session.target);
    if (session && presentation?.id === session.id && presentation.action === 'open' &&
        presentation.expires > now() && !presentation.plan) return presentation;
  }
  function agendaIsVisible(presentation: Presentation) {
    return [...liveSessions].some(([socket, session]) => session.ready && socket.readyState === WebSocket.OPEN &&
      livePresentation({ headers: { cookie: session.cookie } }) === presentation);
  }
  function version(report: ReturnType<typeof getReport>) {
    return digest(JSON.stringify({ sources: report.sources, sessions: report.sessions.map(item => item.id) })).toString('hex');
  }
  function agendaMessage(presentation: Presentation) {
    const daily = presentation.dailyAgenda!;
    const drafts = draftsFor(daily);
    return JSON.stringify({ type: 'agenda-reminders', removed: [...daily.removed], macConnected: agendaConnected(),
      ...(daily.removedCalendar.size ? { removedCalendar: [...daily.removedCalendar] } : {}),
      ...(drafts.length ? { drafts } : {}),
      ...(daily.added.length ? { added: daily.added } : {}),
      ...(daily.travel.size ? { travel: [...daily.travel.values()] } : {}),
      ...(daily.calendarVersion ? { calendarVersion: daily.calendarVersion } : {}) });
  }

  function draftsFor(daily: NonNullable<Presentation['dailyAgenda']>) {
    return [...agendaDrafts.values()].map(daily.displayDraft);
  }

  function startDraft(id: string, kind: AgendaDraftInput['kind'], schedule: ReminderSchedule, expiresAt: number) {
    agendaDrafts.set(id, { ...schedule, id, kind, state: 'pending', expiresAt });
    broadcast();
  }

  function failDraft(id: string) {
    const draft = agendaDrafts.get(id);
    if (!draft || draft.state === 'failed') return;
    draft.state = 'failed';
    draft.expiresAt = now() + reminderResultGrace;
  }

  function expireDrafts() {
    const time = now();
    for (const [id, draft] of agendaDrafts) {
      if (draft.expiresAt > time) continue;
      if (draft.state === 'failed') {
        agendaDrafts.delete(id);
      } else {
        failDraft(id);
        const job = reminderCreations.get(id);
        if (job && !job.result) job.feedback = 'Mac не подтвердил сохранение напоминания.';
      }
    }
  }

  async function travelFor(place: AgendaPlace) {
    const from = await options.agendaOrigin?.();
    return from && options.agendaMaps ? options.agendaMaps.routes(from, place) : [];
  }

  function estimateTravel(presentation: Presentation, location: string, place?: AgendaPlace, pending?: Promise<AgendaRoute[]>) {
    const daily = presentation.dailyAgenda;
    const maps = options.agendaMaps;
    if (!daily || !maps || !options.agendaOrigin || daily.travel.has(location) || daily.pendingTravel.has(location)) return;
    daily.pendingTravel.add(location);
    void (async () => {
      const to = place ?? await maps.resolve(location);
      if (!to || presentation.expires <= now()) return;
      const routes = await (pending ?? travelFor(to));
      if (!routes.length || presentation.expires <= now()) return;
      const [patch] = daily.setTravel(location, routes);
      if (!patch?.routes.length) return;
      daily.travel.set(location, patch);
      broadcast();
    })().catch(() => undefined).finally(() => daily.pendingTravel.delete(location));
  }
  function broadcast() {
    expireDrafts();
    let current: string | undefined;
    for (const [socket, session] of liveSessions) {
      const presentation = livePresentation({ headers: { cookie: session.cookie } });
      if (!presentation) {
        socket.close(1008, 'expired');
        continue;
      }
      if (socket.readyState !== WebSocket.OPEN || !session.ready) continue;
      const next = presentation.dailyAgenda ? agendaMessage(presentation) : current ??= version(getReport());
      if (session.version === next) continue;
      session.version = next;
      socket.send(presentation.dailyAgenda ? next : JSON.stringify({ type: 'update', version: next }));
    }
  }
  function trackAgendaClient(socket: WebSocket) {
    const previous = agendaClient;
    const client = { socket, alive: true };
    agendaClient = client;
    previous?.socket.terminate();
    socket.on('close', () => {
      if (agendaClient !== client) return;
      agendaClient = undefined;
      agendaRefresh?.finish();
      broadcast();
    });
    socket.on('pong', () => { client.alive = true; });
    socket.on('message', () => socket.close(1008, 'unexpected message'));
    socket.on('error', () => socket.terminate());
    if (agendaRefresh) socket.send(JSON.stringify({ refresh: agendaRefresh.id }));
    broadcast();
  }

  const agendaHeartbeat = setInterval(() => {
    if (!agendaClient) return;
    if (!agendaClient.alive) agendaClient.socket.terminate();
    else {
      agendaClient.alive = false;
      agendaClient.socket.ping();
    }
  }, agendaHeartbeatInterval);
  agendaHeartbeat.unref();

  function attach(server: Server) {
    server.on('upgrade', (req, socket, head) => {
      if (req.url === '/api/daily-agenda/live') {
        if (matchesBearer(req.headers.authorization, options.agendaToken)) {
          agendaLive.handleUpgrade(req, socket, head, trackAgendaClient);
        } else {
          socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
          socket.destroy();
        }
        return;
      }
      if (req.url !== '/dashboard/codex/live') return;
      const presentation = livePresentation(req);
      if (req.headers.origin !== publicOrigin.origin || !presentation || liveSessions.size >= 64) {
        socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
        socket.destroy();
        return;
      }
      live.handleUpgrade(req, socket, head, ws => {
        const current = presentation.dailyAgenda ? agendaMessage(presentation) : version(getReport());
        const session = { cookie: req.headers.cookie ?? '', version: current, ready: !presentation.dailyAgenda };
        liveSessions.set(ws, session);
        ws.on('close', () => liveSessions.delete(ws));
        ws.on('message', (message, binary) => {
          const daily = presentation.dailyAgenda;
          if (!daily || session.ready || binary || message.toString() !== 'ready:' + presentation.id ||
              livePresentation(req) !== presentation) {
            ws.close(1008, 'unexpected message');
            return;
          }
          session.ready = true;
          session.version = agendaMessage(presentation);
          ws.send(session.version);
        });
        ws.on('error', () => ws.terminate());
        if (!presentation.dailyAgenda) ws.send(JSON.stringify({ type: 'version', version: current }));
      });
    });
    server.once('close', close);
  }
  const liveCheck = setInterval(broadcast, 1000);
  liveCheck.unref();

  function approvePlan(target: string, id: unknown) {
    const item = presentations.get(target);
    if (!item?.plan || item.id !== id || item.expires <= now() || !item.plan.viewed) return false;
    if (item.plan.approved) return true;
    if (!plans.approve(item.id)) return false;
    item.plan.approved = true;
    if (stagedPresentation?.id === item.id) {
      staged = undefined;
      stagedPresentation = undefined;
    }
    removeApproval(target, item.id);
    return true;
  }

  router.post('/api/codex/presentations/:target/approve', (req, res) => {
    const target = req.params.target;
    const screen = Object.hasOwn(options.targets, target) ? options.targets[target] : undefined;
    if (!screen || !authorized(req, screen.token)) return res.sendStatus(401);
    if (req.body?.enabled === false) return res.sendStatus(204);
    return res.sendStatus(approvePlan(target, req.body?.presentationId) ? 204 : 409);
  });

  function closeStagedPresentation() {
    if (!stagedPresentation) return;
    const { target, id } = stagedPresentation;
    stagedPresentation = undefined;
    if (presentations.get(target)?.id !== id) return;
    retirePlan(target);
    const closeRevision = token();
    revisions.set(target, closeRevision);
    presentations.set(target, { id: closeRevision, action: 'close', expires: now() + day });
  }

  function publishPlan(target: string, screen: Screen, draft: Draft) {
    const active = presentations.get(target);
    if (stagedPresentation?.target === target && active?.id === stagedPresentation.id &&
        active.expires > now() && active.plan) return active.id;
    closeStagedPresentation();
    retirePlan(target);
    const revision = token();
    plans.register({ id: revision, sessionId: draft.sessionId, profile: draft.profile, plan: draft.plan });
    try {
      if (screen.approvalName && enrollment) {
        plans.attachApproval(revision, target);
        enrollment.approval(target, screen, revision);
      }
    } catch {
      plans.retire(revision);
      throw new Error('Не удалось зарегистрировать подтверждение плана.');
    }
    revisions.set(target, revision);
    presentations.set(target, { id: revision, action: 'open', expires: draft.expires,
      plan: { title: draft.title, html: draft.html, text: draft.plan, viewed: false, approved: false } });
    stagedPresentation = { target, id: revision };
    return revision;
  }

  router.get('/api/daily-agenda/live', (req, res) => {
    if (!authorized(req, options.readToken) && !authorized(req, options.agendaToken)) return res.sendStatus(401);
    return res.json({ connected: agendaConnected() });
  });

  router.put('/api/daily-agenda/snapshot', (req, res) => {
    if (!authorized(req, options.agendaToken)) return res.sendStatus(401);
    return res.sendStatus(agenda.accept(req.body, () => {
      if (agendaRefresh && req.header(agendaRefreshHeader) === agendaRefresh.id) agendaRefresh.finish();
    }) ? 204 : 400);
  });

  router.post('/api/codex/presentations/:target/daily-agenda', async (req, res) => {
    const target = req.params.target;
    const screen = Object.hasOwn(options.targets, target) ? options.targets[target] : undefined;
    if (!screen || !authorized(req, screen.token)) return res.sendStatus(401);
    const before = revisions.get(target);
    const daily = await agenda.renderForPresentation(options.readCalendar, refreshAgenda());
    if (!daily) return res.status(404).json({ error: 'daily_agenda_unavailable' });
    if (before !== revisions.get(target)) return res.status(409).json({ error: 'presentation_changed' });
    retirePlan(target);
    const revision = token();
    revisions.set(target, revision);
    const time = now();
    const expires = agendaExpiresAt(time);
    const presentation: Presentation = { id: revision, action: 'open', expires,
      dailyAgenda: { numbers: daily.numbers, renderLive: daily.renderLive, reminderAddition: daily.reminderAddition,
        locations: daily.locations, displayDraft: daily.displayDraft, calendarEvent: daily.calendarEvent, setTravel: daily.setTravel,
        travel: new Map(), pendingTravel: new Set(),
        nextNumber: daily.nextNumber, removed: new Set(), added: [], calendarVersion: 0, removedCalendar: new Set(),
        updateCalendar: daily.updateCalendar },
      speech: { speechChunks: daily.speechChunks, speechExpiresAt: new Date(Math.min(expires, time + 90000)).toISOString() } };
    presentations.set(target, presentation);
    for (const location of daily.locations().slice(0, 8)) estimateTravel(presentation, location);
    return res.json({ presentationId: revision });
  });

  function pruneReminderJobs() {
    const time = now();
    for (const [id, job] of reminderJobs) {
      if (Math.max(job.expires + (job.delivered ? reminderResultGrace : 0), job.soundUntil ?? 0) <= time) reminderJobs.delete(id);
    }
  }

  function pruneReminderCreations() {
    const time = now();
    for (const [id, job] of reminderCreations) {
      if (job.expiresAt + reminderResultGrace <= time) reminderCreations.delete(id);
    }
  }

  router.post('/api/codex/presentations/:target/daily-agenda/reminders', (req, res) => {
    const target = req.params.target;
    const screen = Object.hasOwn(options.targets, target) ? options.targets[target] : undefined;
    if (!screen || !authorized(req, screen.token)) return res.sendStatus(401);
    if (!options.agendaToken) return res.sendStatus(503);
    const { requestId, utterance } = req.body ?? {};
    if (!validVoiceRequestId(requestId)) return res.sendStatus(400);
    pruneReminderCreations();
    const requestKey = target + ':' + requestId;
    const prior = [...reminderCreations.values()].find(job => job.requestKey === requestKey);
    if (prior) return res.sendStatus(prior.utterance === utterance ? 202 : 409);
    const schedule = parseReminderUtterance(utterance, now());
    if (!schedule) return res.sendStatus(422);
    if (reminderCreations.size >= 300) return res.sendStatus(429);
    const id = token();
    const expiresAt = now() + reminderStartWindow;
    reminderCreations.set(id, { ...schedule, id, target, requestKey, utterance, expiresAt, delivered: false });
    startDraft(id, 'reminder', schedule, expiresAt);
    return res.sendStatus(202);
  });

  router.get('/api/daily-agenda/reminders/creations/next', (req, res) => {
    if (!authorized(req, options.agendaToken)) return res.sendStatus(401);
    res.set('Cache-Control', 'no-store');
    pruneReminderCreations();
    for (const job of reminderCreations.values()) {
      if (job.result || (!job.delivered && job.expiresAt <= now())) continue;
      job.delivered = true;
      const { id, title, dueDate, dueAt, expiresAt } = job;
      return res.json({ id, title, dueDate, dueAt, expiresAt });
    }
    return res.sendStatus(204);
  });

  router.post('/api/daily-agenda/reminders/creations/:id/result', (req, res) => {
    if (!authorized(req, options.agendaToken)) return res.sendStatus(401);
    const result = req.body?.status;
    if (result !== 'created' && result !== 'failed') return res.sendStatus(400);
    const job = reminderCreations.get(req.params.id);
    if (!job?.delivered || job.expiresAt + reminderResultGrace <= now()) return res.sendStatus(409);
    if (job.result) return res.sendStatus(job.result === result ? 204 : 409);
    if (result === 'created') {
      const reminder = parseAgendaReminder(req.body.reminder);
      if (!reminder?.id || !reminder.dueDate || reminder.title !== job.title || reminder.dueDate !== job.dueDate ||
          reminder.dueAt !== job.dueAt) return res.sendStatus(400);
      agenda.addReminder(reminder);
      agendaDrafts.delete(job.id);
      for (const presentation of presentations.values()) {
        const daily = presentation.dailyAgenda;
        if (!daily || presentation.expires <= now() || daily.nextNumber > 300 ||
            [...daily.numbers.values()].some(reference => reference.reminderId === reminder.id)) continue;
        const number = daily.nextNumber++;
        daily.numbers.set(number, { reminderId: reminder.id, dueDate: reminder.dueDate, dueAt: reminder.dueAt });
        daily.added.push(daily.reminderAddition({ ...reminder, dueDate: reminder.dueDate }, number));
      }
      job.feedback = 'Напоминание добавлено.';
    } else {
      failDraft(job.id);
      job.feedback = 'Не удалось сохранить напоминание.';
    }
    job.result = result;
    broadcast();
    return res.sendStatus(204);
  });

  router.post('/api/codex/presentations/:target/daily-agenda/calendar', (req, res) => {
    const target = req.params.target;
    const screen = Object.hasOwn(options.targets, target) ? options.targets[target] : undefined;
    if (!screen || !authorized(req, screen.token)) return res.sendStatus(401);
    const writer = options.calendarWriter;
    if (!writer) return res.sendStatus(503);
    const { action, requestId, utterance, presentationId } = req.body ?? {};
    if (!validVoiceRequestId(requestId) || (action !== 'create' && action !== 'delete') ||
        (presentationId !== undefined && (typeof presentationId !== 'string' || presentationId.length > 64)) ||
        typeof utterance !== 'string' || !utterance.trim() || utterance.length > 512 ||
        /[\x00-\x1f\x7f]/u.test(utterance)) return res.sendStatus(400);
    const time = now();
    for (const [key, request] of calendarRequests) if (request.expiresAt <= time) calendarRequests.delete(key);
    const requestKey = target + ':' + requestId;
    const prior = calendarRequests.get(requestKey);
    if (prior) return res.sendStatus(prior.action === action && prior.utterance === utterance &&
      prior.presentationId === presentationId ? 202 : 409);
    if (calendarRequests.size >= 300) return res.sendStatus(429);
    const schedule = action === 'create' ? parseCalendarCreationUtterance(utterance, time) :
      parseReminderUtterance(utterance, time, true);
    const title = schedule?.title ?? utterance.trim();
    if (title.length > 192) return res.sendStatus(422);
    const request: CalendarRequest = { utterance, action, target, presentationId, expiresAt: time + reminderResultGrace };
    calendarRequests.set(requestKey, request);
    const draftId = digest(requestKey).toString('hex');
    if (action === 'create') {
      if (!schedule || schedule.dueAt === null) {
        request.feedback = 'Назовите время и название события.';
        return res.sendStatus(202);
      }
      startDraft(draftId, 'calendar', schedule, time + reminderStartWindow);
    }
    const update = (event: AgendaEvent, place?: AgendaPlace, pendingTravel?: Promise<AgendaRoute[]>) => {
      for (const presentation of presentations.values()) {
        const daily = presentation.dailyAgenda;
        if (!daily || presentation.expires <= now()) continue;
        const change = daily.updateCalendar(action, event);
        if (!change) continue;
        if (change.action === 'create') {
          daily.calendarVersion = change.version;
          if (place && event.location) estimateTravel(presentation, event.location, place, pendingTravel);
        } else {
          daily.removedCalendar.add(change.number);
          if (event.location && !daily.locations().includes(event.location)) daily.travel.delete(event.location);
        }
      }
      broadcast();
    };
    void (async () => {
      if (action === 'create') {
        const startAt = schedule!.dueAt!;
        const maps = options.agendaMaps;
        const entry = maps ? await resolveCalendarPlace(title, query => maps.resolve(query)) : { title };
        const draft = agendaDrafts.get(draftId);
        const pendingTravel = entry.place ? travelFor(entry.place).catch(() => []) : undefined;
        if (draft) {
          draft.title = entry.title;
          broadcast();
          void pendingTravel?.then(routes => {
            if (!routes.length || agendaDrafts.get(draftId) !== draft) return;
            draft.routes = routes;
            broadcast();
          });
        }
        const event = await writer.create({ requestId: draftId, title: entry.title, startAt,
          endAt: startAt + hour, ...(entry.place ? { location: entry.place.name } : {}) });
        agendaDrafts.delete(draftId);
        update(event, entry.place, pendingTravel);
        request.feedback = 'Событие добавлено в календарь.';
      } else {
        const number = parseCalendarEventNumber(utterance);
        let selected: AgendaEvent | undefined;
        if (number !== undefined) {
          const presentation = presentations.get(target);
          if (!presentation?.dailyAgenda || presentation.id !== presentationId || !agendaIsVisible(presentation)) {
            request.feedback = 'Сначала откройте план дня на этой колонке.';
            return;
          }
          selected = presentation.dailyAgenda.calendarEvent(number);
          if (!selected) {
            request.feedback = 'В открытом плане нет события с таким номером.';
            return;
          }
        }
        const rangeStart = selected ? agendaDayStart(selected.startAt) : agendaDayStart(time, schedule?.dueDate);
        const result = await writer.remove({ title: selected?.title ?? title, rangeStart,
          rangeEnd: rangeStart + (selected || schedule ? day : 30 * day),
          ...(selected ? { startAt: selected.startAt, endAt: selected.endAt, location: selected.location ?? null,
            ...(selected.calendarUid ? { calendarUid: selected.calendarUid } : {}) }
          : schedule?.dueAt == null ? {} : { startAt: schedule.dueAt }) });
        if (result.status === 'deleted') update(result.event);
        request.feedback = {
          deleted: 'Событие удалено из календаря.',
          ambiguous: 'Нашла несколько событий. Уточните дату и время.',
          not_found: 'Событие в календаре не найдено.',
          protected: 'Это событие нельзя удалить голосом.',
        }[result.status];
      }
    })().catch(() => {
      if (action === 'create') {
        failDraft(draftId);
        broadcast();
      }
      request.feedback = 'Календарь не подтвердил изменение.';
    });
    return res.sendStatus(202);
  });

  router.post('/api/codex/presentations/:target/daily-agenda/reminders/:number/complete', (req, res) => {
    const target = req.params.target;
    const screen = Object.hasOwn(options.targets, target) ? options.targets[target] : undefined;
    if (!screen || !authorized(req, screen.token)) return res.sendStatus(401);
    const presentation = presentations.get(target);
    if (!presentation?.dailyAgenda || presentation.id !== req.body?.presentationId ||
        presentation.expires <= now()) return res.sendStatus(409);
    if (!agendaIsVisible(presentation)) return res.sendStatus(409);
    if (!/^[1-9]\d{0,2}$/.test(req.params.number) || Number(req.params.number) > 300) return res.sendStatus(404);
    const number = Number(req.params.number);
    const reference = presentation.dailyAgenda.numbers.get(number);
    if (!reference) return res.sendStatus(404);
    if (presentation.dailyAgenda.removed.has(number)) return res.sendStatus(204);
    pruneReminderJobs();
    if ([...reminderJobs.values()].some(job => !job.result && sameReminder(job.reminder, reference))) return res.sendStatus(202);
    if (reminderJobs.size >= 300) return res.sendStatus(429);
    const id = token();
    reminderJobs.set(id, { id, target, reminder: reference, delivered: false, expires: now() + reminderStartWindow });
    return res.sendStatus(202);
  });

  router.get('/api/daily-agenda/reminders/completions/next', (req, res) => {
    if (!authorized(req, options.agendaToken)) return res.sendStatus(401);
    pruneReminderJobs();
    for (const job of reminderJobs.values()) {
      if (job.result) continue;
      job.delivered = true;
      return res.json({ id: job.id, ...job.reminder, expiresAt: job.expires });
    }
    return res.sendStatus(204);
  });

  router.post('/api/daily-agenda/reminders/completions/:id/result', (req, res) => {
    if (!authorized(req, options.agendaToken)) return res.sendStatus(401);
    const result = req.body?.status;
    if (result !== 'completed' && result !== 'not_found' && result !== 'failed') return res.sendStatus(400);
    const job = reminderJobs.get(req.params.id);
    if (!job?.delivered || job.expires + reminderResultGrace <= now()) return res.sendStatus(409);
    if (job.result) return res.sendStatus(job.result === result ? 204 : 409);
    if (result === 'completed') {
      agenda.complete(job.reminder);
      job.soundUntil = now() + 30000;
      for (const { dailyAgenda: daily } of presentations.values()) {
        if (!daily) continue;
        for (const [number, reference] of daily.numbers) if (sameReminder(reference, job.reminder)) daily.removed.add(number);
      }
      broadcast();
    }
    job.result = result;
    return res.sendStatus(204);
  });

  router.post('/api/codex/presentations/:source/show-staged-plan', (req, res) => {
    const source = req.params.source;
    const sourceScreen = Object.hasOwn(options.targets, source) ? options.targets[source] : undefined;
    if (!sourceScreen || !authorized(req, sourceScreen.token)) return res.sendStatus(401);
    const target = req.body?.target;
    const screen = typeof target === 'string' && Object.hasOwn(options.targets, target) ? options.targets[target] : undefined;
    if (!screen) return res.sendStatus(400);
    if (!staged || staged.expires <= now()) return res.sendStatus(404);
    try {
      return res.json({ presentationId: publishPlan(target, screen, staged) });
    } catch {
      return res.sendStatus(503);
    }
  });

  router.post('/dashboard/codex/approve', urlencoded({ extended: false, limit: '1kb' }), (req, res) => {
    const session = browserSession(req);
    const origin = req.header('origin');
    if (!session || origin !== new URL(options.publicUrl).origin) return res.sendStatus(403);
    if (!approvePlan(session.target, req.body?.presentationId)) return res.sendStatus(409);
    return res.redirect(303, '/dashboard/codex');
  });

  router.get('/dashboard/codex', (req, res) => {
    const session = browserSession(req);
    if (!session) return res.sendStatus(401);
    const presentation = presentations.get(session.target);
    if (!presentation || presentation.expires <= now()) return res.sendStatus(401);
    res.set('Referrer-Policy', 'same-origin');
    res.set('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; frame-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
    if (presentation.plan) {
      presentation.plan.viewed = true;
      return res.type('html').send(renderPlan(presentation.id, presentation.plan));
    }
    const nonce = randomBytes(16).toString('base64');
    const fonts = presentation.dailyAgenda ? "font-src 'self'; " : '';
    res.set('Content-Security-Policy', `default-src 'none'; style-src 'unsafe-inline'; ${fonts}script-src 'nonce-${nonce}'; connect-src 'self' wss://${publicOrigin.host}; frame-ancestors 'none'; base-uri 'none'; form-action 'self'`);
    if (presentation.dailyAgenda) {
      const daily = presentation.dailyAgenda;
      return res.type('html').send(daily.renderLive(nonce, presentation.id, daily.removed, daily.added, draftsFor(daily)));
    }
    const report = getReport();
    return res.type('html').send(render(report, nonce, version(report)));
  });

  router.get('/api/codex/plans/execution', (req, res) => {
    if (!authorized(req, options.executionToken)) return res.sendStatus(401);
    const after = req.query.after;
    if (after !== undefined && (typeof after !== 'string' || !/^[a-f0-9]{64}$/.test(after))) return res.sendStatus(400);
    const plan = plans.next(after);
    return plan ? res.json(plan) : res.sendStatus(204);
  });
  router.post('/api/codex/plans/execution/:id/claim', (req, res) => {
    if (!authorized(req, options.executionToken)) return res.sendStatus(401);
    return res.sendStatus(plans.claim(req.params.id) ? 204 : 409);
  });
  router.post('/api/codex/plans/execution/:id/result', (req, res) => {
    if (!authorized(req, options.executionToken)) return res.sendStatus(401);
    const status = req.body?.status;
    if (status !== 'completed' && status !== 'failed') return res.sendStatus(400);
    return res.sendStatus(plans.finish(req.params.id, status) ? 204 : 409);
  });

  const planProperties = {
    target: { type: 'string', enum: Object.keys(options.targets) },
    title: { type: 'string', maxLength: 120 },
    html: { type: 'string', maxLength: 65000 },
    plan: { type: 'string', maxLength: 32000 },
    sessionId: { type: 'string', format: 'uuid' },
    profile: { type: 'string', enum: ['codex', 'codex-sokrat'] },
  };
  router.post('/mcp/plans', (req, res) => {
    if (!authorized(req, options.planToken) || req.header('origin')) return res.sendStatus(401);
    const { id, method, params } = req.body ?? {};
    if (id === undefined || id === null) return res.sendStatus(202);
    const reply = (result: object) => res.json({ jsonrpc: '2.0', id, result });
    if (method === 'initialize') return reply({ protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'human4ai-plans', version: '1.0.0' } });
    if (method === 'ping') return reply({});
    if (method === 'tools/list') {
      const { target: _target, ...draftProperties } = planProperties;
      return reply({ tools: [{
        name: 'show_plan', description: 'Показать HTML-план на экране и ожидать явное подтверждение',
        inputSchema: { type: 'object', properties: planProperties, required: Object.keys(planProperties), additionalProperties: false },
      }, {
        name: 'stage_plan', description: 'Подготовить HTML-план. Экран для показа будет выбран отдельно.',
        inputSchema: { type: 'object', properties: draftProperties, required: Object.keys(draftProperties), additionalProperties: false },
      }] });
    }
    const tool = params?.name;
    if (method !== 'tools/call' || (tool !== 'show_plan' && tool !== 'stage_plan')) return res.json({ jsonrpc: '2.0', id, error: { code: -32601, message: 'Unknown method or tool' } });
    const input = params.arguments ?? {};
    const { target, sessionId, profile, plan, html } = input;
    const screen = typeof target === 'string' && Object.hasOwn(options.targets, target) ? options.targets[target] : undefined;
    const title = safeText(input.title, 120);
    if ((tool === 'show_plan' && !screen) || !title || typeof sessionId !== 'string' ||
        !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(sessionId) ||
        !['codex', 'codex-sokrat'].includes(profile) || typeof plan !== 'string' || !plan.trim() ||
        plan.length > 32000 || plan.includes('\0') ||
        typeof html !== 'string' || !html.trim() || html.length > 65000) {
      return reply({ isError: true, content: [{ type: 'text', text: 'Укажите ID сессии, профиль, план и HTML. Для немедленного показа выберите экран.' }] });
    }
    closeStagedPresentation();
    staged = { title, html, plan, sessionId, profile, expires: now() + 30 * 60000 };
    let result;
    try {
      result = tool === 'show_plan' && screen
        ? { presentationId: publishPlan(target, screen, staged), status: 'awaiting_approval' }
        : { status: 'staged' };
    } catch (error) {
      return reply({ isError: true, content: [{ type: 'text', text: (error as Error).message }] });
    }
    return reply({ content: [{ type: 'text', text: JSON.stringify(result) }], structuredContent: result });
  });
  router.get('/mcp/plans', (_req, res) => res.sendStatus(405));

  router.post('/mcp/codex-status', (req, res) => {
    if (!authorized(req, options.readToken)) return res.status(401).json({ error: 'unauthorized' });
    const { id, method } = req.body ?? {};
    if (id === undefined || id === null) return res.sendStatus(202);
    let result: object;
    switch (method) {
      case 'initialize':
        result = { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'human4ai-codex-status', version: '1.0.0' } };
        break;
      case 'ping': result = {}; break;
      case 'tools/list':
        result = { tools: [{ name: 'codex_status', description: 'Сессии и цели Codex за последние 24 часа', inputSchema: { type: 'object', properties: {}, additionalProperties: false } }] };
        break;
      case 'tools/call':
        if (req.body?.params?.name === 'codex_status') {
          const report = getReport();
          result = { content: [{ type: 'text', text: JSON.stringify(report) }], structuredContent: report };
          break;
        }
        return res.json({ jsonrpc: '2.0', id, error: { code: -32602, message: 'Unknown tool' } });
      default:
        return res.json({ jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found' } });
    }
    return res.json({ jsonrpc: '2.0', id, result });
  });
  router.get('/mcp/codex-status', (_req, res) => res.sendStatus(405));

  function close() {
    agendaRefresh?.finish();
    clearInterval(agendaHeartbeat);
    const client = agendaClient;
    agendaClient = undefined;
    client?.socket.terminate();
    agendaLive.close();
    clearInterval(liveCheck);
    for (const ws of liveSessions.keys()) ws.terminate();
    live.close();
  }
  return { router, report: getReport, attach, close };
}
const escape = (text: string) => text.replace(/[&<>"']/g, character =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[character]!);
const sourceLabel = (source: Source) => source === 'mac' ? 'Mac' : 'ПК';
const formatTime = (time: number) => new Intl.DateTimeFormat('ru-RU', {
  timeZone: 'Asia/Yekaterinburg', hour: '2-digit', minute: '2-digit', day: 'numeric', month: 'short',
}).format(time);
type Report = ReturnType<ReturnType<typeof createCodexStatus>['report']>;
function render(report: Report, nonce: string, version: string): string {
  const rows = report.sessions.map(row => {
    const status = state(row);
    const tone = isProblem(row) ? 'issue' : status === 'complete' ? 'success' : status === 'active' || status === 'in_progress' ? 'active' : '';
    const goal = knownGoal(row);
    const elapsed = goalTime(row);
    const goalDetails = goal ? '<br>Цель · ' + labels[goal] + (elapsed ? ' · ' + elapsed : '') : '';
    const turnTime = row.turnDurationSeconds === undefined ? '' : ' · ' + duration(row.turnDurationSeconds);
    const turnDetails = row.turnStatus || turnTime ? '<br>Последний ход' +
      (row.turnStatus ? ' · ' + labels[row.turnStatus] : '') + turnTime : '';
    const reason = isProblem(row) ? '<br>Причина · ' + (reasons[row.stopReason ?? ''] ?? 'не указана') : '';
    return `<details><summary><span>${escape(row.title)}<small>${sourceLabel(row.source)} · ${escape(row.profile)}${row.project ? ' · ' + escape(row.project) : ''}</small></span><span class="${tone}">${labels[status]}</span>${elapsed ? '<span>' + elapsed + '</span>' : ''}</summary><div class="meta">ID ${escape(row.id)} · ${formatTime(row.lastActivityAt)}${goalDetails}${turnDetails}${reason}</div></details>`;
  }).join('');
  return `<!doctype html><html lang="ru"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Статус Codex</title><style>
  :root{color-scheme:dark;font:clamp(16px,2.2vw,27px)/1.4 system-ui;background:#131923;color:#f5f7fa}body{max-width:64rem;margin:auto;padding:clamp(1rem,4vw,3rem)}h1{font-size:2rem;margin:0}p,small,.meta{color:#bac7d8}small{display:block}.metrics{display:flex;flex-wrap:wrap;gap:1.25rem;margin:1.2rem 0}.metrics strong{display:block;font-size:1.65rem}details{border-bottom:1px solid #3d4b5e;padding:.55rem 0}summary{display:grid;grid-template-columns:minmax(0,2fr) 1fr auto;gap:.6rem;cursor:pointer;overflow-wrap:anywhere}summary:focus-visible{outline:2px solid #9ed1ff}.meta{padding:.4rem 0}.success{color:#9ee9b0}.issue{color:#ffc5a4}.active{color:#9ed1ff}@media(max-width:550px){summary{grid-template-columns:minmax(0,1fr) auto}summary span:first-child{grid-column:1/-1}}</style></head><body>
  <header><h1>Статус Codex</h1><p>Последние 24 часа · ${formatTime(report.to)}</p></header>
  <div class="metrics"><div><strong>${report.sessions.length}</strong>Сессий</div><div><strong>${report.counts.completed}</strong>Целей выполнено</div><div><strong>${report.counts.active}</strong>Активных</div><div><strong>${report.counts.stopped}</strong>Остановленных</div></div>
  ${report.sources.map(item => `<p>${sourceLabel(item.source)} · ${item.collectedAt === null ? 'нет данных' : formatTime(item.collectedAt) + (item.stale ? ' · данные устарели' : '')}</p>`).join('')}
  <main>${rows || '<p>Сессий за этот период нет.</p>'}</main><script nonce="${nonce}">
  (() => { const version = ${JSON.stringify(version)}; let retry; function connect() {
    const ws = new WebSocket((location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/dashboard/codex/live');
    ws.onmessage = event => { const message = JSON.parse(event.data); if (message.version !== version) location.reload(); };
    ws.onclose = event => { if (event.code !== 1008) retry = setTimeout(connect, 2000); };
  } connect(); window.addEventListener('beforeunload', () => clearTimeout(retry)); })();
  </script></body></html>`;
}

function renderPlan(id: string, plan: NonNullable<Presentation['plan']>): string {
  const document = `<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'"><style>body{font:18px system-ui;color:#f5f7fa;background:#1b2634;margin:1.25rem}</style>${plan.html}`;
  const approval = plan.approved ? '<p>План подтверждён.</p>' : `<form method="post" action="/dashboard/codex/approve"><button name="presentationId" value="${id}">Подтвердить план</button></form>`;
  return `<!doctype html><html lang="ru"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
  <title>${escape(plan.title)}</title><style>body{background:#131923;color:#f5f7fa;margin:0;font:clamp(16px,2vw,24px) system-ui}
  header{padding:1rem;display:flex;gap:1rem;align-items:center;justify-content:space-between}h1{margin:0;font-size:1.4em}
  iframe{display:block;border:0;width:100%;height:72vh}details{margin:1rem}pre{white-space:pre-wrap}button{font:inherit;padding:.6em 1em;cursor:pointer}</style>
  <header><h1>${escape(plan.title)}</h1>${approval}</header>
  <iframe title="Макет плана" sandbox srcdoc="${escape(document)}"></iframe>
  <details><summary>Текст плана для Codex</summary><pre>${escape(plan.text)}</pre></details></html>`;
}
