import L from 'leaflet';
import 'leaflet/dist/leaflet.css';
import { bearing, type LatLng } from './geo';
import type { Graph } from './graph';
import type { ParkingLot } from './parking';
import type { SearchPlan } from './search';
import type { RoutePoint } from './navigate';

/** Near rings dark, far rings light. */
export const RING_COLORS = ['#7a0177', '#c51b8a', '#f768a1', '#fa9fb5', '#fcc5c0', '#fde0dd'];
export const ringColor = (r: number) => RING_COLORS[Math.min(r, RING_COLORS.length - 1)];

const ll = (p: LatLng): L.LatLngExpression => [p.lat, p.lon];

export class ParkerMap {
  readonly map: L.Map;
  private layer = L.layerGroup();
  private navLayer = L.layerGroup();
  private me?: L.CircleMarker;
  private car?: L.Marker;

  constructor(el: HTMLElement) {
    this.map = L.map(el, { zoomControl: true }).setView([32.08, 34.78], 13);
    L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
      maxZoom: 19,
      attribution: '&copy; OpenStreetMap contributors',
    }).addTo(this.map);
    this.layer.addTo(this.map);
    this.navLayer.addTo(this.map);
  }

  render(g: Graph, plan: SearchPlan, route: RoutePoint[], lots: ParkingLot[], dest: LatLng) {
    this.layer.clearLayers();
    this.navLayer.clearLayers();

    // streets to scan, coloured by ring; parking bays get a wide green underlay
    for (const [sid, ring] of plan.segRing) {
      const s = g.segments[sid];
      if (s.score === 0) continue;
      const pts = s.geometry.map(ll);
      if (s.score === 2) L.polyline(pts, { color: '#31a354', weight: 11, opacity: 0.45 }).addTo(this.layer);
      L.polyline(pts, { color: ringColor(ring), weight: 4, opacity: 0.8 })
        .bindTooltip(`${s.name || 'רחוב'} · טבעת ${ring + 1}${s.score === 2 ? ' · מפרצי חניה' : ''}`)
        .addTo(this.layer);
    }

    // the route with direction arrows
    if (route.length > 1) {
      L.polyline(route.map(ll), { color: '#08306b', weight: 4, opacity: 0.85 }).addTo(this.layer);
      let next = 60;
      for (let i = 1; i < route.length; i++) {
        if (route[i].d < next) continue;
        const b = bearing(route[i - 1], route[i]);
        L.marker(ll(route[i]), {
          interactive: false,
          icon: L.divIcon({
            className: 'arrow',
            html: `<span style="transform: rotate(${b - 90}deg)">➤</span>`,
            iconSize: [16, 16],
          }),
        }).addTo(this.layer);
        next = route[i].d + 120;
      }
      L.circleMarker(ll(route[0]), { radius: 7, color: '#08306b', fillColor: '#fff', fillOpacity: 1 })
        .bindTooltip('התחלה')
        .addTo(this.layer);
    }

    for (const lot of lots) {
      const walk = plan.destDist.get(lot.node);
      L.marker(ll(lot.center), {
        icon: L.divIcon({ className: 'lot-icon', html: 'P', iconSize: [24, 24] }),
      })
        .bindPopup(lotPopup(lot, walk))
        .addTo(this.layer);
    }

    L.marker(ll(dest), {
      icon: L.divIcon({ className: 'dest-icon', html: '★', iconSize: [28, 28] }),
    })
      .bindTooltip('היעד')
      .addTo(this.layer);

    const bounds = L.latLngBounds([ll(dest)]);
    for (const p of route) bounds.extend(ll(p));
    this.map.fitBounds(bounds, { padding: [20, 20] });
  }

  /** Grey out the driven part of the route during navigation. */
  showProgress(route: RoutePoint[], index: number) {
    this.navLayer.clearLayers();
    if (index > 0) {
      L.polyline(route.slice(0, index + 1).map(ll), { color: '#999', weight: 6, opacity: 0.9 }).addTo(this.navLayer);
    }
  }

  showMe(p: LatLng, follow: boolean) {
    if (!this.me) {
      this.me = L.circleMarker(ll(p), { radius: 8, color: '#fff', weight: 3, fillColor: '#1a73e8', fillOpacity: 1 });
      this.me.addTo(this.map);
    } else this.me.setLatLng(ll(p));
    if (follow) this.map.setView(ll(p), Math.max(this.map.getZoom(), 17));
  }

  showCar(p: LatLng | null) {
    this.car?.remove();
    this.car = undefined;
    if (!p) return;
    this.car = L.marker(ll(p), {
      icon: L.divIcon({ className: 'car-icon', html: '🚗', iconSize: [30, 30] }),
    })
      .bindTooltip('החנית כאן')
      .addTo(this.map);
  }

  focus(p: LatLng) {
    this.map.setView(ll(p), 17);
  }
}

export function lotPopup(lot: ParkingLot, walk?: number): string {
  const kind =
    lot.kind === 'multi-storey' ? 'חניון קומות' : lot.kind === 'underground' ? 'חניון תת-קרקעי' : 'חניון';
  const fee = lot.fee === 'yes' ? 'בתשלום' : lot.fee === 'no' ? 'חינם' : 'תשלום לא ידוע';
  const cap = `${lot.capacityEstimated ? '~' : ''}${lot.capacity} מקומות`;
  const dist = walk !== undefined ? ` · ${Math.round(walk)} מ' הליכה` : '';
  return `<b>${escapeHtml(lot.name || kind)}</b><br>${cap} · ${fee}${dist}`;
}

export function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

