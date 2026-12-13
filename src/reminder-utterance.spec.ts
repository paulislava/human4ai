import { parseCalendarEventNumber, parseReminderUtterance } from './reminder-utterance';

const now = Date.parse('2026-12-13T08:00:00Z');
const timed = (title: string, dueDate: string, utcTime: string) =>
  ({ title, dueDate, dueAt: Date.parse(dueDate + 'T' + utcTime + 'Z') });

it('resolves spoken and numeric clock times in the plan time zone', () => {
  expect(parseReminderUtterance('в 16:00 Позвонить маме', now)).toEqual(timed('Позвонить маме', '2026-12-13', '11:00'));
  expect(parseReminderUtterance('в шестнадцать тридцать закрыть окно', now)).toEqual(timed('закрыть окно', '2026-12-13', '11:30'));
  expect(parseReminderUtterance('16 05 включить духовку', now)).toEqual(timed('включить духовку', '2026-12-13', '11:05'));
  expect(parseReminderUtterance('в 9 утра проверить почту', now)).toEqual(timed('проверить почту', '2026-12-14', '04:00'));
  expect(parseReminderUtterance('завтра в семь вечера полить цветы', now)).toEqual(timed('полить цветы', '2026-12-14', '14:00'));
});

it('resolves calendar dates and relative durations, keeping date-only reminders', () => {
  expect(parseReminderUtterance('15 декабря в 18:30 вынести мусор', now)).toEqual(timed('вынести мусор', '2026-12-15', '13:30'));
  expect(parseReminderUtterance('20.12.2026 в 17:10 забрать посылку', now)).toEqual(timed('забрать посылку', '2026-12-20', '12:10'));
  expect(parseReminderUtterance('завтра купить хлеб', now)).toEqual({ title: 'купить хлеб', dueDate: '2026-12-14', dueAt: null });
  expect(parseReminderUtterance('через два дня купить подарок', now)).toEqual({ title: 'купить подарок', dueDate: '2026-12-15', dueAt: null });
  expect(parseReminderUtterance('через 30 минут выключить чайник', now)).toEqual(timed('выключить чайник', '2026-12-13', '08:30'));
  expect(parseReminderUtterance('через час проверить тесты', now)).toEqual(timed('проверить тесты', '2026-12-13', '09:00'));
});

it('accepts punctuation and spoken ordinal calendar dates', () => {
  expect(parseReminderUtterance('завтра, в 16:00, Позвонить маме', now)).toEqual(timed('Позвонить маме', '2026-12-14', '11:00'));
  expect(parseReminderUtterance('в 16 часов, проверить духовку', now)).toEqual(timed('проверить духовку', '2026-12-13', '11:00'));
  expect(parseReminderUtterance('двадцать пятого декабря в 16:00 позвонить', now)).toEqual(timed('позвонить', '2026-12-25', '11:00'));
  expect(parseReminderUtterance('через два дня, позвонить', now)).toEqual({ title: 'позвонить', dueDate: '2026-12-15', dueAt: null });
});

it('rejects invalid dates and times and commands without a schedule or title', () => {
  expect(parseReminderUtterance('завтра ' + 'а'.repeat(160), now)?.title).toHaveLength(160);
  for (const value of ['завтра ' + 'а'.repeat(161), 'купить чай', 'завтра', 'завтра в 25:01 купить чай', '31 февраля купить чай', 'через 0 минут проверить статус']) {
    expect(parseReminderUtterance(value, now)).toBeUndefined();
  }
});

it('distinguishes spoken calendar row numbers from event titles', () => {
  expect(parseCalendarEventNumber('событие 2.')).toBe(2);
  expect(parseCalendarEventNumber('событие № 2')).toBe(2);
  expect(parseCalendarEventNumber('соытие 2')).toBe(2);
  expect(parseCalendarEventNumber('соитие номер два из календаря.')).toBe(2);
  expect(parseCalendarEventNumber('событие номер двести восемьдесят пять')).toBe(285);
  expect(parseCalendarEventNumber('событие триста один')).toBe(0);
  expect(parseCalendarEventNumber('событие в школе')).toBeUndefined();
});

it('accepts time, date and event details in different orders for calendar creation', async () => {
  const { parseCalendarCreationUtterance } = await import('./reminder-utterance');
  for (const phrase of [
    'в 20:00 встречу с друзьями в Гринвиче',
    'встречу с друзьями в 20:00 в Гринвиче',
    'встречу с друзьями в Гринвиче в 20:00',
    'встречу с друзьями в календарь в 20:00 в Гринвиче',
    'встречу с друзьями, в календарь, 20:00 в Гринвиче',
  ]) expect(parseCalendarCreationUtterance(phrase, now)).toEqual(timed('встречу с друзьями в Гринвиче', '2026-12-13', '15:00'));
  expect(parseCalendarCreationUtterance('встреча завтра в 20:00 в Гринвиче', now))
    .toEqual(timed('встреча в Гринвиче', '2026-12-14', '15:00'));
  expect(parseCalendarCreationUtterance('в 20:00 встреча завтра в Гринвиче', now))
    .toEqual(timed('встреча в Гринвиче', '2026-12-14', '15:00'));
  expect(parseCalendarCreationUtterance('через 2 часа встреча в Гринвиче', now))
    .toEqual(timed('встреча в Гринвиче', '2026-12-13', '10:00'));
  expect(parseCalendarCreationUtterance('встреча через 2 часа в Гринвиче', now))
    .toEqual(timed('встреча в Гринвиче', '2026-12-13', '10:00'));
  expect(parseCalendarCreationUtterance('созвон через Zoom в 20:00', now))
    .toEqual(timed('созвон через Zoom', '2026-12-13', '15:00'));
  expect(parseCalendarCreationUtterance('встреча в Гринвиче в 25:00', now)).toBeUndefined();
  expect(parseCalendarCreationUtterance('встреча в 20:00 завтра в 21:00', now)).toBeUndefined();
});
