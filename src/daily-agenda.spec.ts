import Database from 'better-sqlite3';
import { DailyAgenda } from './daily-agenda';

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
