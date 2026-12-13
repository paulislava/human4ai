import axios from 'axios';
import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';
import { SocksProxyAgent } from 'socks-proxy-agent';
import ICAL from 'ical.js';
import { SaxesParser } from 'saxes';

const dav = 'DAV:';
const caldav = 'urn:ietf:params:xml:ns:caldav';
const calendarServer = 'http://calendarserver.org/ns/';
const origin = new URL('https://caldav.icloud.com/');
const agendaZone = 'Asia/Yekaterinburg';
const maxDocumentBytes = 2 * 1024 * 1024;
const maxCalendars = 48;
const eventsPerDay = 300;
const maxLocationLength = 256;
const maxRedirects = 3;
const props = 'xmlns:d="' + dav + '" xmlns:c="' + caldav + '"';

export interface AgendaEvent {
  title: string;
  calendarUid?: string;
  location?: string;
  startAt: number;
  endAt: number;
  allDay: boolean;
}

interface ReaderOptions {
  fetch?: typeof fetch;
  timeoutMs?: number;
}

interface Element {
  namespace: string;
  name: string;
  text: string;
  children: Element[];
  attributes: Map<string, string>;
}

class CalendarReadError extends Error {}

function appleURL(value: string, base: URL) {
  let target;
  try { target = new URL(value, base); } catch { throw new CalendarReadError('Invalid iCloud Calendar URL'); }
  if (target.protocol !== 'https:' || target.port || target.username || target.password || target.search || target.hash ||
      !/^(?:p\d{2,3}-)?caldav\.icloud\.com$/.test(target.hostname)) {
    throw new CalendarReadError('Untrusted iCloud Calendar URL');
  }
  return target;
}

async function readDocument(response: Response) {
  try {
    const reader = response.body?.getReader();
    if (!reader) throw new CalendarReadError('Missing CalDAV response body');
    let bytes = 0;
    let text = '';
    const decoder = new TextDecoder('utf-8', { fatal: true });
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) return text + decoder.decode();
      bytes += chunk.value.length;
      if (bytes > maxDocumentBytes) throw new CalendarReadError('CalDAV response is too large');
      text += decoder.decode(chunk.value, { stream: true });
    }
  } catch (error) {
    if (error instanceof CalendarReadError) throw error;
    throw new CalendarReadError('Could not read CalDAV response');
  }
}

function multistatus(text: string) {
  let root: Element | undefined;
  const inside: Element[] = [];
  const parser = new SaxesParser({ xmlns: true });
  parser.on('doctype', () => { throw new CalendarReadError('Unexpected CalDAV XML declaration'); });
  parser.on('opentag', tag => {
    if (inside.length >= 32) throw new CalendarReadError('CalDAV XML nesting limit exceeded');
    const node: Element = {
      namespace: tag.uri, name: tag.local, text: '', children: [],
      attributes: new Map(Object.values(tag.attributes).filter(attr => !attr.uri).map(attr => [attr.local, attr.value])),
    };
    const parent = inside.at(-1);
    if (parent) parent.children.push(node);
    else root = node;
    inside.push(node);
  });
  const append = (value: string) => {
    const parent = inside.at(-1);
    if (parent) parent.text += value;
  };
  parser.on('text', append);
  parser.on('cdata', append);
  parser.on('closetag', () => { inside.pop(); });
  try { parser.write(text).close(); } catch { throw new CalendarReadError('Invalid CalDAV XML response'); }
  if (!root || root.namespace !== dav || root.name !== 'multistatus') {
    throw new CalendarReadError('Invalid CalDAV multistatus response');
  }
  if (root.children.some(node => node.namespace !== dav || !['response', 'responsedescription'].includes(node.name))) {
    throw new CalendarReadError('Unexpected CalDAV multistatus element');
  }
  return children(root, dav, 'response');
}

function children(node: Element, namespace: string, name: string) {
  return node.children.filter(child => child.namespace === namespace && child.name === name);
}

function child(node: Element, namespace: string, name: string) {
  return children(node, namespace, name)[0];
}

function statusCode(node?: Element) {
  const match = /^HTTP\/\d(?:\.\d)?\s+(\d{3})(?:\s|$)/.exec(node?.text.trim() ?? '');
  if (!match) throw new CalendarReadError('Missing or invalid CalDAV status');
  return +match[1];
}

