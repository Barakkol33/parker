import './style.css';
import type { LatLng } from './geo';
import { geocode, type Place } from './geocode';
import { buildGraph, nearestNode, type Graph } from './graph';
import { escapeHtml, lotPopup, ParkerMap } from './map';
import { flattenRoute, googleMapsUrl, Navigator, type RoutePoint } from './navigate';
import { fetchArea, type AreaData } from './overpass';
import { applyStreetBays, findLargeLots, type ParkingLot } from './parking';
import { planSearchRoute, type Priority } from './search';

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

const ui = {
  panel: $('panel'),
  form: $<HTMLFormElement>('search'),
  address: $<HTMLInputElement>('address'),
  results: $<HTMLUListElement>('results'),
  radius: $<HTMLInputElement>('radius'),
  radiusOut: $<HTMLOutputElement>('radius-out'),
  useGps: $<HTMLInputElement>('use-gps'),
  style: $<HTMLSelectElement>('style'),
  status: $<HTMLParagraphElement>('status'),
  summary: $('summary'),
  summaryText: $('summary-text'),
  lots: $<HTMLOListElement>('lots'),
  startNav: $<HTMLButtonElement>('start-nav'),
  gmaps: $<HTMLAnchorElement>('gmaps'),
  nav: $('nav'),
  navStreet: $('nav-street'),
  navNext: $('nav-next'),
  found: $<HTMLButtonElement>('found'),
  stopNav: $<HTMLButtonElement>('stop-nav'),
  whereCar: $<HTMLButtonElement>('where-car'),
  play: $<HTMLButtonElement>('play'),
  seek: $<HTMLInputElement>('seek'),
  speed: $<HTMLSelectElement>('speed'),
  reset: $<HTMLButtonElement>('reset'),
};

const map = new ParkerMap($('map'));

// ---- settings persisted between visits ----
const SETTINGS_KEY = 'parker.settings';
const CAR_KEY = 'parker.car';
const saved = JSON.parse(localStorage.getItem(SETTINGS_KEY) ?? '{}');
if (saved.radius) ui.radius.value = saved.radius;
if (saved.priority) {
  const r = document.querySelector<HTMLInputElement>(`input[name=priority][value=${saved.priority}]`);
  if (r) r.checked = true;
}
if (typeof saved.useGps === 'boolean') ui.useGps.checked = saved.useGps;
if (saved.style) ui.style.value = saved.style;
ui.radiusOut.value = ui.radius.value;

/** Route style → planner options: trade street coverage against driving the same street twice. */
const STYLES = {
  few: { method: 'efficient', minRatio: 0.4 },
  balanced: { method: 'efficient', minRatio: 0.25 },
  all: { method: 'efficient', minRatio: 0.1 },
  rings: { method: 'auto' },
} as const;

const priority = () =>
  (document.querySelector<HTMLInputElement>('input[name=priority]:checked')?.value ?? 'mixed') as Priority;
const saveSettings = () =>
  localStorage.setItem(
    SETTINGS_KEY,
    JSON.stringify({ radius: ui.radius.value, priority: priority(), useGps: ui.useGps.checked, style: ui.style.value }),
  );

function status(msg: string, error = false) {
  ui.status.textContent = msg;
  ui.status.classList.toggle('error', error);
}

// ---- state ----
let place: Place | null = null;
let area: { data: AreaData; radius: number; place: Place } | null = null;
let current: { g: Graph; route: RoutePoint[]; lots: ParkingLot[] } | null = null;
let nav: Navigator | null = null;
let lastPosition: LatLng | null = null;

function getPosition(): Promise<LatLng | null> {
  if (!('geolocation' in navigator)) return Promise.resolve(null);
  return new Promise((resolve) =>
    navigator.geolocation.getCurrentPosition(
      (p) => resolve({ lat: p.coords.latitude, lon: p.coords.longitude }),
      () => resolve(null),
      { enableHighAccuracy: true, timeout: 8000, maximumAge: 60000 },
    ),
  );
}

