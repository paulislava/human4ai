import axios from 'axios';
import { Readable } from 'node:stream';
import { SocksProxyAgent } from 'socks-proxy-agent';
import { createICloudCalendarWriter, makeICloudCalendarReader as makeReader } from './icloud-calendar';
const settings = { ICLOUD_CALENDAR_USERNAME: 'fixture@example.net', ICLOUD_CALENDAR_APP_PASSWORD: 'app-fixture' };
const now = new Date('2026-12-13T08:00:00Z');
const api = 'https://caldav.icloud.com/';
const opaqueUid = expect.stringMatching(/^[a-f0-9]{64}$/);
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
      'DTSTART:20261213T085000Z', 'DURATION:PT30M', 'ATTENDEE:mailto:private@example.net',
      'LOCATION:Город\\, улица\\; 5\\nВход со двора'],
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
    { title: 'Через полночь', calendarUid: opaqueUid, allDay: false, startAt: Date.parse('2026-12-12T18:00:00Z'), endAt: Date.parse('2026-12-13T08:20:00Z') },
    { title: 'Весь день', calendarUid: opaqueUid, allDay: true, startAt: Date.parse('2026-12-12T19:00:00Z'), endAt: Date.parse('2026-12-13T19:00:00Z') },
    { title: 'Перенесено & встреча', calendarUid: opaqueUid, location: 'Город, улица; 5 Вход со двора', allDay: false, startAt: Date.parse('2026-12-13T08:50:00Z'), endAt: Date.parse('2026-12-13T09:20:00Z') },
    { title: 'Floating', calendarUid: opaqueUid, allDay: false, startAt: Date.parse('2026-12-13T10:30:00Z'), endAt: Date.parse('2026-12-13T11:00:00Z') },
    { title: 'Дата со смещением', calendarUid: opaqueUid, allDay: false, startAt: Date.parse('2026-12-13T17:00:00Z'), endAt: Date.parse('2026-12-13T18:00:00Z') },
  ]);
  expect(fetch.mock.calls.map(([url, init]) => [String(url), init?.method, new Headers(init?.headers).get('depth')])).toEqual([
    [api, 'PROPFIND', '0'], [shard + principal, 'PROPFIND', '0'],
    [shard + home, 'PROPFIND', '1'], [shard + calendar, 'REPORT', '1'],
  ]);
  const query = String(fetch.mock.calls.at(-1)?.[1]?.body);
  expect(query).toMatch(/<\w+:expand start="20261212T190000Z" end="20261213T190000Z"/);
  expect(query).toContain('<c:prop name="LOCATION"/>');
  expect(query).toContain('<c:prop name="UID"/>');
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

const createInput = {
  requestId: '9e7897cf-1ea9-4c73-a0d1-943285e62a19',
  title: 'Чай, книги; дорога',
  startAt: Date.parse('2026-12-13T09:00:00Z'),
  endAt: Date.parse('2026-12-13T10:00:00Z'),
};
const teaEvent = { title: createInput.title, startAt: createInput.startAt, endAt: createInput.endAt, allDay: false, calendarUid: opaqueUid };
const removeInput = {
  title: createInput.title, rangeStart: Date.parse('2026-12-12T19:00:00Z'), rangeEnd: Date.parse('2026-12-13T19:00:00Z'),
};
const eventData = iCalendar(['SUMMARY:Чай\\, книги\\; дорога', 'DTSTART:20261213T090000Z', 'DTEND:20261213T100000Z']);
const collectionType = '<dav:resourcetype><dav:collection/><cal:calendar/></dav:resourcetype>';

function ownedCalendar(href: string, name: string, owner = principal, permissions = '<dav:bind/><dav:unbind/>') {
  return propertyResponse(href, collectionType + '<dav:displayname>' + name + '</dav:displayname>' +
    '<dav:owner><dav:href>' + owner + '</dav:href></dav:owner><dav:current-user-privilege-set><dav:privilege>' +
    permissions + '</dav:privilege></dav:current-user-privilege-set>');
}

function writerDiscovery(...calendars: string[]) {
  return [
    ...discovery().slice(0, 2),
    multistatus(propertyResponse(home, '<dav:resourcetype><dav:collection/></dav:resourcetype>') + calendars.join('')),
  ];
}

function resource(href: string, data = eventData, etag = '"current"') {
  return propertyResponse(href, '<dav:getetag>' + etag + '</dav:getetag><cal:calendar-data><![CDATA[' +
    data + ']]></cal:calendar-data>');
}

