import { haversine, type LatLng } from './geo';
import { edgeGeometry, type Graph } from './graph';
import type { SearchPlan } from './search';

export interface RoutePoint extends LatLng {
  /** cumulative distance along the route, meters */
  d: number;
  name: string;
  /** true on the edge that scans a target (vs. just driving through) */
  scan: boolean;
}

/** The plan as a dense polyline with street names and cumulative distance. */
export function flattenRoute(g: Graph, plan: SearchPlan): RoutePoint[] {
  const pts: RoutePoint[] = [];
  let d = 0;
  for (const leg of plan.legs) {
    leg.edges.forEach((eid, i) => {
      const name = g.segments[g.edges[eid].seg].name;
      const scan = i === leg.edges.length - 1 && leg.target.kind === 'seg';
      for (const p of edgeGeometry(g, eid)) {
        const last = pts[pts.length - 1];
        if (last) {
          const step = haversine(last, p);
          if (step < 0.1) continue;
          d += step;
        }
        pts.push({ lat: p.lat, lon: p.lon, d, name, scan });
      }
    });
  }
  return pts;
}

/** Google Maps directions link that follows the route through up to 9 waypoints. */
export function googleMapsUrl(route: RoutePoint[]): string {
  const fmt = (p: LatLng) => `${p.lat.toFixed(6)},${p.lon.toFixed(6)}`;
  const end = route[route.length - 1];
  const total = end.d;
  const waypoints: string[] = [];
  const n = 9;
  for (let k = 1; k <= n; k++) {
    const target = (total * k) / (n + 1);
    const p = route.find((q) => q.d >= target);
    if (p) waypoints.push(fmt(p));
  }
  const url = new URL('https://www.google.com/maps/dir/');
  url.searchParams.set('api', '1');
  url.searchParams.set('origin', fmt(route[0]));
  url.searchParams.set('destination', fmt(end));
  url.searchParams.set('waypoints', waypoints.join('|'));
  url.searchParams.set('travelmode', 'driving');
  return url.toString();
}

export interface NavState {
  index: number;
  position: LatLng;
  street: string;
  nextStreet: string;
  toNext: number;
  remaining: number;
  offRoute: boolean;
}

/** Follows the GPS along the route; never jumps far ahead (routes overlap themselves). */
export class Navigator {
  private watchId: number | null = null;
  private index = 0;
  private wakeLock: { release(): Promise<void> } | null = null;

  constructor(
    private route: RoutePoint[],
    private onUpdate: (s: NavState) => void,
    private onError: (msg: string) => void,
  ) {}

  async start() {
    if (!('geolocation' in navigator)) {
      this.onError('הדפדפן לא תומך במיקום');
      return;
    }
    try {
      // keep the screen on while driving, where supported
      const wl = (navigator as unknown as { wakeLock?: { request(t: string): Promise<{ release(): Promise<void> }> } }).wakeLock;
      this.wakeLock = (await wl?.request('screen')) ?? null;
    } catch {
      /* optional */
    }
    this.watchId = navigator.geolocation.watchPosition(
      (pos) => this.update({ lat: pos.coords.latitude, lon: pos.coords.longitude }),
      (err) => this.onError(`שגיאת מיקום: ${err.message}`),
      { enableHighAccuracy: true, maximumAge: 2000, timeout: 20000 },
    );
  }

  stop() {
    if (this.watchId !== null) navigator.geolocation.clearWatch(this.watchId);
    this.watchId = null;
    void this.wakeLock?.release();
    this.wakeLock = null;
  }

  update(p: LatLng) {
    const r = this.route;
    // search a window ahead of the current progress (≈ 400 m)
    let best = this.index;
    let bestD = Infinity;
    const from = Math.max(0, this.index - 3);
    for (let i = from; i < r.length && r[i].d <= r[this.index].d + 400; i++) {
      const dd = haversine(p, r[i]);
      if (dd < bestD) {
        bestD = dd;
        best = i;
      }
    }
    this.index = Math.max(this.index, best);
    const cur = r[this.index];
    let j = this.index;
    while (j < r.length && (r[j].name === cur.name || !r[j].name)) j++;
    const next = r[Math.min(j, r.length - 1)];
    this.onUpdate({
      index: this.index,
      position: p,
      street: cur.name,
      nextStreet: j < r.length ? next.name : '',
      toNext: next.d - cur.d,
      remaining: r[r.length - 1].d - cur.d,
      offRoute: bestD > 60,
    });
  }
}