function successfulProperties(response: Element, strict = false) {
  const status = child(response, dav, 'status');
  if (status) {
    const result = statusCode(status);
    if (result < 200 || result >= 300) throw new CalendarReadError('CalDAV resource returned HTTP ' + result);
  }
  const propstats = children(response, dav, 'propstat');
  if (!propstats.length) throw new CalendarReadError('Missing CalDAV properties');
  return propstats.flatMap(propstat => {
    const code = statusCode(child(propstat, dav, 'status'));
    if (code === 404 && !strict) return [];
    if (code < 200 || code >= 300) throw new CalendarReadError('CalDAV property returned HTTP ' + code);
    const prop = child(propstat, dav, 'prop');
    if (!prop) throw new CalendarReadError('Invalid CalDAV property response');
    return prop.children;
  });
}

function property(nodes: Element[], namespace: string, name: string) {
  return nodes.find(node => node.namespace === namespace && node.name === name);
}

function links(property?: Element) {
  const values = property ? children(property, dav, 'href').map(link => link.text.trim()) : [];
  if (!values.length || values.some(value => !value)) throw new CalendarReadError('Missing iCloud Calendar discovery URL');
  return values;
}

type DavReader = (url: URL, method: 'PROPFIND' | 'REPORT', depth: '0' | '1', body: string) =>
  Promise<{ url: URL; responses: Element[] }>;

type DavFetch = (url: URL, options: {
  method: 'PROPFIND' | 'REPORT' | 'GET' | 'PUT' | 'DELETE'; body?: string;
  signal: AbortSignal; redirect: 'manual'; headers: Record<string, string>;
}) => Promise<Response>;

function socksFetch(proxy: string): DavFetch {
  const endpoint = new URL(proxy);
  if (endpoint.protocol !== 'socks5h:' || !['127.0.0.1', '[::1]'].includes(endpoint.hostname) ||
      !endpoint.port || endpoint.username || endpoint.password || endpoint.pathname || endpoint.search || endpoint.hash) {
    throw new CalendarReadError('Invalid iCloud Calendar SOCKS endpoint');
  }
  const agent = new SocksProxyAgent(endpoint);
  return async (url, { method, body, signal, headers }) => {
    const response = await axios.request<Readable>({
      url: url.href, method, data: body, signal, headers, httpsAgent: agent, proxy: false,
      maxRedirects: 0, validateStatus: () => true, responseType: 'stream',
    });
    const responseHeaders = new Headers();
    for (const name of ['location', 'etag']) {
      const value = response.headers[name];
      if (typeof value === 'string') responseHeaders.set(name, value);
    }
    if (response.status !== 207 && !(method === 'GET' && response.status === 200)) {
      response.data.destroy();
      return new Response(null, { status: response.status, headers: responseHeaders });
    }
    const stream = Readable.toWeb(response.data) as ReadableStream<Uint8Array>;
    return new Response(stream, { status: response.status, headers: responseHeaders });
  };
}

function davReader(fetcher: DavFetch, authorization: string, signal: AbortSignal): DavReader {
  return async (url, method, depth, body) => {
    for (let redirects = 0; redirects <= maxRedirects; redirects += 1) {
      // Apple can redirect discovery to an account shard. Recheck every hop before attaching the credential.
      url = appleURL(url.href, origin);
      const response = await fetcher(url, {
        method, body, signal, redirect: 'manual',
        headers: { Authorization: authorization, Depth: depth, 'Content-Type': 'application/xml; charset=utf-8' },
      });
      if ([301, 302, 307, 308].includes(response.status)) {
        const location = response.headers.get('location');
        if (response.body) void response.body.cancel().catch(() => undefined);
        if (!location || redirects === maxRedirects) throw new CalendarReadError('Invalid iCloud Calendar redirect');
        url = appleURL(location, url);
        continue;
      }
      if (response.status !== 207) {
        if (response.body) void response.body.cancel().catch(() => undefined);
        throw new CalendarReadError('iCloud Calendar returned HTTP ' + response.status);
      }
      return { url, responses: multistatus(await readDocument(response)) };
    }
    throw new CalendarReadError('Too many iCloud Calendar redirects');
  };
}

const propfind = (body: string) => `<d:propfind ${props}><d:prop>${body}</d:prop></d:propfind>`;

type Calendar = { url: URL; name?: string; canCreate?: boolean; canDelete?: boolean };

