import { describe, expect, it } from 'vitest';
import { planSearchRoute, routeEdges } from '../src/search';
import { applyStreetBays, findLargeLots, type ParkingFeature } from '../src/parking';
import { grid, nodeId, ORIGIN, STEP } from './fixtures';

const center = nodeId(3, 3);
const scans = (plan: ReturnType<typeof planSearchRoute>) =>
  plan.legs.filter((l) => l.target.kind === 'seg');

describe('planSearchRoute', () => {
  it('covers every parkable segment inside the radius', () => {
    const { graph } = grid(7);
    const plan = planSearchRoute(graph, center, center, [], { radius: 300 });
    const driven = new Set(routeEdges(plan).map((e) => graph.edges[e].seg));
    for (const sid of plan.segRing.keys()) expect(driven.has(sid)).toBe(true);
    expect(plan.unreachable).toEqual([]);
  });

  it('scans rings in ascending order', () => {
    const { graph } = grid(7);
    const plan = planSearchRoute(graph, center, center, [], { radius: 300, ringWidth: 100 });
    const rings = scans(plan).map((l) => l.ring);
    expect(rings).toEqual([...rings].sort((a, b) => a - b));
    expect(new Set(rings).size).toBeGreaterThan(1);
  });

  it('only drives edges that exist (one-way respected) and the route is continuous', () => {
    const { graph } = grid(7, (r) => (r % 2 ? { oneway: 'yes' } : {}), (c) => (c % 2 ? { oneway: '-1' } : {}));
    const plan = planSearchRoute(graph, center, nodeId(0, 0), [], { radius: 300 });
    const edges = routeEdges(plan);
    expect(edges.length).toBeGreaterThan(0);
    expect(graph.edges[edges[0]].from).toBe(nodeId(0, 0));
    for (let i = 1; i < edges.length; i++) {
      expect(graph.edges[edges[i]].from).toBe(graph.edges[edges[i - 1]].to);
    }
  });

  it('scans streets with parking bays before other streets in the same ring', () => {
    const { graph } = grid(7, (r) => (r === 4 ? { 'parking:both': 'lane' } : {}));
    const plan = planSearchRoute(graph, center, center, [], { radius: 400, ringWidth: 200 });
    for (const ring of new Set(scans(plan).map((l) => l.ring))) {
      const inRing = scans(plan).filter((l) => l.ring === ring);
      const scores = inRing.map((l) => graph.segments[(l.target as { seg: number }).seg].score);
      expect(scores).toEqual([...scores].sort((a, b) => b - a));
    }
    expect(scans(plan).some((l) => graph.segments[(l.target as { seg: number }).seg].score === 2)).toBe(true);
  });

  it('does not target streets where parking is forbidden', () => {
    const { graph } = grid(7, (r) => (r === 3 ? { 'parking:both': 'no' } : {}));
    const plan = planSearchRoute(graph, center, center, [], { radius: 300 });
    for (const l of scans(plan)) {
      expect(graph.segments[(l.target as { seg: number }).seg].score).toBeGreaterThan(0);
    }
  });

  it('marks separately mapped bays on the nearest street', () => {
    const { graph } = grid(5);
    const bay: ParkingFeature = {
      osmId: 'way/1',
      tags: { amenity: 'parking', parking: 'street_side' },
      points: [],
      center: { lat: ORIGIN.lat + 0.00005, lon: ORIGIN.lon + STEP * 0.6 },
    };
    expect(applyStreetBays(graph, [bay])).toBe(1);
    const seg = graph.segments.find((s) => s.score === 2)!;
    expect(seg.wayId).toBe(1000);
  });
});

describe('large lots and priority', () => {
  const lotsFor = (graph: ReturnType<typeof grid>['graph']) => {
    const near: ParkingFeature = {
      osmId: 'node/1',
      tags: { amenity: 'parking', capacity: '120', name: 'near' },
      points: [{ lat: ORIGIN.lat + 3 * STEP, lon: ORIGIN.lon + 4 * STEP * 1.18 }],
      center: { lat: ORIGIN.lat + 3 * STEP, lon: ORIGIN.lon + 4 * STEP * 1.18 },
    };
    const far: ParkingFeature = { ...near, osmId: 'node/2', tags: { ...near.tags, name: 'far' },
      center: { lat: ORIGIN.lat + 6 * STEP, lon: ORIGIN.lon + 6 * STEP * 1.18 } };
    const small: ParkingFeature = { ...near, osmId: 'node/3', tags: { amenity: 'parking', capacity: '10' } };
    const lots = findLargeLots(graph, [far, near, small]);
    expect(lots.map((l) => l.name).sort()).toEqual(['far', 'near']);
    return lots;
  };
  const lotLegs = (plan: ReturnType<typeof planSearchRoute>) =>
    plan.legs.map((l, i) => ({ l, i })).filter(({ l }) => l.target.kind === 'lot');

  it('streets first: lots come after all street scans, nearest lot first', () => {
    const { graph } = grid(7);
    const lots = lotsFor(graph);
    const plan = planSearchRoute(graph, center, center, lots, { radius: 700, priority: 'streets' });
    const ll = lotLegs(plan);
    expect(ll.length).toBe(2);
    expect(ll[0].i).toBeGreaterThan(Math.max(...scans(plan).map((l) => plan.legs.indexOf(l))));
    expect(lots[(ll[0].l.target as { lot: number }).lot].name).toBe('near');
  });

  it('lots first: lots come before any street scan, nearest lot first', () => {
    const { graph } = grid(7);
    const lots = lotsFor(graph);
    const plan = planSearchRoute(graph, center, center, lots, { radius: 700, priority: 'lots' });
    const ll = lotLegs(plan);
    expect(ll.map((x) => x.i)).toEqual([0, 1]);
    expect(lots[(ll[0].l.target as { lot: number }).lot].name).toBe('near');
  });

  it('mixed: each lot is visited within its own ring', () => {
    const { graph } = grid(7);
    const lots = lotsFor(graph);
    const plan = planSearchRoute(graph, center, center, lots, { radius: 700, priority: 'mixed' });
    const rings = plan.legs.map((l) => l.ring);
    expect(rings).toEqual([...rings].sort((a, b) => a - b));
    expect(lotLegs(plan).length).toBe(2);
  });
});
