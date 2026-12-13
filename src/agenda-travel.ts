import type { AgendaPlace } from './agenda-maps';

export async function resolveCalendarPlace(
  title: string, resolve: (query: string) => Promise<AgendaPlace | undefined>,
): Promise<{ title: string; place?: AgendaPlace }> {
  const markers = [...title.matchAll(/(?:,\s*|\s+)(?:на|во?)\s+/giu)];
  for (const marker of markers.slice(-2)) {
    const event = title.slice(0, marker.index).replace(/[\s,]+$/u, '');
    const query = title.slice(marker.index + marker[0].length).trim();
    if (!event || query.length < 3) continue;
    const place = await resolve(query).catch(() => undefined);
    if (place?.name && place.name.length <= 256 && !/[\x00-\x1f\x7f]/u.test(place.name)) return { title: event, place };
  }
  return { title };
}