function sameResource(first: URL, second: URL) {
  return first.origin === second.origin && first.pathname.replace(/\/$/, '') === second.pathname.replace(/\/$/, '');
}

function calendarRights(nodes: Element[], resourceType: Element, url: URL, principal: URL) {
  const invite = property(nodes, calendarServer, 'invite');
  if (resourceType.children.some(node => node.namespace === calendarServer &&
      ['shared-owner', 'shared', 'subscribed'].includes(node.name)) ||
      property(nodes, calendarServer, 'shared-url') || invite?.children.length) return;
  const ownerProperty = property(nodes, dav, 'owner');
  const owner = ownerProperty && child(ownerProperty, dav, 'href')?.text.trim();
  const privileges = property(nodes, dav, 'current-user-privilege-set');
  if (!owner || !privileges) return;
  const ownerURL = appleURL(owner, url);
  // iCloud can serve the principal path on the shard hosting this calendar.
  const calendarPrincipal = new URL(principal.pathname, url);
  if (!sameResource(ownerURL, principal) && !sameResource(ownerURL, calendarPrincipal)) return;
  const grants = children(privileges, dav, 'privilege');
  const has = (name: string) => grants.some(grant => child(grant, dav, name));
  return { canCreate: has('all') || has('bind'), canDelete: has('all') || has('unbind') };
}

async function findCalendars(read: DavReader, writable = false) {
  const root = await read(origin, 'PROPFIND', '0', propfind('<d:current-user-principal/>'));
  const principalLinks = links(property(root.responses.flatMap(row => successfulProperties(row)), dav, 'current-user-principal'));
  if (principalLinks.length !== 1) throw new CalendarReadError('Ambiguous iCloud Calendar principal');
  const principal = await read(appleURL(principalLinks[0], root.url), 'PROPFIND', '0',
    propfind('<c:calendar-home-set/>' + (writable ? '<c:schedule-inbox-URL/>' : '')));
  const principalProperties = principal.responses.flatMap(row => successfulProperties(row));
  const homes = links(property(principalProperties, caldav, 'calendar-home-set'));
  const inboxProperty = property(principalProperties, caldav, 'schedule-inbox-URL');
  const inboxHref = inboxProperty && child(inboxProperty, dav, 'href')?.text.trim();
  const inbox = inboxHref ? appleURL(inboxHref, principal.url) : undefined;
  if (homes.length > 4) throw new CalendarReadError('Too many iCloud Calendar homes');
  const calendars = new Map<string, Calendar>();
  for (const home of homes) {
    const collection = await read(appleURL(home, principal.url), 'PROPFIND', '1',
      propfind('<d:resourcetype/><c:supported-calendar-component-set/>'
        + (writable ? '<d:displayname/><d:owner/><d:current-user-privilege-set/>'
          + '<cs:invite xmlns:cs="' + calendarServer + '"/><cs:shared-url xmlns:cs="' + calendarServer + '"/>' : '')));
    const homePath = collection.url.pathname.replace(/\/$/, '');
    let confirmedHome = false;
    for (const row of collection.responses) {
      const nodes = successfulProperties(row);
      const resourceType = property(nodes, dav, 'resourcetype');
      if (!resourceType) throw new CalendarReadError('Missing iCloud Calendar resource type');
      const href = child(row, dav, 'href')?.text.trim();
      if (!href) throw new CalendarReadError('Missing iCloud Calendar collection URL');
      const url = appleURL(href, collection.url);
      if (url.origin === collection.url.origin && url.pathname.replace(/\/$/, '') === homePath &&
          child(resourceType, dav, 'collection')) {
        confirmedHome = true;
      }
      if (!child(resourceType, caldav, 'calendar')) continue;
      const supported = property(nodes, caldav, 'supported-calendar-component-set');
      if (supported && !children(supported, caldav, 'comp').some(comp => comp.attributes.get('name') === 'VEVENT')) continue;
      const name = writable ? property(nodes, dav, 'displayname')?.text.trim() : undefined;
      const rights = writable ? calendarRights(nodes, resourceType, url, principal.url) : undefined;
      calendars.set(url.href, { url, name, ...rights });
      if (calendars.size > maxCalendars) throw new CalendarReadError('Too many iCloud calendars');
    }
    if (!confirmedHome) throw new CalendarReadError('Missing iCloud Calendar home collection response');
  }
  return { calendars: [...calendars.values()], inbox };
}

