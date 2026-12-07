import { describe, expect, it } from 'vitest';
import { coverEuler, transport } from '../src/euler';
import { shortestPaths, buildGraph, type Graph, type ShortestPaths } from '../src/graph';
import { planSearchRoute, routeEdges } from '../src/search';
import { grid, nodeId, ORIGIN, STEP } from './fixtures';

const spOf = (g: Graph) => {
  const cache = new Map<number, ShortestPaths>();
  return (n: number) => cache.get(n) ?? cache.set(n, shortestPaths(g, n)).get(n)!;
};
/** Alternating one-way grid (n even) whose outer ring is a loop, so it is strongly connected. */
const manhattan = (n: number) =>
  grid(n, (r) => ({ oneway: r % 2 ? '-1' : 'yes' }), (c) => ({ oneway: c % 2 ? 'yes' : '-1' }));
const len = (g: Graph, edges: number[]) => edges.reduce((a, e) => a + g.edges[e].length, 0);

describe('transport (min-cost flow)', () => {
  it('finds the cheapest assignment, not the greedy one', () => {
    // greedy would send a->x (1) and then b->y (100); optimum is a->y + b->x = 2 + 2
    const c: Record<string, number> = { '1-10': 1, '1-20': 2, '2-10': 2, '2-20': 100 };
    const r = transport(
      [{ node: 1, supply: 1 }, { node: 2, supply: 1 }],
      [{ node: 10, demand: 1 }, { node: 20, demand: 1 }],
      (s, t) => c[`${s}-${t}`],
    )!;
    const total = r.reduce((a, [s, t, u]) => a + c[`${s}-${t}`] * u, 0);
    expect(total).toBe(4);
  });

  it('returns null when demand cannot be met', () => {
    expect(transport([{ node: 1, supply: 1 }], [{ node: 2, demand: 1 }], () => Infinity)).toBeNull();
  });
});

describe('coverEuler', () => {
  it('drives a one-way block loop with no extra driving', () => {
    // square block, one-way clockwise
    const coords = new Map([
      [1, ORIGIN],
      [2, { lat: ORIGIN.lat + STEP, lon: ORIGIN.lon }],
      [3, { lat: ORIGIN.lat + STEP, lon: ORIGIN.lon + STEP }],
      [4, { lat: ORIGIN.lat, lon: ORIGIN.lon + STEP }],
    ]);
    const g = buildGraph([{ id: 1, nodes: [1, 2, 3, 4, 1], tags: { highway: 'residential', oneway: 'yes' } }], coords);
    // closed way: one segment per side
    const steps = coverEuler(g, 1, g.segments.map((s) => s.id), [], spOf(g))!;
    const edges = steps.flatMap((s) => s.edges);
    expect(steps.length).toBe(g.segments.length);
    expect(len(g, edges)).toBeCloseTo(g.segments.reduce((a, s) => a + s.length, 0), 3);
  });

  it('covers every target with a continuous route on a one-way grid', () => {
    const { graph } = manhattan(6);
    const segs = graph.segments.map((s) => s.id);
    const steps = coverEuler(graph, nodeId(0, 0), segs, [], spOf(graph))!;
    expect(steps).not.toBeNull();
    const edges = steps.flatMap((s) => s.edges);
    const driven = new Set(edges.map((e) => graph.edges[e].seg));
    for (const s of segs) expect(driven.has(s)).toBe(true);
    for (let i = 1; i < edges.length; i++) expect(graph.edges[edges[i]].from).toBe(graph.edges[edges[i - 1]].to);
  });

  it('is never longer than the greedy tour on one-way grids', () => {
    for (const n of [4, 6, 8, 10]) {
      const { graph } = manhattan(n);
      const mid = nodeId(n >> 1, n >> 1);
      const opts = { radius: 400, maxLength: 1e9 };
      const euler = planSearchRoute(graph, mid, nodeId(0, 0), [], { ...opts, method: 'euler' });
      const greedy = planSearchRoute(graph, mid, nodeId(0, 0), [], { ...opts, method: 'greedy' });
      expect(euler.length).toBeLessThanOrEqual(greedy.length + 1);
      const covered = new Set(routeEdges(euler).map((e) => graph.edges[e].seg));
      for (const s of euler.segRing.keys()) expect(covered.has(s)).toBe(true);
    }
  });
});
