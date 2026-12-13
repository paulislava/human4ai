import Database from 'better-sqlite3';
import { agendaExpiresAt, DailyAgenda } from './daily-agenda';

test('accepts only current iCloud agenda, keeps latest data and escapes it on the display', () => {
  let now = Date.parse('2026-12-12T20:30:00Z');
  const agenda = new DailyAgenda(() => now);
  const snapshot = { collectedAt: now, date: '2026-12-13',
    events: [{ title: '<script>leave calendar</script>', startAt: now, endAt: now + 60000, allDay: false, notes: 'private' }],
    reminders: [{ title: 'Overdue', dueAt: now - 3600000, overdue: true }] };
  expect(agenda.accept({ ...snapshot, date: '2026-12-12' })).toBe(false);
  expect(agenda.accept(snapshot)).toBe(true);
  expect(agenda.accept({ ...snapshot, collectedAt: now - 60000, events: [] })).toBe(true);
  expect(agenda.render()).toContain('&lt;script&gt;leave calendar&lt;/script&gt;');
  expect(agenda.render()).not.toContain('private');
  expect(agenda.render()).toMatch(/00:30.*Overdue/s);
  now += 24 * 3600000;
  expect(agenda.render()).toBeUndefined();
});


test('reopens the current snapshot from encrypted SQLite after restart', () => {
  const db = new Database(':memory:');
  let now = Date.parse('2026-12-13T06:00:00Z');
  try {
    const first = new DailyAgenda(() => now, db, 'test-ingest-key');
    expect(first.accept({ collectedAt: now, date: '2026-12-13', events: [], reminders: [{ title: 'private title', dueAt: null, overdue: false }] })).toBe(true);
    const row = db.prepare('SELECT encrypted FROM daily_agenda_snapshot').get() as { encrypted: Buffer };
    expect(row.encrypted.includes(Buffer.from('private title'))).toBe(false);
    const restarted = new DailyAgenda(() => now, db, 'test-ingest-key');
    expect(restarted.render()).toContain('private title');
    now += 24 * 3600000;
    expect(restarted.render()).toBeUndefined();
    expect(db.prepare('SELECT encrypted FROM daily_agenda_snapshot').get()).toBeUndefined();
  } finally { db.close(); }
});

test('prefers current cloud calendar, preserves Mac reminders and falls back on cloud failure', async () => {
  const now = Date.parse('2026-12-13T06:00:00Z');
  const agenda = new DailyAgenda(() => now);
  const record = (title: string) => ({ title, startAt: now, endAt: now + 60000, allDay: false });
  agenda.accept({ collectedAt: now, date: '2026-12-13', events: [record('Mac calendar item')], reminders: [{ title: 'Mac reminder', dueAt: null, overdue: false }] });
  const cloud = await agenda.renderForPresentation(async () => [record('Cloud calendar item')]);
  expect(cloud?.html).toContain('Cloud calendar item');
  expect(cloud?.html).toContain('Mac reminder');
  expect(cloud?.html).not.toContain('Mac calendar item');
  expect((await agenda.renderForPresentation(async () => []))?.html).not.toContain('Mac calendar item');
  expect((await agenda.renderForPresentation(async () => { throw new Error('offline'); }))?.html).toContain('Mac calendar item');
  const withoutSnapshot = new DailyAgenda(() => now);
  expect((await withoutSnapshot.renderForPresentation(async () => [record('Cloud calendar item')]))?.html).toContain('Cloud calendar item');
});

test('a reminders-only snapshot preserves the previous calendar only for the same day', async () => {
  let now = Date.parse('2026-12-13T06:00:00Z');
  const agenda = new DailyAgenda(() => now);
  agenda.accept({ collectedAt: now, date: '2026-12-13', events: [{ title: 'Cached calendar item', startAt: now, endAt: now + 60000, allDay: false }], reminders: [] });
  now += 60000;
  expect(agenda.accept({ collectedAt: now, date: '2026-12-13', calendarAvailable: false, events: [], reminders: [{ title: 'New reminder', dueAt: null, overdue: false }] })).toBe(true);
  expect(agenda.render()).toContain('Cached calendar item');
  expect(agenda.render()).toContain('New reminder');
  expect(agenda.render()).toContain('13.12, 11:01');
  now += 86400000;
  expect(agenda.accept({ collectedAt: now, date: '2026-12-14', calendarAvailable: false, events: [], reminders: [] })).toBe(true);
  expect(agenda.render()).not.toContain('Cached calendar item');
  expect(agenda.render()).toContain('Снимок календаря недоступен');
});


