import axios from 'axios';
import { Readable } from 'node:stream';
import { SocksProxyAgent } from 'socks-proxy-agent';
import ICAL from 'ical.js';
import { SaxesParser } from 'saxes';

const dav = 'DAV:';
const caldav = 'urn:ietf:params:xml:ns:caldav';
const origin = new URL('https://caldav.icloud.com/');
const agendaZone = 'Asia/Yekaterinburg';
const maxDocumentBytes = 2 * 1024 * 1024;
const maxCalendars = 48;
const eventsPerDay = 300;
const maxRedirects = 3;
const props = 'xmlns:d="' + dav + '" xmlns:c="' + caldav + '"';

export interface AgendaEvent {
  title: string;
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
  method: 'PROPFIND' | 'REPORT'; body: string; signal: AbortSignal; redirect: 'manual'; headers: Record<string, string>;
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
    if (typeof response.headers.location === 'string') responseHeaders.set('location', response.headers.location);
    if (response.status !== 207) {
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

async function findCalendars(read: DavReader) {
  const root = await read(origin, 'PROPFIND', '0', propfind('<d:current-user-principal/>'));
  const principalLinks = links(property(root.responses.flatMap(row => successfulProperties(row)), dav, 'current-user-principal'));
  if (principalLinks.length !== 1) throw new CalendarReadError('Ambiguous iCloud Calendar principal');
  const principal = await read(appleURL(principalLinks[0], root.url), 'PROPFIND', '0', propfind('<c:calendar-home-set/>'));
  const homes = links(property(principal.responses.flatMap(row => successfulProperties(row)), caldav, 'calendar-home-set'));
  if (homes.length > 4) throw new CalendarReadError('Too many iCloud Calendar homes');
  const calendars = new Map<string, URL>();
  for (const home of homes) {
    const collection = await read(appleURL(home, principal.url), 'PROPFIND', '1',
      propfind('<d:resourcetype/><c:supported-calendar-component-set/>'));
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
      calendars.set(url.href, url);
      if (calendars.size > maxCalendars) throw new CalendarReadError('Too many iCloud calendars');
    }
    if (!confirmedHome) throw new CalendarReadError('Missing iCloud Calendar home collection response');
  }
  return [...calendars.values()];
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

function reportQuery(start: number, end: number) {
  const window = `start="${davDate(start)}" end="${davDate(end)}"`;
  const fieldList = ['SUMMARY', 'STATUS', 'DTSTART', 'DTEND', 'DURATION', 'RRULE', 'RDATE', 'EXRULE', 'EXDATE'];
  const fields = fieldList.map(field => `<c:prop name="${field}"/>`).join('');
  return `<c:calendar-query ${props}><d:prop><c:calendar-data>`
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

function normalizeEvent(component: Component, start: number, end: number): AgendaEvent | undefined {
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
  return { title, startAt, endAt, allDay: startDate.isDate };
}

function readEvents(text: string, start: number, end: number) {
  try {
    const document = new ICAL.Component(ICAL.parse(text.trim()));
    if (document.name !== 'vcalendar') throw new CalendarReadError('Invalid iCloud Calendar event document');
    const components = document.getAllSubcomponents('vevent');
    if (!components.length) throw new CalendarReadError('Missing iCloud Calendar event components');
    return components.flatMap(component => {
      const event = normalizeEvent(component, start, end);
      return event ? [event] : [];
    });
  } catch (error) {
    if (error instanceof CalendarReadError) throw error;
    throw new CalendarReadError('Could not parse iCloud Calendar events');
  }
}

async function readDay(read: DavReader, at: Date) {
  const { start, end } = dayWindow(at);
  const calendars = await findCalendars(read);
  const body = reportQuery(start, end);
  const events: AgendaEvent[] = [];
  for (let offset = 0; offset < calendars.length; offset += 6) {
    const reports = await Promise.all(calendars.slice(offset, offset + 6).map(url => read(url, 'REPORT', '1', body)));
    for (const report of reports) {
      for (const row of report.responses) {
        const data = property(successfulProperties(row, true), caldav, 'calendar-data')?.text;
        if (!data?.trim()) throw new CalendarReadError('Missing CalDAV calendar data');
        events.push(...readEvents(data, start, end));
      }
    }
  }
  return events.sort((a, b) => a.startAt - b.startAt || a.endAt - b.endAt || a.title.localeCompare(b.title)).slice(0, eventsPerDay);
}

export function makeICloudCalendarReader(
  env: NodeJS.ProcessEnv,
  { fetch: fetcher, timeoutMs = 7000 }: ReaderOptions = {},
): ((at: Date) => Promise<AgendaEvent[]>) | undefined {
  const username = env.ICLOUD_CALENDAR_USERNAME?.trim();
  const password = env.ICLOUD_CALENDAR_APP_PASSWORD?.trim();
  if (!username || !password) return;
  const proxy = env.ICLOUD_CALENDAR_SOCKS_PROXY?.trim();
  let transport: DavFetch | undefined = fetcher;
  return async at => {
    if (/[:\x00-\x20\x7f]/.test(username) || /[\x00-\x20\x7f]/.test(password)) {
      throw new CalendarReadError('Invalid iCloud Calendar credentials');
    }
    const authorization = 'Basic ' + Buffer.from(username + ':' + password).toString('base64');
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), timeoutMs);
    try {
      transport ??= proxy ? socksFetch(proxy) : globalThis.fetch;
      return await readDay(davReader(transport, authorization, controller.signal), at);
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
