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
  expect(today).toContain('aria-label="Событие календаря номер 1"');
  expect(today).toMatch(/aria-label="Напоминание номер 1">1<\/span>/);
  expect(today).not.toContain('🔔');
  expect(shown.html).not.toContain('Без времени');
  expect(shown.html).toContain('h1,h2{color:rgba(255, 255, 255, 0.56);');
  expect(shown.html).toMatch(/body\{[^}]*padding:[^;]* 0;/);
  expect(shown.html).toContain('h1{margin:0;font-weight:700;');
  expect(shown.html).toContain('h2{font-weight:400;');
  expect(shown.html).toMatch(/h1\{[^}]*font-size:4\.275vw/);
  expect(shown.html).toMatch(/h2\{[^}]*font-size:2vw[^}]*margin:[^;]* \.45vw/);
  expect(shown.html).toMatch(/header\{[^}]*margin-bottom:\.65vw/);
  expect(shown.html).toMatch(/li\{[^}]*line-height:1\.5[^}]*padding:\.12em 0/);
  expect(shown.html).not.toContain('<strong>');
  expect(shown.html.match(/font-weight:700/g)).toEqual(['font-weight:700']);
  expect(shown.html).toContain('.time{color:#fff;');
  expect(shown.html).toContain('--agenda-time-width:calc(5.4em + 2vw)');
  expect(shown.html.match(/minmax\(var\(--agenda-time-width\),auto\)/g)).toHaveLength(2);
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

test('shows route durations and distances above calendar titles and updates an open agenda', async () => {
  const now = Date.parse('2026-12-13T08:00:00Z');
  const agenda = new DailyAgenda(() => now);
  expect(agenda.accept({ collectedAt: now, date: '2026-12-13', events: [
    { title: 'Встреча', startAt: now, endAt: now + 3600000, allDay: false, location: 'Екатеринбург, Малышева 1' },
    { title: 'Без адреса', startAt: now + 3600000, endAt: now + 7200000, allDay: false },
  ], reminders: [] })).toBe(true);
  const shown: any = (await agenda.renderForPresentation())!;
  expect(shown.locations()).toEqual(['Екатеринбург, Малышева 1']);
  const before = shown.renderLive('nonce', 'revision', new Set());
  expect(before).not.toContain('Малышева');
  expect(before.split('<script')[0]).not.toContain('🚶');
  const routes = [
    { mode: 'walking' as const, distanceMeters: 1500, durationSeconds: 1200 },
    { mode: 'transit' as const, distanceMeters: 5200, durationSeconds: 900 },
    { mode: 'driving' as const, distanceMeters: 4200, durationSeconds: 480 },
    { mode: 'bicycle' as const, distanceMeters: 2000, durationSeconds: 600 },
  ];
  const patch = shown.setTravel('Екатеринбург, Малышева 1', routes);
  expect(patch).toHaveLength(1);
  expect(patch[0]).toEqual({ key: expect.stringMatching(/^[a-f0-9]{64}$/),
    routes: [routes[2], routes[3], routes[1], routes[0]] });
  const html = shown.renderLive('nonce', 'revision', new Set());
  const row = html.slice(html.indexOf('data-travel-key='));
  expect(row).toMatch(/🚗.*8 мин.*4,2 км.*🚲.*10 мин.*2 км.*🚌.*15 мин.*5,2 км.*🚶.*20 мин.*1,5 км.*Встреча/s);
  expect(html).not.toContain('Малышева');
  expect(html).toContain('Пешком');
  expect(shown.setTravel('другой адрес', routes)).toEqual([]);
  shown.updateCalendar('create', { title: 'Новая', startAt: now + 1000, endAt: now + 2000, allDay: false, location: 'Другой адрес' });
  expect(shown.locations()).toEqual(['Екатеринбург, Малышева 1', 'Другой адрес']);
  expect(shown.setTravel('Другой адрес', [])).toEqual([{ key: expect.any(String), routes: [] }]);
});