type Time = InstanceType<typeof ICAL.Time>;
type Component = InstanceType<typeof ICAL.Component>;
type ICalProperty = InstanceType<typeof ICAL.Property>;

interface WallTime {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
}

const zoneFormatter = (timeZone: string) => new Intl.DateTimeFormat('en-CA', {
  timeZone, calendar: 'gregory', numberingSystem: 'latn', hourCycle: 'h23',
  year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
});
const agendaFormatter = zoneFormatter(agendaZone);

function clockTime(epoch: number, formatter: Intl.DateTimeFormat): WallTime {
  const value = Object.fromEntries(formatter.formatToParts(epoch).map(part => [part.type, +part.value]));
  return { year: value.year, month: value.month, day: value.day, hour: value.hour, minute: value.minute, second: value.second };
}

function wallUTC(time: WallTime) {
  return Date.UTC(time.year, time.month - 1, time.day, time.hour, time.minute, time.second);
}

function zonedTime(time: WallTime, formatter: Intl.DateTimeFormat) {
  const wall = wallUTC(time);
  let epoch = wall;
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const delta = wall - wallUTC(clockTime(epoch, formatter));
    if (delta === 0) return epoch;
    epoch += delta;
  }
  throw new CalendarReadError('Invalid iCloud Calendar wall time');
}

function dayWindow(at: Date) {
  const local = clockTime(at.getTime(), agendaFormatter);
  const midnight = { ...local, hour: 0, minute: 0, second: 0 };
  const next = new Date(wallUTC({ ...midnight, day: midnight.day + 1 }));
  return {
    start: zonedTime(midnight, agendaFormatter),
    end: zonedTime({ ...midnight, year: next.getUTCFullYear(), month: next.getUTCMonth() + 1, day: next.getUTCDate() }, agendaFormatter),
  };
}

function eventTime(value: Time, timeZone?: string) {
  if (value.isDate) {
    const { year, month, day } = value;
    return zonedTime({ year, month, day, hour: 0, minute: 0, second: 0 }, agendaFormatter);
  }
  if (value.zone !== ICAL.Timezone.localTimezone) return value.toUnixTime() * 1000;
  return zonedTime(value, timeZone && timeZone !== agendaZone ? zoneFormatter(timeZone) : agendaFormatter);
}

const davDate = (epoch: number) => new Date(epoch).toISOString().replace(/[:-]|\.000/g, '');

function reportQuery(start: number, end: number, withEtag = false) {
  const window = `start="${davDate(start)}" end="${davDate(end)}"`;
  const fieldList = ['SUMMARY', 'UID', 'LOCATION', 'STATUS', 'DTSTART', 'DTEND', 'DURATION', 'RRULE', 'RDATE', 'EXRULE', 'EXDATE'];
  const fields = fieldList.map(field => `<c:prop name="${field}"/>`).join('');
  return `<c:calendar-query ${props}><d:prop>${withEtag ? '<d:getetag/>' : ''}<c:calendar-data>`
    + `<c:comp name="VCALENDAR"><c:comp name="VEVENT">${fields}</c:comp></c:comp><c:expand ${window}/>`
    + '</c:calendar-data></d:prop><c:filter><c:comp-filter name="VCALENDAR"><c:comp-filter name="VEVENT">'
    + `<c:time-range ${window}/></c:comp-filter></c:comp-filter></c:filter></c:calendar-query>`;
}

function eventDate(property: ICalProperty) {
  const raw: unknown = property.toJSON()[3];
  const date = property.getFirstValue();
  // iCal.js can normalize out-of-range fields. Reject changes to the original date or clock.
  if (typeof raw !== 'string' || !(date instanceof ICAL.Time) ||
      raw.replace(/Z$/, '') !== date.toString().replace(/Z$/, '')) {
    throw new CalendarReadError('Invalid iCloud Calendar event date');
  }
  return date;
}

function calendarLocation(value: unknown) {
  if (typeof value !== 'string') return;
  const location = value.replace(/[\x00-\x1f\x7f]+/gu, ' ').trim();
  return location && location.length <= maxLocationLength ? location : undefined;
}

