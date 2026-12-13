import { resolveCalendarPlace } from './agenda-travel';

it.each([
  ['встречу с друзьями на площади 905 года', 'встречу с друзьями', 'площади 905 года', 'площадь 1905 года'],
  ['завтрак в Гринвиче', 'завтрак', 'Гринвиче', 'ТРЦ Гринвич'],
  ['ужин, в Гринвиче', 'ужин', 'Гринвиче', 'ТРЦ Гринвич'],
])('extracts the resolved calendar location from %s', async (phrase, title, query, name) => {
  const place = { name, latitude: 56.8, longitude: 60.6 };
  const resolve = jest.fn().mockResolvedValue(place);
  expect(await resolveCalendarPlace(phrase, resolve)).toEqual({ title, place });
  expect(resolve).toHaveBeenCalledWith(query);
});

it('keeps the original title if the preposition does not identify a place or search fails', async () => {
  const resolve = jest.fn().mockRejectedValueOnce(new Error('unavailable')).mockResolvedValue(undefined);
  expect(await resolveCalendarPlace('Позвонить в поддержку', resolve)).toEqual({ title: 'Позвонить в поддержку' });
  expect(await resolveCalendarPlace('Дежурство на связи', resolve)).toEqual({ title: 'Дежурство на связи' });
  expect(await resolveCalendarPlace('Звонок с друзьями', resolve)).toEqual({ title: 'Звонок с друзьями' });
  expect(resolve).toHaveBeenCalledTimes(2);
});

it.each([
  ['в Гринвиче встреча с друзьями', 'Гринвиче', 'встреча с друзьями'],
  ['на площади 905 года встреча с друзьями', 'площади 905 года', 'встреча с друзьями'],
  ['в Гринвиче, встреча с друзьями', 'Гринвиче', 'встреча с друзьями'],
])('recognizes the place before the event name in %s', async (phrase, query, title) => {
  const place = { name: 'Найденное место', latitude: 56.8, longitude: 60.6 };
  const resolve = jest.fn(async (value: string) => value === query ? place : undefined);
  expect(await resolveCalendarPlace(phrase, resolve)).toEqual({ title, place });
});