test('gives calendar events independent numbers that remain stable when the open plan changes', async () => {
  const now = Date.parse('2026-12-13T08:00:00Z');
  const agenda = new DailyAgenda(() => now);
  const events = [
    { title: 'Б', startAt: now + 3600000, endAt: now + 7200000, allDay: false },
    { title: 'А', startAt: now, endAt: now + 3600000, allDay: false },
  ];
  agenda.accept({ collectedAt: now, date: '2026-12-13', events, reminders: [{ title: 'Напоминание', dueAt: null, overdue: false }] });
  const shown = (await agenda.renderForPresentation())!;
  const html = () => shown.renderLive('nonce', 'revision', new Set());
  expect(html()).toMatch(/aria-label="Событие календаря номер 1".*А/s);
  expect(html()).toMatch(/aria-label="Событие календаря номер 2".*Б/s);
  expect(html()).toMatch(/aria-label="Напоминание номер 1".*Напоминание/s);
  shown.updateCalendar('delete', events[1]);
  shown.updateCalendar('create', { title: 'В', startAt: now - 1000, endAt: now, allDay: false });
  expect(html()).toMatch(/aria-label="Событие календаря номер 3".*В/s);
  expect(html()).toMatch(/aria-label="Событие календаря номер 2".*Б/s);
  expect(html()).toMatch(/aria-label="Напоминание номер 1".*Напоминание/s);
});

test('applies live route updates to the matching events and shows attribution', async () => {
  const vm = await import('node:vm');
  const now = Date.parse('2026-12-13T08:00:00Z');
  const agenda = new DailyAgenda(() => now);
  agenda.accept({ collectedAt: now, date: '2026-12-13', events: [
    { title: 'Встреча', startAt: now, endAt: now + 3600000, allDay: false, location: 'Адрес' },
  ], reminders: [] });
  const shown: any = (await agenda.renderForPresentation())!;
  const route = { mode: 'walking', distanceMeters: 1250, durationSeconds: 720 };
  const patch = shown.setTravel('Адрес', [route])[0];
  const script = /<script nonce="nonce">([\s\S]*?)<\/script>/.exec(shown.renderLive('nonce', 'revision', new Set()))![1];
  class Element {
    textContent = '';
    className = '';
    hidden = true;
    attributes: Record<string, string> = {};
    children: any[] = [];
    setAttribute(name: string, value: string) { this.attributes[name] = value; }
    append(...nodes: any[]) { this.children.push(...nodes); }
  }
  const target = new Element();
  const credit = new Element();
  let listener: any;
  const context = {
    document: {
      hidden: false, body: { scrollHeight: 300 }, documentElement: { scrollHeight: 300 },
      querySelector: (selector: string) => selector === '.travel-credit' ? credit :
        selector === '.travel:not(:empty)' && target.children.length ? target : null,
      querySelectorAll: (selector: string) => selector === '[data-travel-key="' + patch.key + '"]' ? [target] : [],
      createElement: () => new Element(), createTextNode: (text: string) => ({ textContent: text }),
      addEventListener: jest.fn(),
    },
    window: { innerHeight: 300, scrollY: 0, addEventListener: jest.fn() },
    location: { protocol: 'https:', host: 'example.test' },
    WebSocket: class { constructor() { listener = this; } send() {} close() {} },
    MutationObserver: class { observe() {} },
    ResizeObserver: class { observe() {} },
    matchMedia: () => ({ matches: false, addEventListener: jest.fn() }),
    performance: { now: () => 0 }, requestAnimationFrame: jest.fn(), cancelAnimationFrame: jest.fn(),
    setTimeout, clearTimeout,
  };
  vm.runInNewContext(script, context);
  listener.onmessage({ data: JSON.stringify({ type: 'agenda-reminders', removed: [], travel: [patch] }) });
  expect(target.children).toHaveLength(1);
  expect(target.children[0].attributes['aria-label']).toBe('Пешком: 12 мин · 1,3 км');
  expect(target.children[0].children[0].textContent).toBe('🚶');
  expect(credit.hidden).toBe(false);
});

