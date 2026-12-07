import type { LatLng } from './geo';

export interface Place extends LatLng {
  label: string;
}

/** Address search via Nominatim (OSM). Called on submit only, per Nominatim usage policy. */
export async function geocode(query: string): Promise<Place[]> {
  const url = new URL('https://nominatim.openstreetmap.org/search');
  url.searchParams.set('format', 'jsonv2');
  url.searchParams.set('q', query);
  url.searchParams.set('countrycodes', 'il');
  url.searchParams.set('limit', '5');
  url.searchParams.set('accept-language', 'he');
  const res = await fetch(url);
  if (!res.ok) throw new Error(`חיפוש הכתובת נכשל (${res.status})`);
  const data: { lat: string; lon: string; display_name: string }[] = await res.json();
  return data.map((d) => ({ lat: +d.lat, lon: +d.lon, label: d.display_name }));
}
