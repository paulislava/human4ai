import axios from 'axios';
import { Readable } from 'node:stream';
import { SocksProxyAgent } from 'socks-proxy-agent';
import { makeICloudCalendarReader as makeReader } from './icloud-calendar';
const settings = { ICLOUD_CALENDAR_USERNAME: 'fixture@example.net', ICLOUD_CALENDAR_APP_PASSWORD: 'app-fixture' };
const now = new Date('2026-12-13T08:00:00Z');
const api = 'https://caldav.icloud.com/';
const shard = 'https://p123-caldav.icloud.com';
const principal = '/404/principal/';
const home = '/404/calendars/';
const calendar = home + 'personal/';

function multistatus(body: string) {
  return new Response('<dav:multistatus xmlns:dav="DAV:" xmlns:cal="urn:ietf:params:xml:ns:caldav">'
    + body + '</dav:multistatus>', { status: 207 });
}

function propertyResponse(href: string, props: string, status = '200 OK') {
  return `<dav:response><dav:href>${href}</dav:href><dav:propstat><dav:prop>${props}</dav:prop>`
    + `<dav:status>HTTP/1.1 ${status}</dav:status></dav:propstat></dav:response>`;
}

function discovery() {
  return [
    multistatus(propertyResponse('/', `<dav:current-user-principal><dav:href>${shard + principal}</dav:href></dav:current-user-principal>`)),
    multistatus(propertyResponse(principal, `<cal:calendar-home-set><dav:href>${home}</dav:href></cal:calendar-home-set>`)),
    multistatus(
      propertyResponse(home, '<dav:resourcetype><dav:collection/></dav:resourcetype>')
      + propertyResponse(calendar, '<dav:resourcetype><dav:collection/><cal:calendar/></dav:resourcetype>'
        + '<cal:supported-calendar-component-set><cal:comp name="VEVENT"/></cal:supported-calendar-component-set>')
      + propertyResponse(home + 'todo/', '<dav:resourcetype><dav:collection/><cal:calendar/></dav:resourcetype>'
        + '<cal:supported-calendar-component-set><cal:comp name="VTODO"/></cal:supported-calendar-component-set>'),
    ),
  ];
}

function caldavMock(...replies: Response[]) {
  return jest.fn<ReturnType<typeof fetch>, Parameters<typeof fetch>>().mockImplementation(async () => {
    const response = replies.shift();
    if (!response) throw new Error('Unexpected fetch');
    return response;
  });
}

function reader(fetch: typeof globalThis.fetch, timeoutMs?: number) {
  const read = makeReader(settings, { fetch, timeoutMs });
  if (!read) throw new Error('iCloud Calendar reader is unavailable');
  return read;
}

function iCalendar(...events: string[][]) {
  return ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Fixture//Calendar//EN',
    ...events.flatMap((fields, i) => ['BEGIN:VEVENT', 'UID:private-' + i, 'DTSTAMP:20261201T000000Z', ...fields, 'END:VEVENT']),
    'END:VCALENDAR',
  ].join('\r\n');
}

test('uses the local SOCKS route for iCloud only and validates redirect targets before following them', async () => {
  const request = jest.spyOn(axios, 'request');
  const direct = jest.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(null, { status: 401 }));
  try {
    for (const response of [new Response(null, { status: 302, headers: { location: shard + '/' } }),
      ...discovery(), multistatus('')]) {
      request.mockResolvedValueOnce({
        status: response.status, headers: Object.fromEntries(response.headers), data: Readable.from([Buffer.from(await response.text())]),
      });
    }
    request.mockResolvedValueOnce({
      status: 302, headers: { location: 'https://other.example.net/' }, data: Readable.from([]),
    });
    const read = makeReader({ ...settings, ICLOUD_CALENDAR_SOCKS_PROXY: 'socks5h://127.0.0.1:14838' })!;
    await expect(read(now)).resolves.toEqual([]);
    await expect(read(now)).rejects.toThrow('Untrusted iCloud Calendar URL');
    expect(request.mock.calls.map(([config]) => config.url)).toEqual([
      api, shard + '/', shard + principal, shard + home, shard + calendar, api,
    ]);
    for (const [config] of request.mock.calls) {
      expect(config).toMatchObject({ maxRedirects: 0, proxy: false, httpsAgent: expect.any(SocksProxyAgent) });
    }
  } finally {
    direct.mockRestore();
    request.mockRestore();
  }
});

