import { centroid, type LatLng } from './geo';
import type { RawWay, Tags } from './graph';
import type { ParkingFeature } from './parking';

const ENDPOINTS = [
  'https://overpass-api.de/api/interpreter',
  'https://overpass.private.coffee/api/interpreter',
  'https://overpass.kumi.systems/api/interpreter',
  'https://maps.mail.ru/osm/tools/overpass/api/interpreter',
];

const DRIVABLE =
  '^(primary|secondary|tertiary|unclassified|residential|living_street|primary_link|secondary_link|tertiary_link)$';

export interface AreaData {
  coords: Map<number, LatLng>;
  roads: RawWay[];
  parking: ParkingFeature[];
}

interface OsmElement {
  type: 'node' | 'way' | 'relation';
  id: number;
  lat?: number;
  lon?: number;
  nodes?: number[];
  tags?: Tags;
  center?: { lat: number; lon: number };
}

/**
 * Roads within `roadRadius` (larger, so routes can connect) and parking
 * objects within `parkingRadius` of `p`.
 */
function query(p: LatLng, roadRadius: number, parkingRadius: number): string {
  const at = `${p.lat.toFixed(6)},${p.lon.toFixed(6)}`;
  return `[out:json][timeout:30];
way["highway"~"${DRIVABLE}"]["area"!="yes"]["access"!~"^(private|no)$"]["motor_vehicle"!~"^(private|no)$"](around:${roadRadius},${at})->.roads;
nwr["amenity"="parking"](around:${parkingRadius},${at})->.lots;
.roads out body;
.roads >;
out skel qt;
.lots out body center;
.lots >;
out skel qt;`;
}

const CACHE_TTL = 24 * 3600 * 1000;

export async function fetchArea(
  p: LatLng,
  radius: number,
  onRetry?: (attempt: number) => void,
): Promise<AreaData> {
  const roadRadius = Math.round(radius + 400);
  const key = `parker.area.${p.lat.toFixed(4)},${p.lon.toFixed(4)},${radius}`;
  let elements: OsmElement[] | null = null;
  try {
    const cached = JSON.parse(localStorage.getItem(key) ?? 'null');
    if (cached && Date.now() - cached.t < CACHE_TTL) elements = cached.elements;
  } catch {
    /* ignore bad cache */
  }
  if (!elements) {
    elements = await download(query(p, roadRadius, radius), onRetry);
    try {
      localStorage.setItem(key, JSON.stringify({ t: Date.now(), elements }));
    } catch {
      /* quota: skip caching */
    }
  }
  return parse(elements);
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Try each mirror; when all are busy, back off and try again. */
async function download(q: string, onRetry?: (attempt: number) => void): Promise<OsmElement[]> {
  const errors: string[] = [];
  const delays = [0, 3000, 8000];
  for (let attempt = 0; attempt < delays.length; attempt++) {
    if (delays[attempt]) {
      onRetry?.(attempt);
      await sleep(delays[attempt]);
    }
    for (const url of ENDPOINTS) {
      try {
        const res = await fetch(url, { method: 'POST', body: new URLSearchParams({ data: q }) });
        if (!res.ok) throw new Error(`${new URL(url).host} ${res.status}`);
        // broken mirrors answer 200 with an HTML error page
        const json = await res.json();
        return json.elements as OsmElement[];
      } catch (e) {
        errors.push(String(e));
      }
    }
  }
  throw new Error(`שרתי המפה עמוסים כרגע, נסה שוב בעוד דקה (${errors[errors.length - 1]})`);
}

export function parse(elements: OsmElement[]): AreaData {
  const coords = new Map<number, LatLng>();
  for (const el of elements) {
    if (el.type === 'node' && el.lat !== undefined) coords.set(el.id, { lat: el.lat, lon: el.lon! });
  }
  const roads: RawWay[] = [];
  const parking: ParkingFeature[] = [];
  const seenRoads = new Set<number>();
  for (const el of elements) {
    const tags = el.tags ?? {};
    if (el.type === 'way' && tags.highway && el.nodes && !seenRoads.has(el.id)) {
      seenRoads.add(el.id);
      roads.push({ id: el.id, nodes: el.nodes, tags });
    }
    if (tags.amenity !== 'parking') continue;
    let points: LatLng[] = [];
    if (el.type === 'node') points = [{ lat: el.lat!, lon: el.lon! }];
    else if (el.type === 'way') points = (el.nodes ?? []).map((n) => coords.get(n)).filter((x): x is LatLng => !!x);
    const center = el.center ? { lat: el.center.lat, lon: el.center.lon } : points.length ? centroid(points) : null;
    if (!center) continue;
    // closed way: drop the repeated last node so the ring is a proper polygon
    if (points.length > 2 && el.nodes && el.nodes[0] === el.nodes[el.nodes.length - 1]) points = points.slice(0, -1);
    parking.push({ osmId: `${el.type}/${el.id}`, tags, points, center });
  }
  return { coords, roads, parking };
}