async function plan() {
  if (!place) return;
  const radius = +ui.radius.value;
  try {
    ui.summary.hidden = true;
    if (!area || area.place !== place || area.radius !== radius) {
      status('טוען רחובות וחניונים מהמפה…');
      area = {
        data: await fetchArea(place, radius, (n) => status(`שרתי המפה עמוסים, מנסה שוב (${n})…`)),
        radius,
        place,
      };
    }
    status('מחשב מסלול…');
    const { data } = area;
    const g = buildGraph(data.roads, data.coords);
    if (!g.segments.length) throw new Error('לא נמצאו רחובות באזור');
    const bays = applyStreetBays(g, data.parking);
    const lots = findLargeLots(g, data.parking);
    const destNode = nearestNode(g, place);

    let startNode = destNode;
    if (ui.useGps.checked) {
      lastPosition = await getPosition();
      // when far away, the nearest node is on the edge of the area, on the side we arrive from
      if (lastPosition) startNode = nearestNode(g, lastPosition);
    }

    const result = planSearchRoute(g, destNode, startNode, lots, {
      radius,
      priority: priority(),
      ...STYLES[ui.style.value as keyof typeof STYLES],
    });
    const route = flattenRoute(g, result);
    current = { g, route, lots };

    map.render(g, result, route, lots, place);

    // coverage and repeats, in meters of street
    const seen = new Set<number>();
    let repeat = 0;
    for (const l of result.legs)
      for (const e of l.edges) {
        if (seen.has(g.edges[e].seg)) repeat += g.edges[e].length;
        seen.add(g.edges[e].seg);
      }
    const targets = [...result.segRing.keys()].filter((s) => g.segments[s].score > 0);
    const targetLen = targets.reduce((a, s) => a + g.segments[s].length, 0);
    const coveredLen = targets.filter((s) => seen.has(s)).reduce((a, s) => a + g.segments[s].length, 0);
    const scanned = targets.filter((s) => seen.has(s)).length;
    const withBays = targets.filter((s) => g.segments[s].score === 2).length;
    const km = (result.length / 1000).toFixed(1);
    const minutes = Math.round((result.length / 1000 / 15) * 60);
    ui.summaryText.innerHTML =
      `מסלול של <b>${km} ק"מ</b> (כ-${minutes} דק' בנסיעה איטית), ` +
      `עובר ב-${scanned} קטעי רחוב (${Math.round((100 * coveredLen) / (targetLen || 1))}% מהרחובות ברדיוס)` +
      (withBays ? `, ${withBays} עם מפרצי חניה` : '') +
      `. נסיעה חוזרת ברחוב שכבר עברת: ${Math.round((100 * repeat) / (result.length || 1))}% מהמסלול` +
      (result.truncated ? '. המסלול קוצר לאורך המקסימלי.' : '.') +
      (bays ? '' : '<br><small>אין באזור מידע על מפרצי חניה ב-OSM – כל הרחובות נסרקים לפי מרחק.</small>');

    ui.lots.innerHTML = '';
    const sorted = [...lots]
      .filter((l) => result.destDist.has(l.node))
      .sort((a, b) => result.destDist.get(a.node)! - result.destDist.get(b.node)!);
    if (!sorted.length) ui.lots.innerHTML = '<li>לא נמצאו חניונים גדולים ברדיוס</li>';
    for (const lot of sorted) {
      const li = document.createElement('li');
      li.innerHTML = lotPopup(lot, result.destDist.get(lot.node));
      li.onclick = () => map.focus(lot.center);
      ui.lots.append(li);
    }

    ui.gmaps.href = route.length > 1 ? googleMapsUrl(route) : '#';
    ui.summary.hidden = false;
    status(route.length > 1 ? '' : 'לא נמצא מסלול – נסה רדיוס גדול יותר', route.length <= 1);
  } catch (e) {
    status(e instanceof Error ? e.message : String(e), true);
  }
}