test('discovers iCloud calendars, requests expanded occurrences, and returns only overlapping event metadata', async () => {
  const events = iCalendar(
    ['SUMMARY:Завтра', 'DTSTART:20261213T190000Z', 'DTEND:20261213T200000Z'],
    ['SUMMARY:Весь день', 'DTSTART;VALUE=DATE:20261213', 'DESCRIPTION:private-description'],
    ['SUMMARY:Перенесено & встреча', 'RECURRENCE-ID:20261213T080000Z',
      'DTSTART:20261213T085000Z', 'DURATION:PT30M', 'ATTENDEE:mailto:private@example.net'],
    ['SUMMARY:Отменено', 'DTSTART:20261213T100000Z', 'STATUS:CANCELLED'],
    ['SUMMARY:Через полночь', 'DTSTART:20261212T180000Z', 'DTEND:20261213T082000Z'],
    ['SUMMARY:До полуночи', 'DTSTART:20261212T180000Z', 'DTEND:20261212T190000Z'],
    ['SUMMARY:Floating', 'DTSTART:20261213T153000', 'DTEND:20261213T160000'],
    ['SUMMARY:Дата со смещением', 'DTSTART;TZID=America/Los_Angeles:20261213T090000',
      'DTEND;TZID=America/Los_Angeles:20261213T100000'],
  );
  const fetch = caldavMock(...discovery(), multistatus(propertyResponse(calendar + 'event.ics',
    '<cal:calendar-data><![CDATA[' + events + ']]></cal:calendar-data>')));

  await expect(reader(fetch)(now)).resolves.toEqual([
    { title: 'Через полночь', allDay: false, startAt: Date.parse('2026-12-12T18:00:00Z'), endAt: Date.parse('2026-12-13T08:20:00Z') },
    { title: 'Весь день', allDay: true, startAt: Date.parse('2026-12-12T19:00:00Z'), endAt: Date.parse('2026-12-13T19:00:00Z') },
    { title: 'Перенесено & встреча', allDay: false, startAt: Date.parse('2026-12-13T08:50:00Z'), endAt: Date.parse('2026-12-13T09:20:00Z') },
    { title: 'Floating', allDay: false, startAt: Date.parse('2026-12-13T10:30:00Z'), endAt: Date.parse('2026-12-13T11:00:00Z') },
    { title: 'Дата со смещением', allDay: false, startAt: Date.parse('2026-12-13T17:00:00Z'), endAt: Date.parse('2026-12-13T18:00:00Z') },
  ]);
  expect(fetch.mock.calls.map(([url, init]) => [String(url), init?.method, new Headers(init?.headers).get('depth')])).toEqual([
    [api, 'PROPFIND', '0'], [shard + principal, 'PROPFIND', '0'],
    [shard + home, 'PROPFIND', '1'], [shard + calendar, 'REPORT', '1'],
  ]);
  const query = String(fetch.mock.calls.at(-1)?.[1]?.body);
  expect(query).toMatch(/<\w+:expand start="20261212T190000Z" end="20261213T190000Z"/);
  expect(query).not.toMatch(/description|attendee/i);
  for (const [, init] of fetch.mock.calls) {
    expect(new Headers(init?.headers).get('authorization')).toBe('Basic ' + Buffer.from('fixture@example.net:app-fixture').toString('base64'));
    expect(init?.redirect).toBe('manual');
  }
});

test('an empty successful CalDAV report is authoritative and a supported iCloud shard redirect stays read-only', async () => {
  const location = shard + '/';
  const first = new Response(null, { status: 302, headers: { location } });
  const fetch = caldavMock(first, ...discovery(), multistatus(''));
  await expect(reader(fetch)(now)).resolves.toEqual([]);
  expect(fetch.mock.calls[1][0].toString()).toBe(location);
  expect(fetch.mock.calls[1][1]?.method).toBe('PROPFIND');
});

