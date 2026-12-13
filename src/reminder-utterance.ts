export type ReminderSchedule = { title: string; dueDate: string; dueAt: number | null };

const minute = 60000;
const day = 86400000;
const agendaZone = 'Asia/Yekaterinburg';
const offset = new Intl.DateTimeFormat('en', { timeZone: agendaZone, timeZoneName: 'longOffset' });
const months = 'января февраля марта апреля мая июня июля августа сентября октября ноября декабря'.split(' ');
const units = 'ноль один два три четыре пять шесть семь восемь девять десять одиннадцать двенадцать тринадцать четырнадцать пятнадцать шестнадцать семнадцать восемнадцать девятнадцать'.split(' ');
const tens = 'двадцать тридцать сорок пятьдесят шестьдесят семьдесят восемьдесят девяносто'.split(' ');
const ordinals = ('первого второго третьего четвёртого пятого шестого седьмого восьмого девятого десятого ' +
  'одиннадцатого двенадцатого тринадцатого четырнадцатого пятнадцатого шестнадцатого семнадцатого восемнадцатого девятнадцатого').split(' ');
const namedDate = new RegExp('^(\\d{1,2}|двадцать (?:' + ordinals.slice(0, 9).join('|') +
  ')|тридцать первого|двадцатого|тридцатого|' + ordinals.join('|') + ') (' +
  months.join('|') + ')(?: (\\d{4})(?: года)?)?(?=[ ,]|$)', 'iu');
const afterToken = (text: string, length: number) => text.slice(length).replace(/^[ ,]+/u, '');
const numberPattern = new RegExp(
  '^(\\d{1,3}|(?:' + tens.join('|') + ')(?: (?:' + units.slice(1, 10).join('|') +
  ')(?=[ ,]|$))?|(?:' + units.join('|') + '|одну|одна|две))(?=[ ,]|$)', 'iu',
);
const clockUnit = /^(?:час(?:а|ов)?|ч)(?:[ ,]|$)/iu;
const minuteUnit = /^минут[ауы]?(?:[ ,]|$)/iu;

function localOffset(timestamp: number) {
  const zone = offset.formatToParts(timestamp).find(part => part.type === 'timeZoneName')?.value;
  const parts = /^GMT([+-])(\d{2}):(\d{2})$/.exec(zone ?? '');
  if (!parts) return 0;
  return (Number(parts[2]) * 60 + Number(parts[3])) * minute * (parts[1] === '+' ? 1 : -1);
}

function takeNumber(text: string) {
  const match = numberPattern.exec(text);
  if (!match) return;
  const [first, second] = match[0].toLowerCase().split(' ');
  const tensIndex = tens.indexOf(first);
  const value = /^\d+$/.test(first) ? Number(first) :
    tensIndex >= 0 ? (tensIndex + 2) * 10 + (second ? units.indexOf(second) : 0) :
    first === 'две' ? 2 : first === 'одна' || first === 'одну' ? 1 : units.indexOf(first);
  return { value, rest: afterToken(text, match[0].length) };
}

export function parseCalendarEventNumber(utterance: string): number | undefined {
  const spoken = utterance.trim().replace(/[.!?]+$/u, '').replace(/(?:,\s*|\s+)из\s+календаря$/iu, '').trimEnd();
  const match = /^(?:событие|соытие|соитие|мероприятие)\s+(?:номер\s+|№\s*)?(.+)$/iu.exec(spoken);
  if (!match) return;
  const text = match[1].toLowerCase();
  let value: number;
  if (/^\d+$/u.test(text)) {
    value = Number(text);
  } else {
    const hundreds = /^(сто|двести|триста)(?=\s|$)/u.exec(text);
    const rest = text.slice(hundreds?.[0].length ?? 0).trimStart();
    const number = rest ? takeNumber(rest) : undefined;
    if (rest && (!number || number.rest)) return;
    const base = hundreds ? 100 * (['сто', 'двести', 'триста'].indexOf(hundreds[1]) + 1) : 0;
    value = base + (number?.value ?? 0);
  }
  return value > 0 && value <= 300 ? value : 0;
}