// ---- address search ----
ui.form.addEventListener('submit', async (ev) => {
  ev.preventDefault();
  ui.results.innerHTML = '';
  status('מחפש כתובת…');
  try {
    const places = await geocode(ui.address.value.trim());
    if (!places.length) return status('הכתובת לא נמצאה', true);
    status(places.length > 1 ? 'בחר את הכתובת המתאימה:' : '');
    if (places.length === 1) return choose(places[0]);
    for (const p of places) {
      const li = document.createElement('li');
      li.innerHTML = escapeHtml(p.label);
      li.onclick = () => choose(p);
      ui.results.append(li);
    }
  } catch (e) {
    status(e instanceof Error ? e.message : String(e), true);
  }
});

function choose(p: Place) {
  ui.results.innerHTML = '';
  ui.address.value = p.label.split(',').slice(0, 2).join(',');
  place = p;
  void plan();
}

ui.radius.addEventListener('input', () => (ui.radiusOut.value = ui.radius.value));
ui.radius.addEventListener('change', () => {
  saveSettings();
  void plan();
});
document.querySelectorAll('input[name=priority]').forEach((r) =>
  r.addEventListener('change', () => {
    saveSettings();
    void plan();
  }),
);
ui.useGps.addEventListener('change', saveSettings);
ui.style.addEventListener('change', () => {
  saveSettings();
  void plan();
});

// ---- navigation ----
ui.startNav.onclick = () => {
  if (!current) return;
  rv.stop();
  const { route } = current;
  nav?.stop();
  nav = new Navigator(
    route,
    (s) => {
      lastPosition = s.position;
      map.showMe(s.position, true);
      map.showProgress(route, s.index);
      ui.navStreet.textContent = s.offRoute ? 'מחוץ למסלול – חזור אליו' : s.street || 'המשך במסלול';
      ui.navNext.textContent =
        (s.nextStreet ? `בעוד ${Math.round(s.toNext)} מ': ${s.nextStreet} · ` : '') +
        `נותרו ${(s.remaining / 1000).toFixed(1)} ק"מ`;
    },
    (msg) => status(msg, true),
  );
  void nav.start();
  ui.nav.hidden = false;
  ui.panel.classList.add('collapsed');
  ui.navStreet.textContent = 'ממתין למיקום…';
  ui.navNext.textContent = '';
};

function stopNav() {
  nav?.stop();
  nav = null;
  ui.nav.hidden = true;
  ui.panel.classList.remove('collapsed');
}
ui.stopNav.onclick = stopNav;

ui.found.onclick = async () => {
  const p = lastPosition ?? (await getPosition());
  stopNav();
  if (p) {
    localStorage.setItem(CAR_KEY, JSON.stringify(p));
    map.showCar(p);
    ui.whereCar.hidden = false;
    status('המיקום של הרכב נשמר. בהצלחה!');
  }
};

const car: LatLng | null = JSON.parse(localStorage.getItem(CAR_KEY) ?? 'null');
if (car) {
  map.showCar(car);
  ui.whereCar.hidden = false;
}
ui.whereCar.onclick = () => {
  const c: LatLng | null = JSON.parse(localStorage.getItem(CAR_KEY) ?? 'null');
  if (c) map.focus(c);
};

// ---- route animation ----
const rv = map.routeView;
rv.onProgress = (f, playing) => {
  ui.seek.value = String(Math.round(f * 1000));
  ui.play.textContent = playing ? '⏸' : '▶';
  ui.play.setAttribute('aria-label', playing ? 'השהה' : 'הפעל');
};
ui.play.onclick = () => (rv.playing ? rv.pause() : rv.play());
ui.seek.addEventListener('input', () => {
  rv.pause();
  rv.seek(+ui.seek.value / 1000);
});
ui.speed.addEventListener('change', () => (rv.speed = +ui.speed.value));
ui.reset.onclick = () => rv.stop();

$('toggle-panel').onclick = () => ui.panel.classList.toggle('collapsed');

if ('serviceWorker' in navigator && import.meta.env.PROD) {
  void navigator.serviceWorker.register('sw.js');
}
