import Database from 'better-sqlite3';
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';

const zone = 'Asia/Yekaterinburg';
const hour = 3600000;
const dayLabel = new Intl.DateTimeFormat('en-CA', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit' });
const secondsOfDay = new Intl.DateTimeFormat('en-GB', {
  timeZone: zone, hourCycle: 'h23', hour: '2-digit', minute: '2-digit', second: '2-digit',
});
const clock = new Intl.DateTimeFormat('ru-RU', { timeZone: zone, hour: '2-digit', minute: '2-digit' });
const escape = (text: string) => text.replace(/[&<>"']/g, character =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[character]!);

export interface AgendaEvent { title: string; startAt: number; endAt: number; allDay: boolean }
interface AgendaReminder { title: string; dueAt: number | null; overdue: boolean }
interface Snapshot { collectedAt: number; date: string; events: AgendaEvent[]; reminders: AgendaReminder[]; calendarAvailable?: boolean }

function record(input: unknown): Record<string, unknown> | undefined {
  return input && typeof input === 'object' && !Array.isArray(input) ? input as Record<string, unknown> : undefined;
}
function time(input: unknown): input is number {
  return typeof input === 'number' && Number.isSafeInteger(input) && input >= 0 && input < 8640000000000000;
}
function label(input: unknown) {
  return typeof input === 'string' ? input.replace(/[\x00-\x1f\x7f]/g, ' ').trim().slice(0, 192) : '';
}
function dateAt(timestamp: number): string {
  const parts = Object.fromEntries(dayLabel.formatToParts(timestamp).map(({ type, value }) => [type, value]));
  return `${parts.year}-${parts.month}-${parts.day}`;
}
export function agendaExpiresAt(now: number): number {
  const parts = Object.fromEntries(secondsOfDay.formatToParts(now).map(({ type, value }) => [type, Number(value)]));
  const elapsedSeconds = parts.hour * 3600 + parts.minute * 60 + parts.second;
  const midnight = now - now % 1000 + (86400 - elapsedSeconds) * 1000;
  return Math.min(now + 15 * 60000, midnight);
}

function event(input: unknown): AgendaEvent | undefined {
  const row = record(input);
  const title = label(row?.title);
  if (!row || !title || !time(row.startAt) || !time(row.endAt) || row.endAt < row.startAt ||
      typeof row.allDay !== 'boolean') return;
  return { title, startAt: row.startAt, endAt: row.endAt, allDay: row.allDay };
}
function reminder(input: unknown): AgendaReminder | undefined {
  const row = record(input);
  const title = label(row?.title);
  if (!row || !title || (row.dueAt !== null && !time(row.dueAt)) || typeof row.overdue !== 'boolean') return;
  return { title, dueAt: row.dueAt, overdue: row.overdue };
}

export class DailyAgenda {
  private snapshot?: Snapshot;
  private readonly key?: Buffer;

  constructor(private readonly now = Date.now, private readonly db?: Database.Database, secret?: string) {
    if (!db || !secret) return;
    this.key = createHash('sha256').update('human4ai-daily-agenda-v1\0').update(secret).digest();
    db.exec(`CREATE TABLE IF NOT EXISTS daily_agenda_snapshot (
      id INTEGER PRIMARY KEY CHECK (id=1), date TEXT NOT NULL, encrypted BLOB NOT NULL
    )`);
    this.prune();
    const row = db.prepare('SELECT encrypted FROM daily_agenda_snapshot WHERE id=1').get() as { encrypted: Buffer } | undefined;
    if (!row) return;
    try {
      const content = row.encrypted;
      const decipher = createDecipheriv('aes-256-gcm', this.key, content.subarray(0, 12));
      decipher.setAuthTag(content.subarray(12, 28));
      const snapshot = JSON.parse(Buffer.concat([decipher.update(content.subarray(28)), decipher.final()]).toString());
      this.accept(snapshot);
    } catch {
      db.prepare('DELETE FROM daily_agenda_snapshot').run();
    }
  }

  prune() {
    const today = dateAt(this.now());
    if (this.snapshot?.date !== today) this.snapshot = undefined;
    if (this.key) this.db!.prepare('DELETE FROM daily_agenda_snapshot WHERE date <> ?').run(today);
  }

  private store(snapshot: Snapshot) {
    if (this.key) {
      const nonce = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', this.key, nonce);
      const ciphertext = Buffer.concat([cipher.update(JSON.stringify(snapshot)), cipher.final()]);
      this.db!.prepare('INSERT OR REPLACE INTO daily_agenda_snapshot VALUES (1, ?, ?)')
        .run(snapshot.date, Buffer.concat([nonce, cipher.getAuthTag(), ciphertext]));
    }
    this.snapshot = snapshot;
  }

  accept(input: unknown) {
    const row = record(input);
    const now = this.now();
    if (!row || !time(row.collectedAt) || row.collectedAt > now + 300000 || row.collectedAt < now - 24 * hour ||
        row.date !== dateAt(now) || row.date !== dateAt(row.collectedAt) ||
        (row.calendarAvailable !== undefined && typeof row.calendarAvailable !== 'boolean') ||
        !Array.isArray(row.events) || !Array.isArray(row.reminders) ||
        row.events.length > 300 || row.reminders.length > 300) return false;
    const events = row.events.map(event);
    const reminders = row.reminders.map(reminder);
    if (events.some(item => !item) || reminders.some(item => !item)) return false;
    if (!this.snapshot || row.collectedAt > this.snapshot.collectedAt) {
      const previous = this.snapshot?.date === row.date ? this.snapshot : undefined;
      const calendarAvailable = row.calendarAvailable !== false ||
        (previous !== undefined && previous.calendarAvailable !== false);
      this.store({
        collectedAt: row.collectedAt, date: row.date,
        events: row.calendarAvailable === false ? previous?.events ?? [] : events as AgendaEvent[],
        reminders: reminders as AgendaReminder[], calendarAvailable,
      });
    }
    return true;
  }

  async renderForPresentation(reader?: (at: Date) => Promise<AgendaEvent[]>) {
    if (reader) {
      const requestedAt = this.now();
      try {
        const events = await reader(new Date(requestedAt));
        const day = dateAt(this.now());
        if (day === dateAt(requestedAt)) {
          const snapshot = this.snapshot?.date === day ? this.snapshot : undefined;
          return this.renderSnapshot({
            date: day, collectedAt: requestedAt, events, reminders: snapshot?.reminders ?? [],
          }, true, snapshot?.collectedAt);
        }
      } catch {
        // Cloud failures preserve the independently collected Mac snapshot.
      }
    }
    return this.render();
  }

  render(): string | undefined {
    const snapshot = this.snapshot;
    if (!snapshot || snapshot.date !== dateAt(this.now())) {
      this.prune();
      return;
    }
    return this.renderSnapshot(snapshot, false, snapshot.collectedAt);
  }

  private renderSnapshot(snapshot: Snapshot, cloudCalendar: boolean, remindersAt?: number) {
    const events = snapshot.events.map(item =>
      `<li><span>${item.allDay ? 'Весь день' : clock.format(item.startAt) + '–' + clock.format(item.endAt)}</span><strong>${escape(item.title)}</strong></li>`).join('');
    const reminders = snapshot.reminders.map(item =>
      `<li><span>${item.overdue ? 'Просрочено' : item.dueAt === null ? 'Сегодня' : clock.format(item.dueAt)}</span><strong>${escape(item.title)}</strong></li>`).join('');
    return `<!doctype html><html lang="ru"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>План дня</title>
    <style>body{background:#131923;color:#f5f7fa;font:clamp(17px,2.3vw,28px)/1.35 system-ui;padding:clamp(1rem,4vw,3rem);max-width:65rem;margin:auto}
    h1{margin:0}p,li span{color:#b1bed2}main{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,18rem),1fr));gap:2rem}
    ul{padding:0;list-style:none}li{display:grid;grid-template-columns:7em minmax(0,1fr);gap:.7rem;padding:.55rem 0;border-bottom:1px solid #45536a}
    strong{overflow-wrap:anywhere}</style><header><h1>План дня</h1>
    <p>${snapshot.date.split('-').reverse().join('.')} · ${cloudCalendar ? 'iCloud Calendar API · ' + clock.format(snapshot.collectedAt) : 'Снимок Mac'}</p>
    ${!cloudCalendar && snapshot.calendarAvailable === false ? '<p>Снимок календаря недоступен.</p>' : ''}
    ${remindersAt === undefined ? '<p>Снимок напоминаний ещё не получен</p>' : '<p>Напоминания на ' + clock.format(remindersAt) + '</p>'}
    </header><main>
    ${events ? `<section><h2>Календарь</h2><ul>${events}</ul></section>` : ''}
    ${reminders ? `<section><h2>Напоминания</h2><ul>${reminders}</ul></section>` : ''}
    ${!events && !reminders && snapshot.calendarAvailable !== false ? (remindersAt === undefined ? '<p>На сегодня нет запланированных событий.</p>' : '<p>На сегодня нет запланированных событий и напоминаний.</p>') : ''}
    </main></html>`;
  }
}
