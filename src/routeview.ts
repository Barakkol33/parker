/**
 * Draws the route so it can be read:
 *  - every pass is shifted to the right of its driving direction, and repeated
 *    passes on the same street shift further out, so they never sit on top of each other;
 *  - colour runs from blue (start) to orange (end); dashed = only driving through;
 *  - an animation drives a car along the route and lights up the trail behind it.
 */
import L from 'leaflet';
import { bearing, type LatLng } from './geo';
import { edgeGeometry, type Graph } from './graph';
import type { SearchPlan } from './search';

export interface Piece {
  edge: number;
  /** centre-line geometry */
  pts: LatLng[];
  /** offset from the centre line, pixels to the right of the driving direction */
  offset: number;
  /** distance along the route at the start / end of this piece */
  d0: number;
  d1: number;
  scan: boolean;
  /** offset geometry for the current zoom */
  shown: L.LatLng[];
  line?: L.Polyline;
}

const BASE_OFFSET = 4;
const PASS_OFFSET = 5;

export function buildPieces(g: Graph, plan: SearchPlan): Piece[] {
  const passes = new Map<number, number>();
  const pieces: Piece[] = [];
  let d = 0;
  for (const leg of plan.legs) {
    leg.edges.forEach((eid, i) => {
      const seg = g.edges[eid].seg;
      const pass = passes.get(seg) ?? 0;
      passes.set(seg, pass + 1);
      const length = g.edges[eid].length;
      pieces.push({
        edge: eid,
        pts: edgeGeometry(g, eid),
        offset: BASE_OFFSET + PASS_OFFSET * pass,
        d0: d,
        d1: d + length,
        scan: i === leg.edges.length - 1 && leg.target.kind === 'seg',
        shown: [],
      });
      d += length;
    });
  }
  return pieces;
}

/** Blue → purple → orange along the route. */
export function progressColor(t: number): string {
  const hue = 230 - 205 * Math.max(0, Math.min(1, t));
  return `hsl(${hue.toFixed(0)}, 85%, ${(38 + 10 * t).toFixed(0)}%)`;
}

/** Shift a polyline sideways by `px` screen pixels (positive = right of travel). */
function offsetLine(map: L.Map, pts: LatLng[], px: number): L.LatLng[] {
  const P = pts.map((p) => map.latLngToLayerPoint([p.lat, p.lon]));
  const normal = (a: L.Point, b: L.Point) => {
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const len = Math.hypot(dx, dy) || 1;
    // screen y points down, so (-dy, dx) is the right-hand side
    return [-dy / len, dx / len];
  };
  return P.map((p, i) => {
    const n1 = i > 0 ? normal(P[i - 1], p) : null;
    const n2 = i < P.length - 1 ? normal(p, P[i + 1]) : null;
    let nx = (n1?.[0] ?? 0) + (n2?.[0] ?? 0);
    let ny = (n1?.[1] ?? 0) + (n2?.[1] ?? 0);
    const len = Math.hypot(nx, ny) || 1;
    nx /= len;
    ny /= len;
    // keep the width at corners, but cap the spike on sharp turns
    const ref = n1 ?? n2!;
    const scale = px / Math.max(0.5, nx * ref[0] + ny * ref[1]);
    return map.layerPointToLatLng(L.point(p.x + nx * scale, p.y + ny * scale));
  });
}

function lineLength(pts: L.LatLng[]): number {
  let s = 0;
  for (let i = 1; i < pts.length; i++) s += pts[i - 1].distanceTo(pts[i]);
  return s;
}

/** Point and heading at fraction `f` along a polyline. */
function along(pts: L.LatLng[], f: number): { p: L.LatLng; heading: number } {
  const total = lineLength(pts);
  let target = f * total;
  for (let i = 1; i < pts.length; i++) {
    const step = pts[i - 1].distanceTo(pts[i]);
    if (target <= step || i === pts.length - 1) {
      const t = step ? Math.min(1, target / step) : 0;
      const a = pts[i - 1];
      const b = pts[i];
      const p = L.latLng(a.lat + (b.lat - a.lat) * t, a.lng + (b.lng - a.lng) * t);
      return { p, heading: bearing({ lat: a.lat, lon: a.lng }, { lat: b.lat, lon: b.lng }) };
    }
    target -= step;
  }
  return { p: pts[0], heading: 0 };
}

export class RouteView {
  private layer = L.layerGroup();
  private arrows = L.layerGroup();
  private pieces: Piece[] = [];
  private total = 0;
  private carMarker?: L.Marker;
  private raf = 0;
  private lastT = 0;
  /** distance along the route shown by the animation; null = not animating */
  private progress: number | null = null;
  playing = false;
  /** route meters per real second at 1x */
  private baseSpeed = 300;
  speed = 1;
  onProgress?: (fraction: number, playing: boolean) => void;

  constructor(private map: L.Map) {
    this.layer.addTo(map);
    this.arrows.addTo(map);
    map.on('zoomend', () => this.reproject());
  }

