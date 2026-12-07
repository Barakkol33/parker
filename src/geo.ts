export interface LatLng {
  lat: number;
  lon: number;
}

const EARTH_R = 6371008.8;
const toRad = (d: number) => (d * Math.PI) / 180;

/** Great-circle distance in meters. */
export function haversine(a: LatLng, b: LatLng): number {
  const dLat = toRad(b.lat - a.lat);
  const dLon = toRad(b.lon - a.lon);
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLon / 2) ** 2;
  return 2 * EARTH_R * Math.asin(Math.min(1, Math.sqrt(h)));
}

/** Local equirectangular projection to meters around `origin` (fine for a few km). */
export function toXY(p: LatLng, origin: LatLng): [number, number] {
  const x = toRad(p.lon - origin.lon) * EARTH_R * Math.cos(toRad(origin.lat));
  const y = toRad(p.lat - origin.lat) * EARTH_R;
  return [x, y];
}

export function polylineLength(line: LatLng[]): number {
  let s = 0;
  for (let i = 1; i < line.length; i++) s += haversine(line[i - 1], line[i]);
  return s;
}

/** Shortest distance in meters from a point to a polyline. */
export function pointToPolylineDist(p: LatLng, line: LatLng[]): number {
  if (line.length === 1) return haversine(p, line[0]);
  let best = Infinity;
  for (let i = 1; i < line.length; i++) {
    const [ax, ay] = toXY(line[i - 1], p);
    const [bx, by] = toXY(line[i], p);
    const dx = bx - ax;
    const dy = by - ay;
    const len2 = dx * dx + dy * dy;
    let t = len2 === 0 ? 0 : -(ax * dx + ay * dy) / len2;
    t = Math.max(0, Math.min(1, t));
    const cx = ax + t * dx;
    const cy = ay + t * dy;
    best = Math.min(best, Math.hypot(cx, cy));
  }
  return best;
}

/** Area in square meters of a polygon ring (shoelace on a local projection). */
export function polygonArea(ring: LatLng[]): number {
  if (ring.length < 3) return 0;
  const o = ring[0];
  let s = 0;
  for (let i = 0; i < ring.length; i++) {
    const [x1, y1] = toXY(ring[i], o);
    const [x2, y2] = toXY(ring[(i + 1) % ring.length], o);
    s += x1 * y2 - x2 * y1;
  }
  return Math.abs(s) / 2;
}

export function centroid(points: LatLng[]): LatLng {
  let lat = 0;
  let lon = 0;
  for (const p of points) {
    lat += p.lat;
    lon += p.lon;
  }
  return { lat: lat / points.length, lon: lon / points.length };
}

/** Compass bearing in degrees (0 = north, clockwise). */
export function bearing(a: LatLng, b: LatLng): number {
  const [x, y] = toXY(b, a);
  return ((Math.atan2(x, y) * 180) / Math.PI + 360) % 360;
}
