import Database from 'better-sqlite3';
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { agendaDayStart } from './reminder-utterance';
import type { AgendaRoute } from './agenda-maps';

const zone = 'Asia/Yekaterinburg';
const hour = 3600000;
const dayLabel = new Intl.DateTimeFormat('en-CA', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit' });
const secondsOfDay = new Intl.DateTimeFormat('en-GB', {
  timeZone: zone, hourCycle: 'h23', hour: '2-digit', minute: '2-digit', second: '2-digit',
});
const clock = new Intl.DateTimeFormat('ru-RU', { timeZone: zone, hour: '2-digit', minute: '2-digit' });
const escape = (text: string) => text.replace(/[&<>"']/g, character =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[character]!);

export interface AgendaEvent {
  title: string; startAt: number; endAt: number; allDay: boolean; location?: string; calendarUid?: string;
}
export interface ReminderReference { reminderId: string; dueDate: string; dueAt: number | null }
export interface AgendaReminder { id?: string; title: string; dueDate?: string; dueAt: number | null; overdue: boolean }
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
  const location = typeof row.location === 'string'
    ? row.location.replace(/[\x00-\x1f\x7f]/g, ' ').trim().slice(0, 256) : '';
  return { title, startAt: row.startAt, endAt: row.endAt, allDay: row.allDay, ...(location ? { location } : {}) };
}
export function parseAgendaReminder(input: unknown): AgendaReminder | undefined {
  const row = record(input);
  const title = label(row?.title);
  if (!row || !title || (row.dueAt !== null && !time(row.dueAt)) || typeof row.overdue !== 'boolean') return;
  const dueDate = row.dueDate;
  if (dueDate !== undefined && (typeof dueDate !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(dueDate) ||
      (row.dueAt !== null && dateAt(row.dueAt) !== dueDate))) return;
  const id = row.id;
  if (id !== undefined && (typeof id !== 'string' || !id || id.length > 512 || /[\x00-\x1f\x7f]/.test(id) || !dueDate)) return;
  return { id, title, dueAt: row.dueAt, overdue: row.overdue, ...(dueDate === undefined ? {} : { dueDate }) };
}

export type AgendaAddition = {
  number: number; title: string; time: string; order: number; section: 'today' | 'overdue' | 'upcoming';
};
export type TravelPatch = { key: string; routes: readonly AgendaRoute[] };
export type AgendaCalendarUpdate = { action: 'create'; version: number } | { action: 'delete'; number: number };
export type AgendaDraftInput = {
  id: string; kind: 'calendar' | 'reminder'; title: string; dueAt: number | null; dueDate: string;
  state: 'pending' | 'failed'; routes?: readonly AgendaRoute[];
};
export type AgendaDraft = {
  id: string; kind: 'calendar' | 'reminder'; title: string; section: 'today' | 'upcoming'; time: string;
  order: number; state: 'pending' | 'failed'; routes: readonly AgendaRoute[];
};

type TimelineItem = {
  title: string; source: 'calendar' | 'reminder'; time: string; sayTime: string; order: number; date?: string;
  number?: number; reference?: ReminderReference; travelKey?: string; calendarNumber?: number; calendarEvent?: AgendaEvent;
};

const dateLabel = (date: string, today: string) =>
  (date.slice(0, 4) === today.slice(0, 4) ? date.slice(5) : date).split('-').reverse().join('.');
export const sameReminder = (a: ReminderReference, b: ReminderReference) =>
  a.reminderId === b.reminderId && a.dueDate === b.dueDate && a.dueAt === b.dueAt;
const smallNumbers = [
  'ноль', 'один', 'два', 'три', 'четыре', 'пять', 'шесть', 'семь', 'восемь', 'девять',
  'десять', 'одиннадцать', 'двенадцать', 'тринадцать', 'четырнадцать', 'пятнадцать',
  'шестнадцать', 'семнадцать', 'восемнадцать', 'девятнадцать',
];
const tens = ['двадцать', 'тридцать', 'сорок', 'пятьдесят'];
function timeNumber(value: number): string {
  if (value < smallNumbers.length) return smallNumbers[value];
  const ones = value % 10;
  return tens[Math.floor(value / 10) - 2] + (ones ? ' ' + smallNumbers[ones] : '');
}

function speechClock(timestamp: number): string {
  const [hours, minutes] = clock.format(timestamp).split(':').map(Number);
  const spokenMinutes = (minutes < 10 ? 'ноль ' : '') + timeNumber(minutes);
  return `${timeNumber(hours)} ${spokenMinutes}`;
}

function timeline(snapshot: Snapshot) {
  const today: TimelineItem[] = snapshot.events.map(item => {
    const fromToday = dateAt(item.startAt) === snapshot.date;
    const endsToday = dateAt(item.endAt) === snapshot.date;
    const range = (fromToday ? clock.format(item.startAt) : 'До ' + clock.format(item.endAt)) +
      (fromToday && item.endAt > item.startAt ? '–' + clock.format(item.endAt) + (endsToday ? '' : ' (+1 день)') : '');
    return {
      title: item.title, source: 'calendar', time: item.allDay ? 'Весь день' : range,
      calendarEvent: item,
      ...(item.location ? { travelKey: travelKey(item.location) } : {}),
      sayTime: item.allDay ? 'Весь день' : fromToday ? 'В ' + speechClock(item.startAt) :
        endsToday ? 'До ' + speechClock(item.endAt) : 'Весь день',
      order: item.allDay ? -Infinity : item.startAt,
    };
  });
  const overdue: TimelineItem[] = [];
  for (const reminder of snapshot.reminders) {
    const date = reminder.dueDate ?? (reminder.dueAt === null ? undefined : dateAt(reminder.dueAt));
    const isEarlier = date ? date < snapshot.date : reminder.overdue;
    const item: TimelineItem = {
      source: 'reminder', title: reminder.title, date,
      ...(reminder.id && reminder.dueDate ? {
        reference: { reminderId: reminder.id, dueDate: reminder.dueDate, dueAt: reminder.dueAt },
      } : {}),
      time: reminder.dueAt === null ? '' : clock.format(reminder.dueAt),
      sayTime: reminder.dueAt === null ? '' : ' в ' + speechClock(reminder.dueAt),
      order: reminder.dueAt ?? Infinity,
    };
    if (isEarlier) overdue.push(item);
    else if (!date || date === snapshot.date) today.push(item);
  }
  today.sort((a, b) => a.order - b.order || a.title.localeCompare(b.title, 'ru'));
  overdue.sort((a, b) => (b.date ?? '').localeCompare(a.date ?? '') || a.order - b.order || a.title.localeCompare(b.title, 'ru'));
  let number = 0;
  let calendarNumber = 0;
  for (const item of [...today, ...overdue]) {
    if (item.source === 'reminder') item.number = ++number;
    else item.calendarNumber = ++calendarNumber;
  }
  return { today, overdue };
}

function speechChunks(lines: string[]): string[] {
  const chunks: string[] = [];
  let current = '';
  for (const line of lines) {
    const next = current ? current + ' ' + line : line;
    if (current && Buffer.byteLength(next) > 1600) {
      chunks.push(current);
      current = line;
    } else {
      current = next;
    }
  }
  if (current) chunks.push(current);
  return chunks;
}

const travelKey = (location: string) => createHash('sha256').update(location).digest('hex');
const travelModes: Record<AgendaRoute['mode'], { icon: string; label: string }> = {
  walking: { icon: '🚶', label: 'Пешком' },
  transit: { icon: '🚌', label: 'Транспорт' },
  driving: { icon: '🚗', label: 'На автомобиле' },
  bicycle: { icon: '🚲', label: 'На велосипеде' },
};
function routeText(route: AgendaRoute) {
  const minutes = Math.max(1, Math.round(route.durationSeconds / 60));
  const distance = route.distanceMeters < 1000
    ? Math.round(route.distanceMeters) + ' м'
    : (Math.round(route.distanceMeters / 100) / 10).toLocaleString('ru-RU') + ' км';
  return `${minutes} мин · ${distance}`;
}
function travelHtml(routes: readonly AgendaRoute[]) {
  return routes.map(route => {
    const mode = travelModes[route.mode];
    return `<span class="travel-mode" aria-label="${mode.label}: ${routeText(route)}"><span aria-hidden="true">${mode.icon}</span> ${routeText(route)}</span>`;
  }).join('');
}

function sortedTravel(routes: readonly AgendaRoute[]) {
  return routes
    .filter(route => Object.hasOwn(travelModes, route.mode) &&
      Number.isFinite(route.distanceMeters) && route.distanceMeters >= 0 &&
      Number.isFinite(route.durationSeconds) && route.durationSeconds >= 0)
    .sort((left, right) => left.durationSeconds - right.durationSeconds);
}

function draftRow(item: AgendaDraft): string {
  const source = item.kind === 'calendar' ? 'calendar' : 'reminder';
  const status = item.state === 'pending'
    ? '<span class="draft-status pending" role="img" aria-label="Сохранение">⟳</span>'
    : '<span class="draft-status failed" role="img" aria-label="Ошибка сохранения">!</span>';
  return `<li class="agenda-draft" data-agenda-draft="${escape(item.id)}" data-agenda-draft-value="${escape(JSON.stringify(item))}" data-agenda-order="${item.order}"><span class="source ${source}" aria-hidden="true"></span>
  <span class="time">${escape(item.time)}</span><span class="agenda-content"><span class="travel">${travelHtml(item.routes)}</span><span class="agenda-title">${escape(item.title)}</span></span>${status}</li>`;
}

function agendaRow(item: TimelineItem, today: string, showDate = false, travel: ReadonlyMap<string, readonly AgendaRoute[]> = new Map()): string {
  const number = item.number === undefined ? ` data-calendar-number="${item.calendarNumber}"` : ` data-reminder-number="${item.number}"`;
  const source = item.number === undefined
    ? `<span class="source calendar" role="img" aria-label="Событие календаря номер ${item.calendarNumber}">${item.calendarNumber}</span>`
    : `<span class="source reminder" role="img" aria-label="Напоминание номер ${item.number}">${item.number}</span>`;
  const time = showDate && item.date ? [dateLabel(item.date, today), item.time].filter(Boolean).join(' · ') : item.time;
  const title = `<span class="agenda-title">${escape(item.title)}</span>`;
  const content = item.travelKey
    ? `<span class="agenda-content"><span class="travel" data-travel-key="${item.travelKey}">${travelHtml(travel.get(item.travelKey) ?? [])}</span>${title}</span>`
    : title;
  return `<li${number} data-agenda-order="${item.order}">${source}
  <span class="time">${time}</span>${content}</li>`;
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

  accept(input: unknown, onUpdate?: () => void) {
    const row = record(input);
    const now = this.now();
    if (!row || !time(row.collectedAt) || row.collectedAt > now + 300000 || row.collectedAt < now - 24 * hour ||
        row.date !== dateAt(now) || row.date !== dateAt(row.collectedAt) ||
        (row.calendarAvailable !== undefined && typeof row.calendarAvailable !== 'boolean') ||
        !Array.isArray(row.events) || !Array.isArray(row.reminders) ||
        row.events.length > 300 || row.reminders.length > 300) return false;
    const events = row.events.map(event);
    const reminders = row.reminders.map(parseAgendaReminder);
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
      onUpdate?.();
    }
    return true;
  }

  async renderForPresentation(reader?: (at: Date) => Promise<AgendaEvent[]>, refresh?: Promise<void>) {
    if (reader) {
      const requestedAt = this.now();
      try {
        const [events] = await Promise.all([reader(new Date(requestedAt)), refresh]);
        const day = dateAt(this.now());
        if (day === dateAt(requestedAt)) {
          const snapshot = this.snapshot?.date === day ? this.snapshot : undefined;
          return this.present({
            date: day, collectedAt: requestedAt, events, reminders: snapshot?.reminders ?? [],
          }, snapshot?.collectedAt);
        }
      } catch {
        // Cloud failures preserve the independently collected Mac snapshot.
      }
    }
    await refresh;
    const snapshot = this.currentSnapshot();
    return snapshot && this.present(snapshot, snapshot.collectedAt);
  }

  complete(reference: ReminderReference) {
    const snapshot = this.currentSnapshot();
    if (!snapshot) return;
    const reminders = snapshot.reminders.filter(reminder => !reminder.id || !reminder.dueDate ||
      !sameReminder(reference, { reminderId: reminder.id, dueAt: reminder.dueAt, dueDate: reminder.dueDate }));
    if (reminders.length !== snapshot.reminders.length) this.store({ ...snapshot, reminders });
  }

  addReminder(reminder: AgendaReminder) {
    const snapshot = this.currentSnapshot();
    if (!snapshot || !reminder.dueDate || reminder.dueDate > snapshot.date ||
        snapshot.reminders.length >= 300 || snapshot.reminders.some(item => item.id === reminder.id)) return;
    this.store({ ...snapshot, reminders: [...snapshot.reminders, reminder] });
  }

  private currentSnapshot() {
    if (!this.snapshot || this.snapshot.date !== dateAt(this.now())) this.prune();
    return this.snapshot;
  }

  render(): string | undefined {
    const snapshot = this.currentSnapshot();
    return snapshot && this.renderSnapshot(snapshot, snapshot.collectedAt);
  }

  private present(snapshot: Snapshot, remindersAt?: number) {
    const events = snapshot.events.map(event => ({ ...event }));
    const items = timeline({ ...snapshot, events });
    let calendarVersion = 0;
    const travel = new Map<string, readonly AgendaRoute[]>();
    const calendarNumbers = new Map(items.today.filter(item => item.calendarEvent)
      .map(item => [item.calendarEvent!, item.calendarNumber!]));
    let nextCalendarNumber = calendarNumbers.size + 1;
    const spoken = items.today.map(item => item.source === 'calendar'
      ? `${item.sayTime} по календарю: ${item.title}.`
      : `Напоминание ${item.number}${item.sayTime}: ${item.title}.`);
    if (!spoken.length) {
      if (snapshot.calendarAvailable === false) spoken.push('Календарь недоступен.');
      if (remindersAt === undefined) spoken.push('Напоминания недоступны.');
      if (!spoken.length) spoken.push('На сегодня ничего не запланировано.');
    }
    const numbers = new Map<number, ReminderReference>();
    for (const item of [...items.today, ...items.overdue]) if (item.number && item.reference) numbers.set(item.number, item.reference);
    return {
      html: this.renderSnapshot(snapshot, remindersAt, items),
      numbers,
      displayDraft: (draft: AgendaDraftInput): AgendaDraft => {
        const section = draft.dueDate > snapshot.date ? 'upcoming' : 'today';
        const clockTime = draft.dueAt === null ? '' : clock.format(draft.dueAt);
        return { id: draft.id, kind: draft.kind, title: draft.title, section,
          time: section === 'today' ? clockTime : [dateLabel(draft.dueDate, snapshot.date), clockTime].filter(Boolean).join(' · '),
          order: draft.dueAt ?? (agendaDayStart(this.now(), draft.dueDate) + 24 * hour - 1),
          state: draft.state, routes: sortedTravel(draft.routes ?? []) };
      },
      calendarEvent: (number: number) => items.today.find(entry => entry.calendarNumber === number)?.calendarEvent,
      locations: () => [...new Set(events.map(item => item.location).filter((location): location is string => !!location))],
      setTravel: (location: string, routes: readonly AgendaRoute[]): TravelPatch[] => {
        if (!events.some(item => item.location === location)) return [];
        const key = travelKey(location);
        const sorted = sortedTravel(routes);
        travel.set(key, sorted);
        return [{ key, routes: sorted }];
      },
      nextNumber: items.today.filter(item => item.number !== undefined).length + items.overdue.length + 1,
      reminderAddition: (reminder: AgendaReminder & { dueDate: string }, number: number): AgendaAddition => {
        const section = reminder.dueDate === snapshot.date ? 'today' :
          reminder.dueDate > snapshot.date ? 'upcoming' : 'overdue';
        const time = reminder.dueAt === null ? '' : clock.format(reminder.dueAt);
        return { number, title: reminder.title, section,
          order: reminder.dueAt ?? (agendaDayStart(this.now(), reminder.dueDate) + 24 * hour - 1),
          time: section === 'today' ? time : [dateLabel(reminder.dueDate, snapshot.date), time].filter(Boolean).join(' · '),
        };
      },
      updateCalendar: (action: 'create' | 'delete', event: AgendaEvent): AgendaCalendarUpdate | undefined => {
        if (dateAt(event.startAt) > snapshot.date || dateAt(Math.max(event.startAt, event.endAt - 1)) < snapshot.date) {
          return;
        }
        const index = events.findIndex(item => item.title === event.title && item.startAt === event.startAt &&
          item.endAt === event.endAt && item.allDay === event.allDay && item.location === event.location &&
          (!item.calendarUid || !event.calendarUid || item.calendarUid === event.calendarUid));
        if (action === 'delete') {
          if (index < 0) return;
          const [removed] = events.splice(index, 1);
          const number = calendarNumbers.get(removed)!;
          calendarNumbers.delete(removed);
          items.today = items.today.filter(item => item.calendarEvent !== removed);
          return { action, number };
        }
        if (index >= 0) return;
        events.push({ ...event });
        const calendar = timeline({ ...snapshot, events, reminders: [] }).today;
        for (const item of calendar) {
          if (!item.calendarEvent) continue;
          let number = calendarNumbers.get(item.calendarEvent);
          if (!number) {
            number = nextCalendarNumber++;
            calendarNumbers.set(item.calendarEvent, number);
          }
          item.calendarNumber = number;
        }
        items.today = [...items.today.filter(item => item.source === 'reminder'), ...calendar];
        return { action, version: ++calendarVersion };
      },
      renderLive: (nonce: string, revision: string, removed: ReadonlySet<number>, added: readonly AgendaAddition[] = [],
        drafts: readonly AgendaDraft[] = []) =>
        this.renderSnapshot(snapshot, remindersAt, items, { nonce, revision, removed, added, drafts, calendarVersion, travel }),
      speechChunks: speechChunks(spoken),
    };
  }

  private renderSnapshot(snapshot: Snapshot, remindersAt?: number, items = timeline(snapshot),
    live?: { nonce: string; revision: string; removed: ReadonlySet<number>; added: readonly AgendaAddition[]; drafts: readonly AgendaDraft[];
      calendarVersion: number; travel: ReadonlyMap<string, readonly AgendaRoute[]> }) {
    const added = (section: AgendaAddition['section']) => (live?.added.filter(
      item => item.section === section && !live.removed.has(item.number),
    ) ?? []).map(item => ({ ...item, source: 'reminder' as const, sayTime: '' }));
    const shown = (item: TimelineItem) => item.number === undefined || !live?.removed.has(item.number);
    const drafts = (section: AgendaDraft['section']) => live?.drafts.filter(item => item.section === section) ?? [];
    const today = [...items.today.filter(shown), ...added('today'), ...drafts('today')]
      .sort((a, b) => a.order - b.order || a.title.localeCompare(b.title, 'ru'))
      .map(item => 'state' in item ? draftRow(item) : agendaRow(item, snapshot.date, false, live?.travel)).join('');
    const upcoming = [...added('upcoming'), ...drafts('upcoming')].sort((a, b) => a.order - b.order)
      .map(item => 'state' in item ? draftRow(item) : agendaRow(item, snapshot.date)).join('');
    const overdue = items.overdue.filter(shown).map(item => agendaRow(item, snapshot.date, true))
      .concat(added('overdue').map(item => agendaRow(item, snapshot.date))).join('');
    const sync = remindersAt === undefined ? '' :
      `<span class="sync" aria-label="Последняя синхронизация напоминаний"><span class="sync-icon" aria-hidden="true">⟳</span> <time datetime="${new Date(remindersAt).toISOString()}">${dateLabel(dateAt(remindersAt), snapshot.date)}, ${clock.format(remindersAt)}</time></span>`;
    const emptyToday = snapshot.calendarAvailable === false ? '' : remindersAt === undefined
      ? 'На сегодня нет запланированных событий.' : 'На сегодня нет запланированных событий и напоминаний.';
    return `<!doctype html><html lang="ru"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>План ${dateLabel(snapshot.date, snapshot.date)}</title>
    <style>
    @font-face{font-family:Inter;src:url('/assets/agenda-fonts/inter-latin.woff2') format('woff2');font-style:normal;font-weight:100 900;font-display:swap;unicode-range:U+0000-024F,U+1E00-1EFF,U+2000-206F,U+20A0-20CF,U+2113,U+2C60-2C7F,U+A720-A7FF}
    @font-face{font-family:Inter;src:url('/assets/agenda-fonts/inter-cyrillic.woff2') format('woff2');font-style:normal;font-weight:100 900;font-display:swap;unicode-range:U+0301,U+0400-045F,U+0490-0491,U+04B0-04B1,U+2116}
    @font-face{font-family:Montserrat;src:url('/assets/agenda-fonts/montserrat-latin.woff2') format('woff2');font-style:normal;font-weight:100 900;font-display:swap;unicode-range:U+0000-024F,U+1E00-1EFF,U+2000-206F,U+20A0-20CF,U+2113,U+2C60-2C7F,U+A720-A7FF}
    @font-face{font-family:Montserrat;src:url('/assets/agenda-fonts/montserrat-cyrillic.woff2') format('woff2');font-style:normal;font-weight:100 900;font-display:swap;unicode-range:U+0301,U+0400-045F,U+0490-0491,U+04B0-04B1,U+2116}
    body{background:#131923;color:#f5f7fa;font:2.85vw/1 system-ui;font-family:Inter,system-ui;padding:.65vw 1.5vw 0;margin:auto;--agenda-time-width:calc(5.4em + 2vw)}main{max-width:none;margin-inline:auto}
    header{display:flex;align-items:baseline;justify-content:space-between;gap:.65em 1.5em;flex-wrap:wrap;margin-bottom:.65vw}
    h1,h2{color:rgba(255, 255, 255, 0.56);font-family:Montserrat,system-ui}h1{margin:0;font-weight:700;font-size:4.275vw}h2{font-weight:400;font-size:2vw;margin:.6vw 0 .45vw}section[data-agenda-section="overdue"]>h2{font-size:2.6667vw;margin-top:4vw}p{color:#b6c1d5}.sync{color:rgba(255, 255, 255, 0.56);margin-left:auto;white-space:nowrap;font-size:.72em;font-variant-numeric:tabular-nums}.sync[data-mac-connected="true"] .sync-icon{color:#9ee9b0}
    ul{padding:0;margin:0;list-style:none}li{display:grid;grid-template-columns:1.1em minmax(var(--agenda-time-width),auto) minmax(0,1fr);align-items:center;line-height:1.5;gap:.3em;padding:.12em 0;border-bottom:1px solid #45536a}
    .source{display:grid;place-items:center;width:1.1em;height:1.1em;border-radius:.3em;font-size:.82em;line-height:1;background:#233b56;font-variant-numeric:tabular-nums}
    .source.calendar{color:#c9e2ff}
    .source.reminder{background:#463821;color:#ffd88a;font-variant-numeric:tabular-nums}.time{color:#fff;font-variant-numeric:tabular-nums;font-size:.83em}.agenda-title{display:block;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
    .agenda-content{min-width:0}.travel{display:flex;flex-wrap:wrap;gap:0 .4em;color:#b6c1d5;font-size:.7em}.travel:empty{display:none}.travel-mode{white-space:nowrap}.travel-credit{color:#b6c1d5;font-size:.55em}
    .agenda-draft{grid-template-columns:1.1em minmax(var(--agenda-time-width),auto) minmax(0,1fr) 1em}.draft-status{display:inline-block;text-align:center;line-height:1}.draft-status.pending{animation:draft-spin 1s linear infinite}.draft-status.failed{background:#e25050;color:#131923;display:grid;align-items:end;box-sizing:border-box;height:1.28em;padding-bottom:.07em;font-size:.72em;clip-path:polygon(50% 0,100% 100%,0 100%)}@keyframes draft-spin{to{transform:rotate(360deg)}}@media(prefers-reduced-motion:reduce){.draft-status.pending{animation:none}}
    @media(max-width:520px){body{font-size:4vw}h1{font-size:6vw}h2{font-size:2.8vw}section[data-agenda-section="overdue"]>h2{font-size:3.7333vw;margin-top:5.6vw}li{grid-template-columns:1.2em minmax(0,1fr)}.source{grid-row:span 2}.agenda-title,.agenda-content{grid-column:2}.agenda-draft{grid-template-columns:1.2em minmax(0,1fr) 1em}.agenda-draft .time{grid-column:2}.agenda-draft .draft-status{grid-column:3;grid-row:1 / span 2}}</style>
    <header><h1>План ${dateLabel(snapshot.date, snapshot.date)}</h1>${sync}<a class="travel-credit" href="https://www.openstreetmap.org/copyright"${[...(live?.travel.values() ?? [])].some(routes => routes.length) || live?.drafts.some(item => item.routes.length) ? '' : ' hidden'}>© OpenStreetMap</a></header><main>
    ${snapshot.calendarAvailable === false ? '<p>Снимок календаря недоступен.</p>' : ''}
    ${today ? `<section data-agenda-section="today" aria-label="Сегодня"><ul>${today}</ul></section>` : ''}
    ${!today && emptyToday ? `<p data-agenda-empty>${emptyToday}</p>` : ''}
    ${upcoming ? `<section data-agenda-section="upcoming"><h2>Предстоящие</h2><ul>${upcoming}</ul></section>` : ''}
    ${overdue ? `<section data-agenda-section="overdue"><h2>Просрочено</h2><ul>${overdue}</ul></section>` : ''}
    </main>${live ? agendaLiveScript(live.nonce, live.revision, live.calendarVersion, emptyToday) : ''}</html>`;
  }
}


function agendaLiveScript(nonce: string, revision: string, calendarVersion: number, emptyToday: string) {
  return `<script nonce="${nonce}">
    (() => {
      let socket;
      let retry;
      const motion = matchMedia('(prefers-reduced-motion: reduce)');
      let scrollFrame;
      let scrollDirection = 1;
      let scrollPosition = window.scrollY;
      let appliedScrollY = scrollPosition;
      let previousFrame = performance.now();
      let resumeAt = previousFrame + 1000;
      function scrollLimit() {
        return Math.max(document.documentElement.scrollHeight, document.body.scrollHeight) - window.innerHeight;
      }
      function scrollStep(now) {
        scrollFrame = undefined;
        if (document.hidden || motion.matches || scrollLimit() <= 0) return;
        const elapsed = Math.max(0, now - Math.max(previousFrame, resumeAt));
        previousFrame = now;
        if (elapsed) {
          const limit = scrollLimit();
          if (window.scrollY !== appliedScrollY) scrollPosition = window.scrollY;
          scrollPosition = Math.max(0, Math.min(limit,
            scrollPosition + scrollDirection * window.innerHeight * elapsed / 10000));
          window.scrollTo(0, scrollPosition);
          appliedScrollY = window.scrollY;
          if (scrollPosition <= 0 || scrollPosition >= limit) {
            scrollDirection = scrollPosition <= 0 ? 1 : -1;
            resumeAt = now + 1000;
          }
        }
        scrollFrame = requestAnimationFrame(scrollStep);
      }
      function updateScroll() {
        if (document.hidden || motion.matches || scrollLimit() <= 0) {
          if (scrollFrame !== undefined) cancelAnimationFrame(scrollFrame);
          scrollFrame = undefined;
          return;
        }
        if (scrollFrame === undefined) {
          previousFrame = performance.now();
          resumeAt = previousFrame + 1000;
          scrollFrame = requestAnimationFrame(scrollStep);
        }
      }
      function pauseForInput() {
        previousFrame = performance.now();
        resumeAt = previousFrame + 3000;
        updateScroll();
      }
      window.addEventListener('wheel', pauseForInput, { passive: true });
      window.addEventListener('touchstart', pauseForInput, { passive: true });
      window.addEventListener('keydown', pauseForInput);
      window.addEventListener('resize', updateScroll);
      motion.addEventListener?.('change', updateScroll);
      new MutationObserver(updateScroll).observe(document.body, { childList: true, subtree: true });
      if (typeof ResizeObserver !== 'undefined') new ResizeObserver(updateScroll).observe(document.body);
      updateScroll();
      function remove(number, kind) {
        if (!Number.isSafeInteger(number) || number < 1) return;
        const row = document.querySelector('[data-' + kind + '-number="' + number + '"]');
        if (!row || row.dataset.removing) return;
        row.dataset.removing = 'true';
        const list = row.parentElement;
        const finish = () => {
          row.remove();
          if (list && !list.children.length) {
            const section = list.closest('section');
            const emptyToday = ${JSON.stringify(emptyToday)};
            if (section?.dataset.agendaSection === 'today' && emptyToday) {
              const empty = document.createElement('p');
              empty.setAttribute('data-agenda-empty', '');
              empty.textContent = emptyToday;
              section.before(empty);
            }
            section?.remove();
          }
          if (kind === 'calendar') updateTravelCredit();
        };
        if (!row.animate || motion.matches) { finish(); return; }
        row.style.overflow = 'hidden';
        const animation = row.animate([
          { opacity: 1, transform: 'translateX(0)', maxHeight: row.offsetHeight + 'px' },
          { opacity: 0, transform: 'translateX(1.5rem)', maxHeight: '0px', paddingBlock: 0, borderWidth: 0 }
        ], { duration: 320, easing: 'ease-in-out', fill: 'forwards' });
        animation.onfinish = finish;
        animation.oncancel = finish;
      }
      function ensureSection(sectionName) {
        const main = document.querySelector('main');
        let section = main.querySelector('[data-agenda-section="' + sectionName + '"]');
        if (!section) {
          section = document.createElement('section');
          section.dataset.agendaSection = sectionName;
          if (sectionName === 'today') {
            section.setAttribute('aria-label', 'Сегодня');
            main.querySelector('[data-agenda-empty]')?.remove();
            main.prepend(section);
          } else {
            const heading = document.createElement('h2');
            heading.textContent = sectionName === 'upcoming' ? 'Предстоящие' : 'Просрочено';
            section.append(heading);
            main.insertBefore(section, sectionName === 'upcoming' ? main.querySelector('[data-agenda-section="overdue"]') : null);
          }
          section.append(document.createElement('ul'));
        }
        return section;
      }
      function add(item) {
        if (!Number.isInteger(item.number) || item.number < 1 || item.number > 300 ||
            !Number.isFinite(item.order) || typeof item.title !== 'string' || typeof item.time !== 'string' ||
            !['today', 'overdue', 'upcoming'].includes(item.section) ||
            document.querySelector('[data-reminder-number="' + item.number + '"]')) return;
        const section = ensureSection(item.section);
        const row = document.createElement('li');
        row.dataset.reminderNumber = String(item.number);
        row.dataset.agendaOrder = String(item.order);
        for (const [className, value] of [
          ['source reminder', String(item.number)], ['time', item.time], ['agenda-title', item.title]
        ]) {
          const cell = document.createElement('span');
          cell.className = className;
          cell.textContent = value;
          row.append(cell);
        }
        const source = row.firstElementChild;
        source.setAttribute('role', 'img');
        source.setAttribute('aria-label', 'Напоминание номер ' + item.number);
        const list = section.querySelector('ul');
        const next = [...list.children].find(child => Number(child.dataset.agendaOrder) > item.order);
        list.insertBefore(row, next ?? null);
        if (row.animate && !matchMedia('(prefers-reduced-motion: reduce)').matches) {
          row.animate([{ opacity: 0, transform: 'translateX(-1rem)' }, { opacity: 1, transform: 'translateX(0)' }],
            { duration: 320, easing: 'ease-out' });
        }
      }
      function applyTravel(patches, directTarget) {
        const modes = {
          walking: ['🚶', 'Пешком'], transit: ['🚌', 'Транспорт'],
          driving: ['🚗', 'На автомобиле'], bicycle: ['🚲', 'На велосипеде']
        };
        for (const patch of patches) {
          if ((!directTarget && !/^[a-f0-9]{64}$/.test(patch.key)) || !Array.isArray(patch.routes)) continue;
          const targets = directTarget ? [directTarget] : document.querySelectorAll('[data-travel-key="' + patch.key + '"]');
          for (const target of targets) {
            target.textContent = '';
            for (const route of patch.routes) {
              const mode = modes[route.mode];
              if (!mode || !Number.isFinite(route.distanceMeters) || route.distanceMeters < 0 ||
                  !Number.isFinite(route.durationSeconds) || route.durationSeconds < 0) continue;
              const minutes = Math.max(1, Math.round(route.durationSeconds / 60));
              const distance = route.distanceMeters < 1000
                ? Math.round(route.distanceMeters) + ' м'
                : (Math.round(route.distanceMeters / 100) / 10).toLocaleString('ru-RU') + ' км';
              const text = minutes + ' мин · ' + distance;
              const cell = document.createElement('span');
              cell.className = 'travel-mode';
              cell.setAttribute('aria-label', mode[1] + ': ' + text);
              const icon = document.createElement('span');
              icon.setAttribute('aria-hidden', 'true');
              icon.textContent = mode[0];
              cell.append(icon, document.createTextNode(' ' + text));
              target.append(cell);
            }
          }
        }
        updateTravelCredit();
      }
      function updateTravelCredit() {
        const credit = document.querySelector('.travel-credit');
        if (credit) credit.hidden = !document.querySelector('.travel:not(:empty)');
      }
      const renderedDrafts = new Map();
      function reconcileDrafts(items) {
        const nextDrafts = new Map();
        for (const item of items) {
          if (!item || typeof item.id !== 'string' || !item.id || item.id.length > 128 ||
              !['calendar', 'reminder'].includes(item.kind) || !['today', 'upcoming'].includes(item.section) ||
              !['pending', 'failed'].includes(item.state) || typeof item.title !== 'string' ||
              typeof item.time !== 'string' || !Number.isFinite(item.order) || !Array.isArray(item.routes)) continue;
          nextDrafts.set(item.id, item);
        }
        for (const row of document.querySelectorAll?.('[data-agenda-draft]') ?? []) {
          const item = nextDrafts.get(row.dataset.agendaDraft);
          const signature = item && JSON.stringify(item);
          if (item && (renderedDrafts.get(item.id) ?? row.dataset.agendaDraftValue) === signature) {
            renderedDrafts.set(item.id, signature);
            continue;
          }
          const list = row.parentElement;
          row.remove();
          if (list && !list.children.length) {
            const section = list.closest('section');
            const emptyToday = ${JSON.stringify(emptyToday)};
            if (section?.dataset.agendaSection === 'today' && emptyToday && !document.querySelector('[data-agenda-empty]')) {
              const empty = document.createElement('p');
              empty.setAttribute('data-agenda-empty', '');
              empty.textContent = emptyToday;
              section.before(empty);
            }
            section?.remove();
          }
          renderedDrafts.delete(row.dataset.agendaDraft);
        }
        for (const item of nextDrafts.values()) {
          const signature = JSON.stringify(item);
          if (renderedDrafts.get(item.id) === signature) continue;
          const section = ensureSection(item.section);
          const list = section.querySelector('ul');
          const row = document.createElement('li');
          row.className = 'agenda-draft';
          row.dataset.agendaDraft = item.id;
          row.dataset.agendaDraftValue = signature;
          row.dataset.agendaOrder = String(item.order);
          const source = document.createElement('span');
          source.className = 'source ' + item.kind;
          source.setAttribute('aria-hidden', 'true');
          const time = document.createElement('span');
          time.className = 'time';
          time.textContent = item.time;
          const content = document.createElement('span');
          content.className = 'agenda-content';
          const travel = document.createElement('span');
          travel.className = 'travel';
          const title = document.createElement('span');
          title.className = 'agenda-title';
          title.textContent = item.title;
          content.append(travel, title);
          const status = document.createElement('span');
          status.className = 'draft-status ' + item.state;
          status.setAttribute('role', 'img');
          status.setAttribute('aria-label', item.state === 'pending' ? 'Сохранение' : 'Ошибка сохранения');
          status.textContent = item.state === 'pending' ? '⟳' : '!';
          row.append(source, time, content, status);
          const next = [...list.children].find(child => Number(child.dataset.agendaOrder) > item.order);
          list.insertBefore(row, next ?? null);
          renderedDrafts.set(item.id, signature);
          applyTravel([{ key: '', routes: item.routes }], travel);
        }
        updateTravelCredit();
      }
      function connect() {
        if (document.hidden || socket) return;
        const ws = new WebSocket((location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/dashboard/codex/live');
        socket = ws;
        ws.onopen = () => { if (!document.hidden && socket === ws) ws.send(${JSON.stringify('ready:' + revision)}); };
        ws.onmessage = event => {
          const message = JSON.parse(event.data);
          if (message.type !== 'agenda-reminders') return;
          if (message.calendarVersion > ${calendarVersion}) { location.reload(); return; }
          if (Array.isArray(message.removed)) message.removed.forEach(number => remove(number, 'reminder'));
          if (Array.isArray(message.removedCalendar)) message.removedCalendar.forEach(number => remove(number, 'calendar'));
          if (Array.isArray(message.added)) message.added.filter(item => !message.removed?.includes(item.number)).forEach(add);
          if (Array.isArray(message.travel)) applyTravel(message.travel);
          reconcileDrafts(Array.isArray(message.drafts) ? message.drafts : []);
          const sync = document.querySelector('.sync');
          if (sync) {
            sync.dataset.macConnected = String(message.macConnected === true);
            sync.title = message.macConnected ? 'Mac на связи' : 'Mac не подключён';
          }
        };
        ws.onclose = event => {
          if (socket !== ws) return;
          socket = undefined;
          const sync = document.querySelector('.sync');
          if (sync) {
            sync.dataset.macConnected = 'false';
            sync.title = 'Связь с Human4AI потеряна';
          }
          if (event.code !== 1008 && !document.hidden) retry = setTimeout(connect, 2000);
        };
      }
      function disconnect() {
        clearTimeout(retry);
        const ws = socket;
        socket = undefined;
        if (ws) ws.close();
      }
      connect();
      document.addEventListener('visibilitychange', () => {
        if (document.hidden) disconnect(); else connect();
        updateScroll();
      });
      window.addEventListener('pagehide', disconnect);
      window.addEventListener('pageshow', connect);
    })();
  </script>`;
}