test('retains the full supported 256-character event location for route lookup', async () => {
  const now = Date.parse('2026-12-13T08:00:00Z');
  const agenda = new DailyAgenda(() => now);
  const location = 'а'.repeat(256);
  agenda.accept({ collectedAt: now, date: '2026-12-13', events: [
    { title: 'Встреча', startAt: now, endAt: now + 3600000, allDay: false, location },
  ], reminders: [] });
  const shown = (await agenda.renderForPresentation())!;
  expect(shown.locations()).toEqual([location]);
});

test('keeps distinct calendar numbers for otherwise identical events', async () => {
  const now = Date.parse('2026-12-13T08:00:00Z');
  const agenda = new DailyAgenda(() => now);
  const event = { title: 'Встреча', startAt: now, endAt: now + 3600000, allDay: false };
  agenda.accept({ collectedAt: now, date: '2026-12-13', events: [event, event], reminders: [] });
  const shown = (await agenda.renderForPresentation())!;
  shown.updateCalendar('create', { ...event, title: 'Созвон', startAt: now + 1000 });
  const html = shown.renderLive('nonce', 'revision', new Set());
  expect([...html.matchAll(/aria-label="Событие календаря номер (\d+)"/g)].map(match => match[1]))
    .toEqual(['1', '2', '3']);
});

test('uses a numeric calendar badge and retains independent reminder numbers', async () => {
  const now = Date.parse('2026-12-13T08:00:00Z');
  const agenda = new DailyAgenda(() => now);
  agenda.accept({ collectedAt: now, date: '2026-12-13',
    events: [{ title: 'Встреча', startAt: now, endAt: now + 3600000, allDay: false }],
    reminders: [{ title: 'Позвонить', dueAt: null, overdue: false }] });
  const html = (await agenda.renderForPresentation())!.html;
  expect(html).toMatch(/aria-label="Событие календаря номер 1">1<\/span>/);
  expect(html).toMatch(/aria-label="Напоминание номер 1">1<\/span>/);
  expect(html).not.toContain('📅');
});

test('resolves calendar numbers to currently displayed events and preserves private event identity', async () => {
  const now = Date.parse('2026-12-13T08:00:00Z');
  const agenda = new DailyAgenda(() => now);
  const events = [
    { title: 'Б', startAt: now + 3600000, endAt: now + 7200000, allDay: false, calendarUid: 'b'.repeat(64) },
    { title: 'А', startAt: now, endAt: now + 3600000, allDay: false, calendarUid: 'a'.repeat(64) },
  ];
  agenda.accept({ collectedAt: now, date: '2026-12-13', events, reminders: [] });
  const shown: any = (await agenda.renderForPresentation(async () => events))!;
  expect(shown.calendarEvent(1)).toEqual(events[1]);
  expect(shown.calendarEvent(2)).toEqual(events[0]);
  const newEvent = { title: 'В', startAt: now - 1000, endAt: now, allDay: false, calendarUid: 'c'.repeat(64) };
  shown.updateCalendar('delete', events[1]);
  shown.updateCalendar('create', newEvent);
  expect(shown.calendarEvent(1)).toBeUndefined();
  expect(shown.calendarEvent(2)).toEqual(events[0]);
  expect(shown.calendarEvent(3)).toEqual(newEvent);
  expect(shown.renderLive('nonce', 'revision', new Set())).not.toContain('b'.repeat(64));
});

test('distinguishes identical calendar events with different resource identities', async () => {
  const now = Date.parse('2026-12-13T08:00:00Z');
  const agenda = new DailyAgenda(() => now);
  const event = { title: 'Встреча', startAt: now, endAt: now + 3600000, allDay: false };
  const first = { ...event, calendarUid: 'a'.repeat(64) };
  const second = { ...event, calendarUid: 'b'.repeat(64) };
  const shown = (await agenda.renderForPresentation(async () => [first, second]))!;
  expect(shown.calendarEvent(1)).toEqual(first);
  expect(shown.calendarEvent(2)).toEqual(second);
  shown.updateCalendar('delete', first);
  expect(shown.calendarEvent(1)).toBeUndefined();
  expect(shown.calendarEvent(2)).toEqual(second);
});