function eventUid(resource: URL | undefined, value: unknown) {
  if (!resource || typeof value !== 'string' || !value || value.length > 512 || /[\x00-\x1f\x7f]/u.test(value)) return;
  const path = resource.pathname.split('/').map(decodeURIComponent);
  return createHash('sha256').update('human4ai-caldav-event\0').update(JSON.stringify([path, value])).digest('hex');
}

function normalizeEvent(component: Component, start: number, end: number, resource?: URL): AgendaEvent | undefined {
  if (String(component.getFirstPropertyValue('status')).toUpperCase() === 'CANCELLED') return;
  if (['rrule', 'rdate', 'exrule', 'exdate'].some(field => component.hasProperty(field))) {
    throw new CalendarReadError('iCloud Calendar did not expand recurrence');
  }
  const event = new ICAL.Event(component);
  const title = String(event.summary ?? '').replace(/[\x00-\x1f\x7f]/g, ' ').trim().slice(0, 192);
  if (!title) return;
  const startProperty = component.getFirstProperty('dtstart');
  if (!startProperty) throw new CalendarReadError('Missing iCloud Calendar event start date');
  const endProperty = component.getFirstProperty('dtend');
  const startDate = eventDate(startProperty);
  const endDate = endProperty ? eventDate(endProperty) : event.endDate;
  const startZone = startProperty.getFirstParameter('tzid');
  const endZone = endProperty ? endProperty.getFirstParameter('tzid') : startZone;
  const startAt = eventTime(startDate, typeof startZone === 'string' ? startZone : undefined);
  const endAt = eventTime(endDate, typeof endZone === 'string' ? endZone : undefined);
  if (!Number.isSafeInteger(startAt) || !Number.isSafeInteger(endAt) || endAt < startAt) {
    throw new CalendarReadError('Invalid iCloud Calendar event dates');
  }
  if (startAt >= end || (endAt <= start && startAt !== start)) return;
  const location = calendarLocation(component.getFirstPropertyValue('location'));
  const calendarUid = eventUid(resource, component.getFirstPropertyValue('uid'));
  return {
    title, startAt, endAt, allDay: startDate.isDate,
    ...(location ? { location } : {}),
    ...(calendarUid ? { calendarUid } : {}),
  };
}

function readEvents(text: string, start: number, end: number, resource?: URL) {
  try {
    const document = new ICAL.Component(ICAL.parse(text.trim()));
    if (document.name !== 'vcalendar') throw new CalendarReadError('Invalid iCloud Calendar event document');
    const components = document.getAllSubcomponents('vevent');
    if (!components.length) throw new CalendarReadError('Missing iCloud Calendar event components');
    return components.flatMap(component => {
      const event = normalizeEvent(component, start, end, resource);
      return event ? [event] : [];
    });
  } catch (error) {
    if (error instanceof CalendarReadError) throw error;
    throw new CalendarReadError('Could not parse iCloud Calendar events');
  }
}

async function readDay(read: DavReader, at: Date) {
  const { start, end } = dayWindow(at);
  const { calendars } = await findCalendars(read);
  const body = reportQuery(start, end);
  const events: AgendaEvent[] = [];
  for (let offset = 0; offset < calendars.length; offset += 6) {
    const reports = await Promise.all(calendars.slice(offset, offset + 6).map(({ url }) => read(url, 'REPORT', '1', body)));
    for (const report of reports) {
      for (const row of report.responses) {
        const data = property(successfulProperties(row, true), caldav, 'calendar-data')?.text;
        if (!data?.trim()) throw new CalendarReadError('Missing CalDAV calendar data');
        const href = child(row, dav, 'href')?.text.trim();
        const resource = href ? readableResource(href, report.url) : undefined;
        events.push(...readEvents(data, start, end, resource));
      }
    }
  }
  return events.sort((a, b) => a.startAt - b.startAt || a.endAt - b.endAt || a.title.localeCompare(b.title)).slice(0, eventsPerDay);
}