function calendarWriter(fetch: typeof globalThis.fetch, extra: NodeJS.ProcessEnv = {}) {
  return createICloudCalendarWriter({ ...settings, ...extra }, { fetch })!;
}

test('creates a standalone UTC event with a stable resource and a precondition', async () => {
  const fetch = caldavMock(...writerDiscovery(ownedCalendar(calendar, 'Личный')), new Response(null, { status: 201 }));
  await expect(calendarWriter(fetch).create(createInput)).resolves.toEqual(teaEvent);
  const [url, request] = fetch.mock.calls.at(-1)!;
  expect(String(url)).toMatch(new RegExp('^' + shard + calendar + '[a-zA-Z0-9-]+[.]ics$'));
  expect(request?.method).toBe('PUT');
  expect(new Headers(request?.headers).get('if-none-match')).toBe('*');
  expect(String(request?.body)).toMatch(/SUMMARY:Чай\\, книги\\; дорога/);
  expect(String(request?.body)).toContain('DTSTART:20261213T090000Z');
  expect(String(request?.body)).toContain('DTEND:20261213T100000Z');
  expect(String(request?.body)).not.toMatch(/ATTENDEE|ORGANIZER/);

  const retry = caldavMock(...writerDiscovery(ownedCalendar(calendar, 'Личный')),
    new Response(null, { status: 412 }), new Response(String(request?.body), { status: 200 }));
  await expect(calendarWriter(retry).create(createInput)).resolves.toEqual(teaEvent);
  expect(retry.mock.calls.slice(-2).map(([target, config]) => [String(target), config?.method])).toEqual([
    [String(url), 'PUT'], [String(url), 'GET'],
  ]);
});

test('requires a unique writable target or an explicitly named owned calendar', async () => {
  const other = ownedCalendar(home + 'other/', 'Другой');
  const ambiguous = caldavMock(...writerDiscovery(ownedCalendar(calendar, 'Личный'), other));
  await expect(calendarWriter(ambiguous).create(createInput)).rejects.toThrow(/calendar/i);
  expect(ambiguous.mock.calls.some(([, request]) => request?.method === 'PUT')).toBe(false);
  const named = caldavMock(...writerDiscovery(ownedCalendar(calendar, 'Личный'), other),
    new Response(null, { status: 201 }));
  await expect(calendarWriter(named, { ICLOUD_CALENDAR_WRITE_NAME: 'Другой' }).create(createInput)).resolves.toEqual(teaEvent);
  expect(String(named.mock.calls.at(-1)?.[0])).toContain(home + 'other/');
});

test('deletes a unique standalone owned event only with the last observed strong ETag', async () => {
  const href = calendar + 'tea.ics';
  const fetch = caldavMock(...writerDiscovery(ownedCalendar(calendar, 'Личный')),
    multistatus(resource(href)), new Response(eventData, { headers: { etag: '"current"' } }),
    new Response(null, { status: 204 }));
  await expect(calendarWriter(fetch).remove(removeInput)).resolves.toEqual({ status: 'deleted', event: teaEvent });
  expect(fetch.mock.calls.slice(-3).map(([url, request]) => [String(url), request?.method])).toEqual([
    [shard + calendar, 'REPORT'], [shard + href, 'GET'], [shard + href, 'DELETE'],
  ]);
  expect(new Headers(fetch.mock.calls.at(-1)?.[1]?.headers).get('if-match')).toBe('"current"');
});

test('leaves ambiguous, invited, recurring, and stale events intact', async () => {
  const href = calendar + 'tea.ics';
  const ambiguous = caldavMock(...writerDiscovery(ownedCalendar(calendar, 'Личный')),
    multistatus(resource(href) + resource(calendar + 'duplicate.ics')));
  await expect(calendarWriter(ambiguous).remove(removeInput)).resolves.toEqual({ status: 'ambiguous' });
  expect(ambiguous.mock.calls.at(-1)?.[1]?.method).toBe('REPORT');

  for (const line of ['RRULE:FREQ=DAILY', 'ATTENDEE:mailto:example@example.net']) {
    const data = eventData.replace('END:VEVENT', line + '\r\nEND:VEVENT');
    const fetch = caldavMock(...writerDiscovery(ownedCalendar(calendar, 'Личный')),
      multistatus(resource(href)), new Response(data, { headers: { etag: '"current"' } }));
    await expect(calendarWriter(fetch).remove(removeInput)).resolves.toEqual({ status: 'protected' });
    expect(fetch.mock.calls.at(-1)?.[1]?.method).toBe('GET');
  }
  const stale = caldavMock(...writerDiscovery(ownedCalendar(calendar, 'Личный')),
    multistatus(resource(href)), new Response(eventData, { headers: { etag: '"new"' } }));
  await expect(calendarWriter(stale).remove(removeInput)).resolves.toEqual({ status: 'protected' });
  expect(stale.mock.calls.at(-1)?.[1]?.method).toBe('GET');
});