test('an agenda presentation expires at midnight in Yekaterinburg', () => {
  const at = Date.parse('2026-12-13T18:58:55.300Z');
  expect(agendaExpiresAt(at)).toBe(Date.parse('2026-12-13T19:00:00Z'));
});

test('merges today by time and reads it aloud while earlier reminders stay in the overdue section', async () => {
  const now = Date.parse('2026-12-13T08:00:00Z');
  const agenda = new DailyAgenda(() => now);
  expect(agenda.accept({
    collectedAt: now, date: '2026-12-13',
    events: [{ title: 'Planning meeting', startAt: Date.parse('2026-12-13T07:00:00Z'), endAt: now, allDay: false }],
    reminders: [
      { title: 'Earlier reminder', dueDate: '2026-12-12', dueAt: null, overdue: true },
      { title: 'Morning reminder', dueDate: '2026-12-13', dueAt: Date.parse('2026-12-13T06:30:00Z'), overdue: true },
      { title: 'Untimed reminder', dueDate: '2026-12-13', dueAt: null, overdue: false },
      { title: 'Legacy old reminder', dueAt: null, overdue: true },
      { title: 'Last year', dueDate: '2025-12-12', dueAt: null, overdue: true },
    ],
  })).toBe(true);
  const shown = (await agenda.renderForPresentation())!;
  expect(shown.html).toContain('<h1>План 13.12</h1>');
  expect(shown.html).toMatch(/aria-label="Последняя синхронизация напоминаний"[^>]*>.*13\.12, 13:00/s);
  expect(shown.html).not.toContain('Снимок Mac');
  const [today, overdue] = shown.html.split('<h2>Просрочено</h2>');
  expect(today).toMatch(/11:30.*Morning reminder.*12:00.*Planning meeting.*Untimed reminder/s);
  expect(today).toContain('aria-label="Календарь"');
  expect(today).toMatch(/aria-label="Напоминание номер 1">1<\/span>/);
  expect(today).not.toContain('🔔');
  expect(shown.html).not.toContain('Без времени');
  expect(shown.html).toContain('h1,h2{color:#b6c1d5}');
  expect(shown.html).toMatch(/body\{[^}]*padding:clamp\(1rem,4vw,3rem\) clamp\(1rem,4vw,3rem\) 0;/);
  expect(shown.html).toContain('h1{margin:0;font-weight:700}');
  expect(shown.html).toContain('h2{font-weight:400;');
  expect(shown.html).not.toContain('<strong>');
  expect(shown.html.match(/font-weight:700/g)).toEqual(['font-weight:700']);
  expect(shown.html).toContain('.time{color:#fff;');
  expect(today).not.toContain('Earlier reminder');
  expect(overdue).toMatch(/12\.12<\/span><span class="agenda-title">Earlier reminder.*12\.12\.2025.*Last year.*Legacy old reminder/s);
  expect(shown.speechChunks.join(' ')).toBe(
    'Напоминание 1 в одиннадцать тридцать: Morning reminder. В двенадцать ноль ноль по календарю: Planning meeting. ' +
    'Напоминание 2: Untimed reminder.',
  );
});


test('announces the end of an event carried over from the previous day', async () => {
  const now = Date.parse('2026-12-13T01:00:00Z');
  const agenda = new DailyAgenda(() => now);
  const shown = (await agenda.renderForPresentation(async () => [
    { title: 'Night shift', startAt: Date.parse('2026-12-12T18:00:00Z'), endAt: Date.parse('2026-12-13T02:00:00Z'), allDay: false },
  ]))!;
  expect(shown.html).toContain('До 07:00');
  expect(shown.speechChunks.join(' ')).toBe('До семь ноль ноль по календарю: Night shift.');
});


test('speaks the calendar and reminder directly with zeros pronounced separately', async () => {
  const now = Date.parse('2026-12-13T07:00:00Z');
  const agenda = new DailyAgenda(() => now);
  agenda.accept({
    collectedAt: now, date: '2026-12-13', events: [
      { title: 'Встреча', startAt: Date.parse('2026-12-13T08:00:00Z'), endAt: Date.parse('2026-12-13T09:00:00Z'), allDay: false },
    ], reminders: [
      { title: 'Позвонить', dueAt: Date.parse('2026-12-13T11:00:00Z'), overdue: false },
      { title: 'Забрать заказ', dueAt: Date.parse('2026-12-13T11:05:00Z'), overdue: false },
    ],
  });
  expect((await agenda.renderForPresentation())?.speechChunks).toEqual([
    'В тринадцать ноль ноль по календарю: Встреча. Напоминание 1 в шестнадцать ноль ноль: Позвонить. ' +
    'Напоминание 2 в шестнадцать ноль пять: Забрать заказ.',
  ]);
});