function calendarConnection(
  env: NodeJS.ProcessEnv,
  { fetch: fetcher, timeoutMs = 7000 }: ReaderOptions,
) {
  const username = env.ICLOUD_CALENDAR_USERNAME?.trim();
  const password = env.ICLOUD_CALENDAR_APP_PASSWORD?.trim();
  if (!username || !password) return;
  const proxy = env.ICLOUD_CALENDAR_SOCKS_PROXY?.trim();
  let transport: DavFetch | undefined = fetcher;
  return async <T>(use: (read: DavReader, request: CalendarRequest) => Promise<T>): Promise<T> => {
    if (/[:\x00-\x20\x7f]/.test(username) || /[\x00-\x20\x7f]/.test(password)) {
      throw new CalendarReadError('Invalid iCloud Calendar credentials');
    }
    const authorization = 'Basic ' + Buffer.from(username + ':' + password).toString('base64');
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), timeoutMs);
    try {
      transport ??= proxy ? socksFetch(proxy) : globalThis.fetch;
      const read = davReader(transport, authorization, controller.signal);
      const request: CalendarRequest = (url, method, headers, body) => transport!(appleURL(url.href, origin), {
        method, body, signal: controller.signal, redirect: 'manual', headers: { Authorization: authorization, ...headers },
      });
      return await use(read, request);
    } catch (error) {
      if (controller.signal.aborted) throw new CalendarReadError('iCloud Calendar request timed out');
      if (error instanceof CalendarReadError) throw error;
      throw new CalendarReadError('iCloud Calendar request failed');
    } finally {
      clearTimeout(timeout);
      controller.abort();
    }
  };
}

type CalendarRequest = (url: URL, method: 'GET' | 'PUT' | 'DELETE', headers?: Record<string, string>, body?: string) =>
  Promise<Response>;

export function makeICloudCalendarReader(
  env: NodeJS.ProcessEnv,
  options: ReaderOptions = {},
): ((at: Date) => Promise<AgendaEvent[]>) | undefined {
  const connect = calendarConnection(env, options);
  return connect && (at => connect(read => readDay(read, at)));
}

interface CreateEventInput {
  requestId: string;
  title: string;
  location?: string;
  startAt: number;
  endAt: number;
}
interface RemoveEventInput {
  title: string;
  rangeStart: number;
  rangeEnd: number;
  startAt?: number;
  endAt?: number;
  location?: string | null;
  calendarUid?: string;
}

export interface ICloudCalendarWriter {
  create(input: CreateEventInput): Promise<AgendaEvent>;
  remove(input: RemoveEventInput): Promise<
    { status: 'deleted'; event: AgendaEvent } | { status: 'not_found' | 'ambiguous' | 'protected' }
  >;
}

const validEpoch = (value: number) => Number.isSafeInteger(value) && value >= 0 && value < Date.UTC(10000, 0, 1);
const validTitle = (value: string) =>
  typeof value === 'string' && value.trim() === value && value.length > 0 && value.length <= 192 && !/[\x00-\x1f\x7f]/u.test(value);
const titleKey = (value: string) => value.trim().normalize('NFC').toLocaleLowerCase('ru-RU');
const ifMatchTag = (value?: string | null) => !!value && /^"[\x21\x23-\x7e]{1,512}"$/.test(value);

function collectionPath(url: URL) {
  return url.pathname.replace(/\/?$/, '/');
}

function childResource(href: string, calendar: URL) {
  const path = collectionPath(calendar);
  const url = appleURL(href, new URL(path, calendar));
  if (url.origin !== calendar.origin || !url.pathname.startsWith(path)) {
    throw new CalendarReadError('Invalid iCloud Calendar event URL');
  }
  const name = decodeURIComponent(url.pathname.slice(path.length));
  if (!name || name === '.' || name === '..' || /[/\\%]/u.test(name)) {
    throw new CalendarReadError('Invalid iCloud Calendar event URL');
  }
  return url;
}

function readableResource(href: string, calendar: URL) {
  try {
    return childResource(href, calendar);
  } catch {
    // Keep compatible event metadata when the report does not expose a usable object URL.
    return undefined;
  }
}

function serializedEvent(event: AgendaEvent, uid: string) {
  const calendar = new ICAL.Component('vcalendar');
  calendar.addPropertyWithValue('version', '2.0');
  calendar.addPropertyWithValue('prodid', '-//Human4AI//Calendar//RU');
  const item = new ICAL.Component('vevent');
  item.addPropertyWithValue('uid', uid);
  item.addPropertyWithValue('dtstamp', ICAL.Time.fromJSDate(new Date(), true));
  item.addPropertyWithValue('summary', event.title);
  if (event.location) item.addPropertyWithValue('location', event.location);
  item.addPropertyWithValue('dtstart', ICAL.Time.fromJSDate(new Date(event.startAt), true));
  item.addPropertyWithValue('dtend', ICAL.Time.fromJSDate(new Date(event.endAt), true));
  calendar.addSubcomponent(item);
  return calendar.toString() + '\r\n';
}