  set(pieces: Piece[]) {
    this.stop();
    this.layer.clearLayers();
    this.arrows.clearLayers();
    this.pieces = pieces;
    this.total = pieces.length ? pieces[pieces.length - 1].d1 : 0;
    // the whole route takes ~40 s at 1x, but never faster than 300 m/s
    this.baseSpeed = Math.max(300, this.total / 40);
    for (const pc of pieces) {
      pc.line = L.polyline([], {
        color: progressColor(pc.d0 / (this.total || 1)),
        weight: pc.scan ? 4 : 3,
        dashArray: pc.scan ? undefined : '6 6',
        opacity: 0.95,
        lineCap: 'butt',
      }).addTo(this.layer);
    }
    this.reproject();
  }

  bounds(): L.LatLngBounds | null {
    if (!this.pieces.length) return null;
    const b = L.latLngBounds([]);
    for (const pc of this.pieces) for (const p of pc.pts) b.extend([p.lat, p.lon]);
    return b;
  }

  /** Recompute pixel offsets for the current zoom. */
  private reproject() {
    if (!this.pieces.length) return;
    for (const pc of this.pieces) {
      pc.shown = offsetLine(this.map, pc.pts, pc.offset);
      pc.line!.setLatLngs(pc.shown);
    }
    this.drawArrows();
    this.paint();
  }

  private drawArrows() {
    this.arrows.clearLayers();
    // roughly one arrow per 70 screen pixels of route
    const metersPerPx =
      40075016 * Math.cos((this.map.getCenter().lat * Math.PI) / 180) / 2 ** (this.map.getZoom() + 8);
    const every = Math.max(40, 70 * metersPerPx);
    let next = every / 2;
    for (const pc of this.pieces) {
      const len = pc.d1 - pc.d0;
      while (next <= pc.d1 && len > 0) {
        const { p, heading } = along(pc.shown, (next - pc.d0) / len);
        L.marker(p, {
          interactive: false,
          icon: L.divIcon({
            className: 'arrow',
            html: `<span style="transform: rotate(${heading - 90}deg); color: ${progressColor(next / this.total)}">➤</span>`,
            iconSize: [14, 14],
          }),
        }).addTo(this.arrows);
        next += every;
      }
    }
  }

  /** Dim what the animation has not reached yet, highlight the trail. */
  private paint() {
    const p = this.progress;
    for (const pc of this.pieces) {
      const reached = p === null || pc.d0 < p;
      pc.line!.setStyle({ opacity: reached ? 0.95 : 0.18, weight: (pc.scan ? 4 : 3) + (p !== null && reached ? 1 : 0) });
    }
    if (p === null) {
      this.carMarker?.remove();
      this.carMarker = undefined;
      return;
    }
    const pc = this.pieces.find((x) => x.d1 >= p) ?? this.pieces[this.pieces.length - 1];
    const { p: at, heading } = along(pc.shown, pc.d1 > pc.d0 ? (p - pc.d0) / (pc.d1 - pc.d0) : 1);
    const html = `<span style="transform: rotate(${heading - 90}deg)">➤</span>`;
    if (!this.carMarker) {
      this.carMarker = L.marker(at, {
        interactive: false,
        zIndexOffset: 1000,
        icon: L.divIcon({ className: 'anim-car', html, iconSize: [26, 26] }),
      }).addTo(this.map);
    } else {
      this.carMarker.setLatLng(at);
      const el = this.carMarker.getElement()?.firstElementChild as HTMLElement | null;
      if (el) el.style.transform = `rotate(${heading - 90}deg)`;
    }
  }

  play() {
    if (!this.pieces.length) return;
    if (this.progress === null || this.progress >= this.total) this.progress = 0;
    this.playing = true;
    this.lastT = performance.now();
    const tick = (t: number) => {
      if (!this.playing) return;
      const dt = Math.min(0.1, (t - this.lastT) / 1000);
      this.lastT = t;
      this.progress = Math.min(this.total, this.progress! + dt * this.baseSpeed * this.speed);
      this.paint();
      if (this.progress >= this.total) this.playing = false;
      this.onProgress?.(this.progress / this.total, this.playing);
      if (this.playing) this.raf = requestAnimationFrame(tick);
    };
    this.raf = requestAnimationFrame(tick);
    this.onProgress?.(this.progress / this.total, true);
  }

  pause() {
    this.playing = false;
    cancelAnimationFrame(this.raf);
    this.onProgress?.(this.fraction(), false);
  }

  /** Jump to a fraction of the route (0..1). */
  seek(f: number) {
    this.progress = Math.max(0, Math.min(1, f)) * this.total;
    this.paint();
    this.onProgress?.(this.fraction(), this.playing);
  }

  /** End the animation and show the full route again. */
  stop() {
    this.playing = false;
    cancelAnimationFrame(this.raf);
    this.progress = null;
    if (this.pieces.length) this.paint();
    this.onProgress?.(0, false);
  }

  fraction(): number {
    return this.progress === null || !this.total ? 0 : this.progress / this.total;
  }
}