test('sizes the plan text relative to screen width at about double the previous size', async () => {
  const now = Date.parse('2026-12-13T08:00:00Z');
  const agenda = new DailyAgenda(() => now);
  agenda.accept({ collectedAt: now, date: '2026-12-13', events: [], reminders: [] });
  const html = (await agenda.renderForPresentation())!.html;
  expect(html).toMatch(/body\{[^}]*font:2\.85vw\/1 system-ui/);
});

test('sizes the plan headings and uses the installed Cyrillic-aware font families', async () => {
  const now = Date.parse('2026-12-13T08:00:00Z');
  const agenda = new DailyAgenda(() => now);
  agenda.accept({ collectedAt: now, date: '2026-12-13', events: [],
    reminders: [{ title: 'Ранее', dueDate: '2026-12-12', dueAt: null, overdue: true }] });
  const html = (await agenda.renderForPresentation())!.html;
  expect(html).toContain('font-family:Inter');
  expect(html).toContain('font-family:Montserrat');
  expect(html).toContain('font-size:4.275vw');
  expect(html).toContain('font-size:2.6667vw;margin-top:4vw');
  expect(html).toContain('font-size:6vw');
  expect(html).toContain('font-size:3.7333vw;margin-top:5.6vw');
  for (const family of ['inter', 'montserrat']) {
    for (const subset of ['latin', 'cyrillic']) {
      expect(html).toContain('/assets/agenda-fonts/' + family + '-' + subset + '.woff2');
    }
  }
});

test('animates only the deleted calendar row and leaves the page open', async () => {
  const vm = await import('node:vm');
  const now = Date.parse('2026-12-13T08:00:00Z');
  const agenda = new DailyAgenda(() => now);
  const event = { title: 'Встреча', startAt: now, endAt: now + 3600000, allDay: false };
  agenda.accept({ collectedAt: now, date: '2026-12-13', events: [event],
    reminders: [{ title: 'Напоминание', dueAt: null, overdue: false }] });
  const shown = (await agenda.renderForPresentation())!;
  const html = shown.renderLive('nonce', 'revision', new Set());
  const script = /<script nonce="nonce">([\s\S]*?)<\/script>/.exec(html)![1];
  const animation: { onfinish?: () => void } = {};
  const calendar = { dataset: {}, style: {}, offsetHeight: 44, remove: jest.fn(), animate: jest.fn(() => animation) };
  const reminder = { remove: jest.fn(), animate: jest.fn() };
  const reload = jest.fn();
  let listener: { onmessage?: (event: { data: string }) => void } = {};
  const context = {
    document: {
      hidden: false, body: { scrollHeight: 300 }, documentElement: { scrollHeight: 300 },
      querySelector: (selector: string) => selector === '[data-calendar-number="1"]' ? calendar :
        selector === '[data-reminder-number="1"]' ? reminder : null,
      addEventListener: jest.fn(),
    },
    window: { innerHeight: 300, scrollY: 0, addEventListener: jest.fn() },
    location: { protocol: 'https:', host: 'example.test', reload },
    WebSocket: class { constructor() { listener = this as typeof listener; } },
    MutationObserver: class { observe() {} },
    ResizeObserver: class { observe() {} },
    matchMedia: () => ({ matches: false, addEventListener: jest.fn() }),
    performance: { now: () => 0 }, requestAnimationFrame: jest.fn(), cancelAnimationFrame: jest.fn(),
    setTimeout, clearTimeout,
  };
  vm.runInNewContext(script, context);
  const message = { data: JSON.stringify({ type: 'agenda-reminders', removed: [], removedCalendar: [1] }) };
  listener.onmessage!(message);
  listener.onmessage!(message);
  expect(calendar.animate).toHaveBeenCalledTimes(1);
  expect(calendar.remove).not.toHaveBeenCalled();
  animation.onfinish!();
  expect(calendar.remove).toHaveBeenCalledTimes(1);
  expect(reminder.animate).not.toHaveBeenCalled();
  expect(reminder.remove).not.toHaveBeenCalled();
  expect(reload).not.toHaveBeenCalled();
  expect(html).toContain('data-calendar-number="1"');
});