function standaloneEvent(data: string) {
  const calendar = new ICAL.Component(ICAL.parse(data.trim()));
  if (calendar.name !== 'vcalendar' || calendar.hasProperty('method')) return;
  const items = calendar.getAllSubcomponents('vevent');
  if (items.length !== 1 || calendar.getAllSubcomponents().some(item => !['vevent', 'vtimezone'].includes(item.name))) return;
  const item = items[0];
  if ([
    'rrule', 'rdate', 'exrule', 'exdate', 'recurrence-id', 'organizer', 'attendee',
    'x-apple-organizer', 'x-apple-attendee',
  ].some(name => item.hasProperty(name))) return;
  return item;
}

function sameEvent(first: AgendaEvent | undefined, second: AgendaEvent) {
  return first !== undefined && first.title === second.title && first.startAt === second.startAt &&
    first.endAt === second.endAt && first.allDay === second.allDay && first.location === second.location &&
    first.calendarUid === second.calendarUid;
}

async function calendarForCreate(read: DavReader, name?: string) {
  const { calendars, inbox } = await findCalendars(read, true);
  const eligible = calendars.filter(calendar => calendar.canCreate && (!name || calendar.name === name));
  if (!name && eligible.length > 1 && inbox) {
    const report = await read(inbox, 'PROPFIND', '0', propfind('<c:schedule-default-calendar-URL/>'));
    const nodes = report.responses.flatMap(row => successfulProperties(row));
    const defaultCalendar = property(nodes, caldav, 'schedule-default-calendar-URL');
    const href = defaultCalendar && child(defaultCalendar, dav, 'href')?.text.trim();
    if (href) {
      const url = appleURL(href, report.url);
      const defaults = eligible.filter(candidate => sameResource(candidate.url, url));
      if (defaults.length === 1) return defaults[0].url;
    }
  }
  if (eligible.length !== 1) throw new CalendarReadError('iCloud Calendar requires one writable personal calendar');
  return eligible[0].url;
}

async function createEvent(read: DavReader, request: CalendarRequest, input: CreateEventInput, name?: string) {
  const { requestId, title, startAt, endAt } = input;
  const location = calendarLocation(input.location);
  if (!/^[a-z0-9-]{16,128}$/i.test(requestId) || !validTitle(title) ||
      !validEpoch(startAt) || !validEpoch(endAt) || endAt <= startAt || startAt % 1000 || endAt % 1000 ||
      (input.location !== undefined && (!location || /[\x00-\x1f\x7f]/u.test(input.location)))) {
    throw new CalendarReadError('Invalid iCloud Calendar event');
  }
  const calendar = await calendarForCreate(read, name);
  const uid = 'human4ai-' + createHash('sha256').update(requestId).digest('hex');
  const resource = childResource(collectionPath(calendar) + uid + '.ics', calendar);
  const event: AgendaEvent = {
    title, startAt, endAt, allDay: false, calendarUid: eventUid(resource, uid), ...(location ? { location } : {}),
  };
  const response = await request(resource, 'PUT',
    { 'Content-Type': 'text/calendar; charset=utf-8', 'If-None-Match': '*' }, serializedEvent(event, uid));
  void response.body?.cancel().catch(() => undefined);
  if (response.status === 201 || response.status === 204) return event;
  if (response.status === 412) {
    // A retry must prove that the reserved resource already stores the same event.
    const existing = await request(resource, 'GET');
    if (existing.status === 200) {
      const item = standaloneEvent(await readDocument(existing));
      if (item?.getFirstPropertyValue('uid') === uid && item.getFirstPropertyValue('summary') === title &&
          sameEvent(normalizeEvent(item, startAt, endAt, resource), event)) return event;
    } else {
      void existing.body?.cancel().catch(() => undefined);
    }
  }
  throw new CalendarReadError('iCloud Calendar create returned HTTP ' + response.status);
}

type EventCandidate = { event: AgendaEvent; calendar: Calendar; resource: URL; etag?: string };

