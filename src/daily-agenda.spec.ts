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
  expect(agenda.render()).toContain('Просрочено');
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
  expect(cloud).toContain('Cloud calendar item');
  expect(cloud).toContain('Mac reminder');
  expect(cloud).not.toContain('Mac calendar item');
  expect(await agenda.renderForPresentation(async () => [])).not.toContain('Mac calendar item');
  expect(await agenda.renderForPresentation(async () => { throw new Error('offline'); })).toContain('Mac calendar item');
  const withoutSnapshot = new DailyAgenda(() => now);
  expect(await withoutSnapshot.renderForPresentation(async () => [record('Cloud calendar item')])).toContain('Cloud calendar item');
});

test('a reminders-only snapshot preserves the previous calendar only for the same day', async () => {
  let now = Date.parse('2026-12-13T06:00:00Z');
  const agenda = new DailyAgenda(() => now);
  agenda.accept({ collectedAt: now, date: '2026-12-13', events: [{ title: 'Cached calendar item', startAt: now, endAt: now + 60000, allDay: false }], reminders: [] });
  now += 60000;
  expect(agenda.accept({ collectedAt: now, date: '2026-12-13', calendarAvailable: false, events: [], reminders: [{ title: 'New reminder', dueAt: null, overdue: false }] })).toBe(true);
  expect(agenda.render()).toContain('Cached calendar item');
  expect(agenda.render()).toContain('New reminder');
  expect(agenda.render()).toContain('Напоминания на 11:01');
  now += 86400000;
  expect(agenda.accept({ collectedAt: now, date: '2026-12-14', calendarAvailable: false, events: [], reminders: [] })).toBe(true);
  expect(agenda.render()).not.toContain('Cached calendar item');
  expect(agenda.render()).toContain('Снимок календаря недоступен');
});


test('an agenda presentation expires at midnight in Yekaterinburg', () => {
  const at = Date.parse('2026-12-13T18:58:55.300Z');
  expect(agendaExpiresAt(at)).toBe(Date.parse('2026-12-13T19:00:00Z'));
});
