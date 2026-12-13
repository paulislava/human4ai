import type { AgendaPlace } from './agenda-maps';

function validPlace(place: AgendaPlace | undefined): place is AgendaPlace {
  return !!place?.name && place.name.length <= 256 && !/[\x00-\x1f\x7f]/u.test(place.name);
}

export async function resolveCalendarPlace(
  title: string, resolve: (query: string) => Promise<AgendaPlace | undefined>,
): Promise<{ title: string; place?: AgendaPlace }> {
  const prefix = /^(?:на|во?)\s+(.+?)(?:,\s+|\s+(?=(?:встреч[аеуы]|завтрак|обед|ужин|совещани[ея]|созвон|концерт|поход|мероприяти[ея]|событи[ея])(?:\s|$)))(.+)$/iu.exec(title);
  if (prefix) {
    const query = prefix[1].trim();
    const event = prefix[2].trim();
    if (query.length >= 3 && event) {
      const place = await resolve(query).catch(() => undefined);
      if (validPlace(place)) {
        return { title: event, place };
      }
    }
  }
  const markers = [...title.matchAll(/(?:,\s*|\s+)(?:на|во?)\s+/giu)];
  for (const marker of markers.slice(-2)) {
    const event = title.slice(0, marker.index).replace(/[\s,]+$/u, '');
    const query = title.slice(marker.index + marker[0].length).trim();
    if (!event || query.length < 3) continue;
    const place = await resolve(query).catch(() => undefined);
    if (validPlace(place)) return { title: event, place };
  }
  return { title };
}