test('recognizes an account owner principal on the different shard serving its calendar home', async () => {
  const homeShard = 'https://p124-caldav.icloud.com';
  const initial = discovery()[0];
  const discoveredHome = multistatus(propertyResponse(principal,
    '<cal:calendar-home-set><dav:href>' + homeShard + home + '</dav:href></cal:calendar-home-set>'));
  const found = writerDiscovery(ownedCalendar(calendar, 'Календарь'))[2];
  const fetch = caldavMock(initial, discoveredHome, found, new Response(null, { status: 201 }));
  await expect(calendarWriter(fetch).create(createInput)).resolves.toEqual(teaEvent);
  expect(String(fetch.mock.calls.at(-1)?.[0])).toContain(homeShard + calendar);
});

test('does not modify shared calendars even when the owning principal has write privileges', async () => {
  const href = calendar + 'tea.ics';
  const shared = ownedCalendar(calendar, 'Совместный').replace('<cal:calendar/>',
    '<cal:calendar/><cs:shared-owner xmlns:cs="http://calendarserver.org/ns/"/>');
  const create = caldavMock(...writerDiscovery(shared));
  await expect(calendarWriter(create).create(createInput)).rejects.toThrow(/calendar/i);
  expect(create.mock.calls.at(-1)?.[1]?.method).toBe('PROPFIND');
  const remove = caldavMock(...writerDiscovery(shared), multistatus(resource(href)));
  await expect(calendarWriter(remove).remove(removeInput)).resolves.toEqual({ status: 'protected' });
  expect(remove.mock.calls.at(-1)?.[1]?.method).toBe('REPORT');
});

test('serializes a location safely and checks it on an idempotent retry', async () => {
  const location = 'Чайная, 5; вход \\ внутри';
  const input = { ...createInput, location };
  const fetch = caldavMock(...writerDiscovery(ownedCalendar(calendar, 'Личный')), new Response(null, { status: 201 }));
  await expect(calendarWriter(fetch).create(input)).resolves.toEqual({ ...teaEvent, location });
  const body = String(fetch.mock.calls.at(-1)?.[1]?.body);
  expect(body).toContain('LOCATION:Чайная\\, 5\\; вход \\\\ внутри');

  const retry = caldavMock(...writerDiscovery(ownedCalendar(calendar, 'Личный')),
    new Response(null, { status: 412 }), new Response(body, { status: 200 }));
  await expect(calendarWriter(retry).create(input)).resolves.toEqual({ ...teaEvent, location });
  const different = caldavMock(...writerDiscovery(ownedCalendar(calendar, 'Личный')),
    new Response(null, { status: 412 }), new Response(body, { status: 200 }));
  const changed = { ...input, location: 'Другой адрес' };
  await expect(calendarWriter(different).create(changed)).rejects.toThrow(/412/);
});

test('rejects invalid location values before issuing any CalDAV request', async () => {
  const fetch = caldavMock();
  for (const location of ['  ', 'Адрес'.repeat(60), 'Дом\r\nATTENDEE:mailto:private@example.net']) {
    const input = { ...createInput, location };
    await expect(calendarWriter(fetch).create(input)).rejects.toThrow(/invalid/i);
  }
  expect(fetch).not.toHaveBeenCalled();
});

test('omits blank or oversized calendar location values without hiding the event', async () => {
  const events = iCalendar(
    ['SUMMARY:Север', 'DTSTART:20261213T090000Z', 'LOCATION:   '],
    ['SUMMARY:Юг', 'DTSTART:20261213T090000Z', 'LOCATION:' + 'Адрес'.repeat(60)],
  );
  const fetch = caldavMock(...discovery(), multistatus(propertyResponse(calendar + 'event.ics',
    '<cal:calendar-data><![CDATA[' + events + ']]></cal:calendar-data>')));
  const result = await reader(fetch)(now);
  expect(result.map(event => event.title)).toEqual(['Север', 'Юг']);
  for (const event of result) expect(event).not.toHaveProperty('location');
});