async function eventsForRemoval(read: DavReader, input: RemoveEventInput) {
  const { title, rangeStart, rangeEnd, startAt, endAt, location, calendarUid } = input;
  if (!validTitle(title) || !validEpoch(rangeStart) || !validEpoch(rangeEnd) || rangeEnd <= rangeStart ||
      rangeEnd - rangeStart > 31 * 86400000 || rangeStart % 1000 || rangeEnd % 1000 ||
      (startAt !== undefined && (!validEpoch(startAt) || startAt < rangeStart || startAt >= rangeEnd)) ||
      (endAt !== undefined && (!validEpoch(endAt) || (startAt !== undefined && endAt < startAt))) ||
      (location !== undefined && location !== null && calendarLocation(location) !== location) ||
      (calendarUid !== undefined && (typeof calendarUid !== 'string' || !/^[a-f0-9]{64}$/u.test(calendarUid)))) {
    throw new CalendarReadError('Invalid iCloud Calendar search');
  }
  const { calendars } = await findCalendars(read, true);
  const body = reportQuery(rangeStart, rangeEnd, true);
  const matches: EventCandidate[] = [];
  for (let offset = 0; offset < calendars.length; offset += 6) {
    const reports = await Promise.all(calendars.slice(offset, offset + 6).map(async calendar => {
      const report = await read(calendar.url, 'REPORT', '1', body);
      if (!sameResource(report.url, calendar.url)) throw new CalendarReadError('Unexpected iCloud Calendar search redirect');
      return { calendar, rows: report.responses };
    }));
    for (const { calendar, rows } of reports) {
      for (const row of rows) {
        const data = successfulProperties(row);
        const content = property(data, caldav, 'calendar-data')?.text;
        const href = child(row, dav, 'href')?.text.trim();
        if (!href || !content?.trim()) throw new CalendarReadError('Missing iCloud Calendar event resource');
        const etag = property(data, dav, 'getetag')?.text.trim();
        const resource = childResource(href, calendar.url);
        for (const event of readEvents(content, rangeStart, rangeEnd, resource)) {
          if (titleKey(event.title) !== titleKey(title) ||
              (startAt !== undefined && event.startAt !== startAt) ||
              (endAt !== undefined && event.endAt !== endAt) ||
              (location !== undefined && (event.location ?? null) !== location) ||
              (calendarUid !== undefined && event.calendarUid !== calendarUid)) continue;
          matches.push({ event, calendar, resource, etag });
          if (matches.length > 1) return matches;
        }
      }
    }
  }
  return matches;
}

async function removeEvent(
  read: DavReader, request: CalendarRequest, input: RemoveEventInput,
): ReturnType<ICloudCalendarWriter['remove']> {
  const matches = await eventsForRemoval(read, input);
  if (!matches.length) return { status: 'not_found' };
  if (matches.length > 1) return { status: 'ambiguous' };
  const { calendar, resource, etag, event } = matches[0];
  if (!calendar.canDelete || !etag || !ifMatchTag(etag)) return { status: 'protected' };
  const full = await request(resource, 'GET');
  if (full.status !== 200 || full.headers.get('etag') !== etag) {
    void full.body?.cancel().catch(() => undefined);
    return { status: 'protected' };
  }
  const item = standaloneEvent(await readDocument(full));
  const title = item?.getFirstPropertyValue('summary');
  if (!item || typeof title !== 'string' || titleKey(title) !== titleKey(input.title) ||
      !sameEvent(normalizeEvent(item, input.rangeStart, input.rangeEnd, resource), event)) return { status: 'protected' };
  const deleted = await request(resource, 'DELETE', { 'If-Match': etag });
  void deleted.body?.cancel().catch(() => undefined);
  if ([403, 404, 412].includes(deleted.status)) return { status: 'protected' };
  if (deleted.status !== 200 && deleted.status !== 204) {
    throw new CalendarReadError('iCloud Calendar delete returned HTTP ' + deleted.status);
  }
  return { status: 'deleted', event };
}

export function createICloudCalendarWriter(env: NodeJS.ProcessEnv, options: ReaderOptions = {}): ICloudCalendarWriter | undefined {
  const connect = calendarConnection(env, options);
  const name = env.ICLOUD_CALENDAR_WRITE_NAME?.trim();
  return connect && {
    create: input => connect((read, request) => createEvent(read, request, input, name)),
    remove: input => connect((read, request) => removeEvent(read, request, input)),
  };
}