function takeClock(text: string) {
  const prefix = /^в +/iu.exec(text);
  const input = prefix ? text.slice(prefix[0].length) : text;
  const digits = /^(\d{1,2})[:.](\d{2})(?=[ ,]|$)/u.exec(input);
  const hour = digits ? { value: Number(digits[1]), rest: afterToken(input, digits[0].length) } : takeNumber(input);
  if (!hour) return;
  const hourUnit = clockUnit.exec(hour.rest);
  let rest = hourUnit ? afterToken(hour.rest, hourUnit[0].length) : hour.rest;
  let minutes = digits ? Number(digits[2]) : 0;
  const number = digits ? undefined : takeNumber(rest);
  const zeroPadded = !digits ? /^(?:ноль|0) (.+)$/iu.exec(rest) : undefined;
  const afterZero = zeroPadded ? takeNumber(zeroPadded[1]) : undefined;
  const separated = afterZero && afterZero.value < 10 ? afterZero : number;
  if (separated && (prefix || hourUnit || /^\d{2}(?:[ ,]|$)/.test(rest))) {
    minutes = separated.value;
    rest = separated.rest.replace(minuteUnit, '').replace(/^[ ,]+/u, '');
  } else if (!digits && !prefix && !hourUnit) {
    return;
  }
  const period = /^(утра|дня|вечера|ночи)(?:[ ,]|$)/iu.exec(rest);
  let hours = hour.value;
  if (period) {
    if (hours < 1 || hours > 12) return;
    const am = ['утра', 'ночи'].includes(period[1].toLowerCase());
    hours = hours % 12 + (am ? 0 : 12);
    rest = afterToken(rest, period[0].length);
  }
  if (hours > 23 || minutes > 59) return;
  return { offset: (hours * 60 + minutes) * minute, rest };
}

function takeDate(text: string, today: number, allowPast: boolean) {
  const relative = /^(сегодня|завтра|послезавтра)(?:[ ,]|$)/iu.exec(text);
  if (relative) {
    const index = ['сегодня', 'завтра', 'послезавтра'].indexOf(relative[1].toLowerCase());
    return { midnight: today + index * day, rest: afterToken(text, relative[0].length) };
  }
  const numeric = /^(\d{1,2})[./](\d{1,2})(?:[./](\d{4}))?(?=[ ,]|$)/u.exec(text);
  const named = namedDate.exec(text.toLowerCase().replace(/четвертого/gu, 'четвёртого'));
  const match = numeric ?? named;
  if (!match) return;
  const ordinal = match[1];
  const date = /^\d/u.test(ordinal) ? Number(ordinal) :
    ordinal === 'тридцать первого' ? 31 : ordinal === 'тридцатого' ? 30 :
    ordinal === 'двадцатого' ? 20 : ordinal.startsWith('двадцать ') ? 21 + ordinals.indexOf(ordinal.slice(9)) :
    1 + ordinals.indexOf(ordinal);
  const month = numeric ? Number(match[2]) - 1 : months.indexOf(match[2].toLowerCase());
  let year = match[3] ? Number(match[3]) : new Date(today).getUTCFullYear();
  let midnight = Date.UTC(year, month, date);
  if (!allowPast && !match[3] && midnight < today) midnight = Date.UTC(++year, month, date);
  const checked = new Date(midnight);
  return { midnight, rest: afterToken(text, match[0].length),
    invalid: checked.getUTCDate() !== date || checked.getUTCMonth() !== month ||
      checked.getUTCFullYear() !== year || midnight < today - (allowPast ? 366 * day : 0) || midnight > today + 366 * day };
}

export function agendaDayStart(now: number, date?: string) {
  const midnight = date ? Date.parse(date) : Math.floor((now + localOffset(now)) / day) * day;
  return midnight - localOffset(midnight);
}