test('renders pending and failed drafts in the correct agenda sections without exposing control numbers', async () => {
  const now = Date.parse('2026-12-13T08:00:00Z');
  const agenda = new DailyAgenda(() => now);
  agenda.accept({ collectedAt: now, date: '2026-12-13', events: [], reminders: [] });
  const shown: any = (await agenda.renderForPresentation())!;
  const routes = [
    { mode: 'walking', distanceMeters: 1500, durationSeconds: 1200 },
    { mode: 'driving', distanceMeters: 1800, durationSeconds: 420 },
  ] as const;
  const pending = shown.displayDraft({ id: 'draft-a', kind: 'calendar', title: '<Встреча>', dueAt: now + 3600000,
    dueDate: '2026-12-13', state: 'pending', routes });
  const failed = shown.displayDraft({ id: 'draft-b', kind: 'reminder', title: 'Купить чай', dueAt: null,
    dueDate: '2026-12-14', state: 'failed' });
  expect(pending).toMatchObject({ id: 'draft-a', kind: 'calendar', title: '<Встреча>', section: 'today', time: '14:00',
    order: now + 3600000, state: 'pending', routes: [routes[1], routes[0]] });
  expect(failed).toMatchObject({ id: 'draft-b', kind: 'reminder', section: 'upcoming', time: '14.12', state: 'failed', routes: [] });
  const html = shown.renderLive('nonce', 'revision', new Set(), [], [pending, failed]);
  expect(html).toMatch(/data-agenda-section="today"[\s\S]*data-agenda-draft="draft-a"[\s\S]*🚗[\s\S]*🚶[\s\S]*&lt;Встреча&gt;/);
  expect(html).toMatch(/data-agenda-section="upcoming"[\s\S]*data-agenda-draft="draft-b"[\s\S]*Купить чай/);
  expect(html).toContain('aria-label="Сохранение"');
  expect(html).toContain('aria-label="Ошибка сохранения">!</span>');
  expect(html).toMatch(/\.draft-status\.failed\{[^}]*background:#e25050[^}]*clip-path:polygon\(50% 0,100% 100%,0 100%\)/);
  expect(html.split('<script')[0]).not.toMatch(/data-(?:calendar|reminder)-number=/);
  expect(html).toContain('.sync{color:rgba(255, 255, 255, 0.56)');
  expect(html).toContain('.sync[data-mac-connected="true"] .sync-icon{color:#9ee9b0}');
});

test('reconciles optimistic rows by ID while preserving confirmed rows', async () => {
  const vm = await import('node:vm');
  const now = Date.parse('2026-12-13T08:00:00Z');
  const agenda = new DailyAgenda(() => now);
  const event = { title: 'Existing', startAt: now + 3600000, endAt: now + 7200000, allDay: false };
  agenda.accept({ collectedAt: now, date: '2026-12-13', events: [event], reminders: [] });
  const shown = (await agenda.renderForPresentation())!;
  const html = shown.renderLive('nonce', 'revision', new Set());
  const script = /<script nonce="nonce">([\s\S]*?)<\/script>/.exec(html)![1];
  class Element {
    dataset: Record<string, string> = {};
    attributes: Record<string, string> = {};
    children: Element[] = [];
    parentElement?: Element;
    className = '';
    style = {};
    private text = '';
    constructor(readonly tag: string) {}
    get textContent() { return this.text; }
    set textContent(value: string) { this.text = value; this.children = []; }
    setAttribute(name: string, value: string) { this.attributes[name] = value; }
    append(...children: Element[]) {
      for (const child of children) { child.parentElement = this; this.children.push(child); }
    }
    insertBefore(child: Element, next: Element | null) {
      child.parentElement = this;
      const index = next ? this.children.indexOf(next) : -1;
      if (index < 0) this.children.push(child); else this.children.splice(index, 0, child);
    }
    remove() {
      if (this.parentElement) this.parentElement.children = this.parentElement.children.filter(child => child !== this);
    }
    querySelector(selector: string): Element | null {
      if (selector === 'ul') return this.children.find(child => child.tag === 'ul') ?? null;
      const match = /^\[data-agenda-section="(.+)"\]$/.exec(selector);
      return match ? this.children.find(child => child.dataset.agendaSection === match[1]) ?? null : null;
    }
    closest(selector: string): Element | undefined {
      return selector === 'section' ? this.parentElement : undefined;
    }
  }
  const main = new Element('main');
  const section = new Element('section');
  section.dataset.agendaSection = 'today';
  const list = new Element('ul');
  const existing = new Element('li');
  existing.dataset.agendaOrder = String(event.startAt);
  existing.dataset.calendarNumber = '1';
  list.append(existing);
  section.append(list);
  main.append(section);
  let listener: any;
  const context = {
    document: {
      hidden: false, body: { scrollHeight: 300 }, documentElement: { scrollHeight: 300 },
      querySelector: (selector: string) => selector === 'main' ? main : null,
      querySelectorAll: (selector: string) => selector === '[data-agenda-draft]'
        ? main.children.flatMap(item => item.children.flatMap(child => child.children.filter(row => row.dataset.agendaDraft)))
        : [],
      createElement: (tag: string) => new Element(tag),
      createTextNode: (text: string) => { const node = new Element('#text'); node.textContent = text; return node; },
      addEventListener: jest.fn(),
    },
    window: { innerHeight: 300, scrollY: 0, addEventListener: jest.fn() },
    location: { protocol: 'https:', host: 'example.test', reload: jest.fn() },
    WebSocket: class { constructor() { listener = this; } },
    MutationObserver: class { observe() {} }, ResizeObserver: class { observe() {} },
    matchMedia: () => ({ matches: true, addEventListener: jest.fn() }),
    performance: { now: () => 0 }, requestAnimationFrame: jest.fn(), cancelAnimationFrame: jest.fn(),
    setTimeout, clearTimeout,
  };
  vm.runInNewContext(script, context);
  const pending = shown.displayDraft({ id: 'request-a', kind: 'calendar', title: '<draft>',
    dueAt: now, dueDate: '2026-12-13', state: 'pending' });
  const send = (drafts?: unknown[]) => listener.onmessage({
    data: JSON.stringify({ type: 'agenda-reminders', removed: [], ...(drafts === undefined ? {} : { drafts }) }),
  });
  send([pending]);
  expect(list.children).toHaveLength(2);
  const row = list.children[0];
  expect(row.dataset.agendaDraft).toBe('request-a');
  expect(row.children[2].children[1].textContent).toBe('<draft>');
  expect(row.children[3].attributes['aria-label']).toBe('Сохранение');
  send([pending]);
  expect(list.children[0]).toBe(row);
  send([{ ...pending, state: 'failed', routes: [{ mode: 'walking', distanceMeters: 500, durationSeconds: 300 }] }]);
  expect(list.children[0].children[3].attributes['aria-label']).toBe('Ошибка сохранения');
  expect(list.children[0].children[3].textContent).toBe('!');
  expect(list.children[0].children[2].children[0].children).toHaveLength(1);
  const future = shown.displayDraft({ id: 'request-b', kind: 'reminder', title: 'Завтра',
    dueAt: null, dueDate: '2026-12-14', state: 'pending' });
  send([future]);
  expect(list.children).toEqual([existing]);
  expect(main.children[1].dataset.agendaSection).toBe('upcoming');
  send();
  expect(main.children).toEqual([section]);
  expect(list.children).toEqual([existing]);
});