test.each([
  ['an empty multistatus', ''],
  ['only a member response', propertyResponse(home + 'child/', '<dav:resourcetype><dav:collection/></dav:resourcetype>')],
  ['a home response that is not a collection', propertyResponse(home, '<dav:resourcetype/>')],
])('rejects incomplete calendar home discovery with %s', async (_, result) => {
  const fetch = caldavMock(...discovery().slice(0, 2), multistatus(result));
  await expect(reader(fetch)(now)).rejects.toThrow(/calendar home/i);
});

test('a confirmed collection with no calendar members is authoritative', async () => {
  const fetch = caldavMock(...discovery().slice(0, 2), multistatus(
    propertyResponse(shard + home, '<dav:resourcetype><dav:collection/></dav:resourcetype>'),
  ));
  await expect(reader(fetch)(now)).resolves.toEqual([]);
  expect(fetch).toHaveBeenCalledTimes(3);
});

test.each([
  ['no VEVENT components', iCalendar()],
  ['an invalid DTSTART day', iCalendar(['SUMMARY:Invalid date', 'DTSTART:20261232T090000Z'])],
  ['an invalid DTEND clock time', iCalendar([
    'SUMMARY:Invalid end', 'DTSTART:20261213T090000Z', 'DTEND:20261213T106100Z',
  ])],
])('rejects a CalDAV report resource with %s', async (_, data) => {
  const fetch = caldavMock(...discovery(), multistatus(propertyResponse(calendar + 'invalid.ics',
    '<cal:calendar-data><![CDATA[' + data + ']]></cal:calendar-data>')));
  await expect(reader(fetch)(now)).rejects.toThrow(/iCloud Calendar/);
});

test.each([
  'https://p123-caldav.icloud.com.evil.example/',
  'http://p123-caldav.icloud.com/',
  'https://user@p123-caldav.icloud.com/',
  'https://p123-caldav.icloud.com:8443/',
])('never sends credentials to discovery or redirect target %s', async target => {
  const discoveryFetch = caldavMock(multistatus(propertyResponse('/',
    `<dav:current-user-principal><dav:href>${target}</dav:href></dav:current-user-principal>`)));
  await expect(reader(discoveryFetch)(now)).rejects.toThrow(/untrusted/i);
  expect(discoveryFetch).toHaveBeenCalledTimes(1);
  const redirectFetch = caldavMock(new Response(null, { status: 302, headers: { location: target } }));
  await expect(reader(redirectFetch)(now)).rejects.toThrow(/untrusted/i);
  expect(redirectFetch).toHaveBeenCalledTimes(1);
});

test('rejects unauthorized, malformed, and partial upstream responses so a caller can fall back', async () => {
  await expect(reader(caldavMock(new Response('private-err', { status: 401 })))(now)).rejects.toThrow(/HTTP 401/);
  await expect(reader(caldavMock(...discovery(), new Response('<html>private-err</html>', { status: 207 })))(now))
    .rejects.toThrow(/CalDAV|XML/);
  await expect(reader(caldavMock(...discovery(), multistatus(propertyResponse(calendar + 'event.ics', '', '500 Error'))))(now))
    .rejects.toThrow(/CalDAV|HTTP/);
});

test('requires both configured credential components and bounds the live request', async () => {
  expect(makeReader({}, { fetch: caldavMock() })).toBeUndefined();
  expect(makeReader({ ICLOUD_CALENDAR_USERNAME: 'fixture@example.net' }, { fetch: caldavMock() })).toBeUndefined();
  const fetch = jest.fn<ReturnType<typeof globalThis.fetch>, Parameters<typeof globalThis.fetch>>((_, init) =>
    new Promise((_, reject) => init?.signal?.addEventListener('abort', () => reject(new Error('fixture-timeout')))));
  await expect(reader(fetch, 25)(now)).rejects.toThrow(/timed out/i);
});