test('creates the same opaque calendar UID that read returns for the saved resource', async () => {
  const createdFetch = caldavMock(...writerDiscovery(ownedCalendar(calendar, 'Личный')), new Response(null, { status: 201 }));
  const created = await calendarWriter(createdFetch).create(createInput);
  expect(created).toMatchObject({ calendarUid: expect.stringMatching(/^[a-f0-9]{64}$/) });
  const [rawUrl, request] = createdFetch.mock.calls.at(-1)!;
  const path = new URL(String(rawUrl)).pathname;
  const readFetch = caldavMock(...discovery(), multistatus(resource(path, String(request?.body))));
  await expect(reader(readFetch)(now)).resolves.toEqual([created]);
  expect(JSON.stringify(created)).not.toContain('human4ai-');
});

test('can select a numbered resource even when another calendar reuses the same iCalendar UID', async () => {
  const firstHref = calendar + 'tea.ics';
  const another = home + 'another/';
  const secondHref = another + 'tea.ics';
  const discoveryWithTwo = () => writerDiscovery(ownedCalendar(calendar, 'Личный'), ownedCalendar(another, 'Другой'));
  const readFetch = caldavMock(...discoveryWithTwo(), multistatus(resource(firstHref)), multistatus(resource(secondHref)));
  const events = await reader(readFetch)(now);
  const { calendarUid } = events[1];
  expect(calendarUid).toMatch(/^[a-f0-9]{64}$/);
  expect(calendarUid).not.toBe(events[0].calendarUid);
  const fetch = caldavMock(...discoveryWithTwo(), multistatus(resource(firstHref)), multistatus(resource(secondHref)),
    new Response(eventData, { headers: { etag: '"current"' } }), new Response(null, { status: 204 }));
  const selection = { ...removeInput, startAt: teaEvent.startAt, endAt: teaEvent.endAt, location: null, calendarUid };
  await expect(calendarWriter(fetch).remove(selection)).resolves.toMatchObject({ status: 'deleted', event: { calendarUid } });
  expect(fetch.mock.calls.at(-1)?.[1]?.method).toBe('DELETE');
  expect(String(fetch.mock.calls.at(-1)?.[0])).toBe(shard + secondHref);
});

test('requires exact end time and location for a numbered fallback snapshot', async () => {
  const href = calendar + 'tea.ics';
  const data = eventData.replace('END:VEVENT', 'LOCATION:У другого входа\r\nEND:VEVENT');
  const fetch = caldavMock(...writerDiscovery(ownedCalendar(calendar, 'Личный')), multistatus(resource(href, data)));
  const selection = { ...removeInput, startAt: teaEvent.startAt, endAt: teaEvent.endAt, location: null };
  await expect(calendarWriter(fetch).remove(selection)).resolves.toEqual({ status: 'not_found' });
  expect(fetch.mock.calls.at(-1)?.[1]?.method).toBe('REPORT');

  const endMismatch = caldavMock(...writerDiscovery(ownedCalendar(calendar, 'Личный')), multistatus(resource(href)));
  const changedEnd = { ...selection, endAt: teaEvent.endAt + 60000 };
  await expect(calendarWriter(endMismatch).remove(changedEnd))
    .resolves.toEqual({ status: 'not_found' });
  expect(endMismatch.mock.calls.at(-1)?.[1]?.method).toBe('REPORT');
});

test('does not delete a numbered resource when the UID changed between REPORT and GET', async () => {
  const href = calendar + 'tea.ics';
  const visible = caldavMock(...discovery(), multistatus(resource(href)));
  const events = await reader(visible)(now);
  const fetch = caldavMock(...writerDiscovery(ownedCalendar(calendar, 'Личный')), multistatus(resource(href)),
    new Response(eventData.replace('UID:private-0', 'UID:different'), { headers: { etag: '"current"' } }));
  const selection = { ...removeInput, calendarUid: events[0].calendarUid };
  await expect(calendarWriter(fetch).remove(selection)).resolves.toEqual({ status: 'protected' });
  expect(fetch.mock.calls.at(-1)?.[1]?.method).toBe('GET');
});