export function parseReminderUtterance(input: unknown, now: number, allowPast = false): ReminderSchedule | undefined {
  if (typeof input !== 'string' || input.length > 512 || /[\x00-\x1f\x7f]/u.test(input)) return;
  let text = input.trim().replace(/\s+/gu, ' ');
  const localNow = now + localOffset(now);
  const today = Math.floor(localNow / day) * day;
  let localDue = today;
  let timed = false;

  if (/^через /iu.test(text)) {
    const body = text.slice('через '.length);
    const number = takeNumber(body);
    const unit = /^(минут[ауы]?|час(?:а|ов)?|день|дня|дней|сутки|недел[юиь])(?:[ ,]|$)/iu.exec(number?.rest ?? body);
    const count = number?.value ?? 1;
    if (!unit || count < 1) return;
    text = afterToken(number?.rest ?? body, unit[0].length);
    const word = unit[1].toLowerCase();
    timed = word.startsWith('минут') || word.startsWith('час');
    if (timed) {
      const dueAt = Math.floor(now / 1000) * 1000 + count * (word.startsWith('час') ? 60 : 1) * minute;
      localDue = dueAt + localOffset(dueAt);
    } else {
      const days = count * (word.startsWith('недел') ? 7 : 1);
      if (days > 366) return;
      localDue = today + days * day;
    }
  } else {
    const date = takeDate(text, today, allowPast);
    if (date?.invalid) return;
    text = date?.rest ?? text;
    const clock = takeClock(text);
    if (!date && !clock || !clock && (/^в (?:\d|ноль|один|два|три|четыре|пять|шесть|семь|восемь|девять|десять|двадцать)/iu.test(text) || /^\d+:\d+/u.test(text))) return;
    if (clock) {
      timed = true;
      localDue = (date?.midnight ?? today) + clock.offset;
      if (!allowPast && !date && localDue <= localNow) localDue += day;
      if (!allowPast && date && localDue <= localNow) return;
      text = clock.rest;
    } else {
      localDue = date!.midnight;
    }
  }

  const title = text.replace(/^[,;:\s]+/u, '').trim();
  if (!title || title.length > 160) return;
  return {
    title,
    dueDate: new Date(localDue).toISOString().slice(0, 10),
    dueAt: timed ? localDue - localOffset(localDue) : null,
  };
}

/** Extract a single explicit calendar schedule while keeping all other words in their original order. */
export function parseCalendarCreationUtterance(input: unknown, now: number): ReminderSchedule | undefined {
  if (typeof input !== 'string' || input.length > 512 || /[\x00-\x1f\x7f]/u.test(input)) return;
  const text = input.trim().replace(/\s+/gu, ' ').replace(/(?:^|,\s*|\s+)в календарь(?=[\s,]|$)(?:\s*,)?/giu, ' ').trim();
  const localNow = now + localOffset(now);
  const today = Math.floor(localNow / day) * day;
  const spans: Array<{ start: number; end: number; kind: 'date' | 'clock' | 'relative'; value: string }> = [];
  const starts = /(?:^|[ ,])(?=[^\s,])/gu;
  for (const match of text.matchAll(starts)) {
    const start = match.index + match[0].length;
    if (spans.some(span => start < span.end)) continue;
    const suffix = text.slice(start);
    if (/^через\s/iu.test(suffix)) {
      const body = suffix.slice('через '.length);
      const number = takeNumber(body);
      const unitInput = number?.rest ?? body;
      const unit = /^(минут[ауы]?|час(?:а|ов)?|день|дня|дней|сутки|недел[юиь])(?=[ ,]|$)/iu.exec(unitInput);
      if (!unit) continue;
      if (number && number.value < 1) return;
      const tail = afterToken(unitInput, unit[0].length);
      const end = text.length - tail.length;
      spans.push({ start, end, kind: 'relative', value: text.slice(start, end).replace(/[ ,]+$/u, '') });
      continue;
    }
    if (/^в\s/iu.test(suffix) || /^\d{1,2}:\d{2}(?=[ ,]|$)/u.test(suffix)) {
      const clock = takeClock(suffix);
      if (!clock) {
        if (/^(?:в )?\d{1,2}:\d{2}/iu.test(suffix)) return;
        continue;
      }
      const end = text.length - clock.rest.length;
      spans.push({ start, end, kind: 'clock', value: text.slice(start, end).replace(/[ ,]+$/u, '') });
      continue;
    }
    const date = takeDate(suffix, today, false);
    if (!date) continue;
    if (date.invalid) return;
    const end = text.length - date.rest.length;
    spans.push({ start, end, kind: 'date', value: text.slice(start, end).replace(/[ ,]+$/u, '') });
  }

  const dates = spans.filter(span => span.kind === 'date');
  const clocks = spans.filter(span => span.kind === 'clock');
  const relatives = spans.filter(span => span.kind === 'relative');
  if (dates.length > 1 || clocks.length > 1 || relatives.length > 1 ||
      relatives.length && (dates.length || clocks.length) || !clocks.length && !relatives.length) return;
  const schedule = relatives[0]?.value ?? [dates[0]?.value, clocks[0]?.value].filter(Boolean).join(' ');
  let title = text;
  for (const span of [...spans].sort((a, b) => b.start - a.start)) {
    title = title.slice(0, span.start) + ' ' + title.slice(span.end);
  }
  title = title.replace(/\s+/gu, ' ').replace(/^[,;:\s]+|[,;:\s]+$/gu, '');
  if (!title) return;
  return parseReminderUtterance(schedule + ' ' + title, now);
}