test('scrolls the agenda at one tenth of the screen per second with one-second pauses at both edges', async () => {
  const vm = await import('node:vm');
  const now = Date.parse('2026-12-13T08:00:00Z');
  const agenda = new DailyAgenda(() => now);
  agenda.accept({ collectedAt: now, date: '2026-12-13', events: [], reminders: [] });
  const presentation = (await agenda.renderForPresentation())!;
  const html = presentation.renderLive('nonce', 'revision', new Set());
  const script = /<script nonce="nonce">([\s\S]*?)<\/script>/.exec(html)![1];
  let timestamp = 0;
  let nextFrame = 1;
  let scrollPosition = 0;
  const frames = new Map<number, FrameRequestCallback>();
  const documentListeners = new Map<string, EventListener>();
  const windowListeners = new Map<string, EventListener>();
  const observer = { observe: jest.fn(), disconnect: jest.fn() };
  let contentChanged: () => void = () => undefined;
  const document = {
    hidden: false,
    documentElement: { scrollHeight: 1200 },
    body: { scrollHeight: 1200 },
    querySelector: jest.fn(() => null),
    addEventListener: (name: string, callback: EventListener) => documentListeners.set(name, callback),
  };
  const window = {
    innerHeight: 300,
    get scrollY() { return scrollPosition; },
    scrollTo: (_x: number, y: number) => { scrollPosition = Math.round(y); },
    addEventListener: (name: string, callback: EventListener) => windowListeners.set(name, callback),
  };
  const context = {
    document, window, location: { protocol: 'https:', host: 'example.test' },
    WebSocket: class { send() {} close() {} },
    MutationObserver: class {
      constructor(callback: () => void) { contentChanged = callback; }
      observe = observer.observe; disconnect = observer.disconnect;
    },
    ResizeObserver: class { observe = observer.observe; disconnect = observer.disconnect; },
    matchMedia: () => ({ matches: false, addEventListener: jest.fn() }),
    requestAnimationFrame: (callback: FrameRequestCallback) => {
      const id = nextFrame++;
      frames.set(id, callback);
      return id;
    },
    cancelAnimationFrame: (id: number) => frames.delete(id),
    performance: { now: () => timestamp },
    setTimeout, clearTimeout,
  };
  vm.runInNewContext(script, context);
  const advance = (milliseconds: number) => {
    const count = Math.ceil(milliseconds / 10);
    for (let index = 0; index < count; index++) {
      timestamp += milliseconds / count;
      const scheduled = [...frames.values()];
      frames.clear();
      scheduled.forEach(callback => callback(timestamp));
    }
  };
  advance(1000);
  expect(scrollPosition).toBe(0);
  advance(1000);
  expect(scrollPosition).toBeCloseTo(30, 0);
  advance(29000);
  expect(scrollPosition).toBeCloseTo(900, 0);
  advance(1000);
  expect(scrollPosition).toBeCloseTo(900, 0);
  advance(1000);
  expect(scrollPosition).toBeCloseTo(870, 0);
  windowListeners.get('wheel')?.({} as Event);
  scrollPosition = 450;
  advance(500);
  expect(scrollPosition).toBe(450);
  document.hidden = true;
  documentListeners.get('visibilitychange')?.({} as Event);
  expect(frames.size).toBe(0);
  document.documentElement.scrollHeight = 300;
  document.body.scrollHeight = 300;
  document.hidden = false;
  documentListeners.get('visibilitychange')?.({} as Event);
  expect(frames.size).toBe(0);
  document.documentElement.scrollHeight = 1200;
  document.body.scrollHeight = 1200;
  contentChanged();
  expect(frames.size).toBe(1);
});

test('sorts an untimed future reminder before timed reminders on the next local day', async () => {
  const now = Date.parse('2026-12-13T08:00:00Z');
  const agenda = new DailyAgenda(() => now);
  agenda.accept({ collectedAt: now, date: '2026-12-13', events: [], reminders: [] });
  const shown = (await agenda.renderForPresentation())!;
  const first = shown.reminderAddition({ id: 'a', title: 'tomorrow', dueDate: '2026-12-14', dueAt: null, overdue: false }, 1);
  const second = shown.reminderAddition({ id: 'b', title: 'day after', dueDate: '2026-12-15', dueAt: Date.parse('2026-12-14T19:30:00Z'), overdue: false }, 2);
  expect(first.order).toBeLessThan(second.order);
});
