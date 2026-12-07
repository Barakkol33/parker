import { haversine, polylineLength, type LatLng } from './geo';
import { streetParkingScore } from './parking';

export type Tags = Record<string, string>;

export interface RawWay {
  id: number;
  nodes: number[];
  tags: Tags;
}

/** A street piece between two intersections. The unit the search has to cover. */
export interface Segment {
  id: number;
  wayId: number;
  name: string;
  tags: Tags;
  nodes: number[];
  geometry: LatLng[];
  length: number;
  /** Directed edges that drive along this segment (1 for one-way, 2 for two-way). */
  edges: number[];
  /** 2 = parking bays / marked street parking, 1 = unknown, 0 = parking not allowed. */
  score: number;
}

export interface Edge {
  id: number;
  seg: number;
  from: number;
  to: number;
  length: number;
  /** true when driving in the direction the segment's nodes are listed. */
  forward: boolean;
}

export interface Graph {
  coords: Map<number, LatLng>;
  segments: Segment[];
  edges: Edge[];
  /** node -> outgoing directed edge ids */
  out: Map<number, number[]>;
  /** node -> segments touching it (ignores direction; used for walking distance) */
  touching: Map<number, number[]>;
}

/** 0 = both directions, 1 = forward only, -1 = backward only. */
export function onewayDir(tags: Tags): 0 | 1 | -1 {
  const v = tags.oneway;
  if (v === '-1' || v === 'reverse') return -1;
  if (v === 'yes' || v === '1' || v === 'true') return 1;
  if (v === 'no') return 0;
  if (tags.junction === 'roundabout' || tags.junction === 'circular') return 1;
  if (tags.highway === 'motorway') return 1;
  return 0;
}

/** Split ways at intersections into segments and build a directed graph. */
export function buildGraph(ways: RawWay[], coords: Map<number, LatLng>): Graph {
  const uses = new Map<number, number>();
  for (const w of ways) {
    for (const n of w.nodes) uses.set(n, (uses.get(n) ?? 0) + 1);
  }

  const g: Graph = { coords, segments: [], edges: [], out: new Map(), touching: new Map() };
  const addTo = (m: Map<number, number[]>, k: number, v: number) => {
    const arr = m.get(k);
    if (arr) arr.push(v);
    else m.set(k, [v]);
  };

  for (const w of ways) {
    const nodes = w.nodes.filter((n) => coords.has(n));
    if (nodes.length < 2) continue;
    const dir = onewayDir(w.tags);
    const score = streetParkingScore(w.tags);
    let start = 0;
    for (let i = 1; i < nodes.length; i++) {
      const isLast = i === nodes.length - 1;
      if (!isLast && (uses.get(nodes[i]) ?? 0) < 2) continue;
      const segNodes = nodes.slice(start, i + 1);
      start = i;
      const geometry = segNodes.map((n) => coords.get(n)!);
      const length = polylineLength(geometry);
      if (length < 0.5) continue;
      const seg: Segment = {
        id: g.segments.length,
        wayId: w.id,
        name: w.tags.name ?? w.tags['name:he'] ?? '',
        tags: w.tags,
        nodes: segNodes,
        geometry,
        length,
        edges: [],
        score,
      };
      g.segments.push(seg);
      const a = segNodes[0];
      const b = segNodes[segNodes.length - 1];
      addTo(g.touching, a, seg.id);
      addTo(g.touching, b, seg.id);
      const addEdge = (from: number, to: number, forward: boolean) => {
        const e: Edge = { id: g.edges.length, seg: seg.id, from, to, length, forward };
        g.edges.push(e);
        seg.edges.push(e.id);
        addTo(g.out, from, e.id);
      };
      if (dir >= 0) addEdge(a, b, true);
      if (dir <= 0) addEdge(b, a, false);
    }
  }
  return g;
}

export function edgeGeometry(g: Graph, edgeId: number): LatLng[] {
  const e = g.edges[edgeId];
  const geo = g.segments[e.seg].geometry;
  return e.forward ? geo : [...geo].reverse();
}

/** Minimal binary heap keyed by number. */
export class MinHeap {
  private keys: number[] = [];
  private vals: number[] = [];
  get size() {
    return this.keys.length;
  }
  push(key: number, val: number) {
    const k = this.keys;
    const v = this.vals;
    k.push(key);
    v.push(val);
    let i = k.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (k[p] <= k[i]) break;
      [k[p], k[i]] = [k[i], k[p]];
      [v[p], v[i]] = [v[i], v[p]];
      i = p;
    }
  }
  pop(): [number, number] {
    const k = this.keys;
    const v = this.vals;
    const top: [number, number] = [k[0], v[0]];
    const lk = k.pop()!;
    const lv = v.pop()!;
    if (k.length > 0) {
      k[0] = lk;
      v[0] = lv;
      let i = 0;
      for (;;) {
        const l = 2 * i + 1;
        const r = l + 1;
        let m = i;
        if (l < k.length && k[l] < k[m]) m = l;
        if (r < k.length && k[r] < k[m]) m = r;
        if (m === i) break;
        [k[m], k[i]] = [k[i], k[m]];
        [v[m], v[i]] = [v[i], v[m]];
        i = m;
      }
    }
    return top;
  }
}

export interface ShortestPaths {
  source: number;
  dist: Map<number, number>;
  /** node -> edge id used to reach it */
  prev: Map<number, number>;
}

/** Driving shortest paths from `source` (respects one-way streets). */
export function shortestPaths(g: Graph, source: number): ShortestPaths {
  const dist = new Map<number, number>([[source, 0]]);
  const prev = new Map<number, number>();
  const heap = new MinHeap();
  heap.push(0, source);
  while (heap.size) {
    const [d, u] = heap.pop();
    if (d > (dist.get(u) ?? Infinity)) continue;
    for (const eid of g.out.get(u) ?? []) {
      const e = g.edges[eid];
      const nd = d + e.length;
      if (nd < (dist.get(e.to) ?? Infinity)) {
        dist.set(e.to, nd);
        prev.set(e.to, eid);
        heap.push(nd, e.to);
      }
    }
  }
  return { source, dist, prev };
}

/** Edge ids of the shortest path from sp.source to `target`, or null if unreachable. */
export function pathTo(g: Graph, sp: ShortestPaths, target: number): number[] | null {
  if (!sp.dist.has(target)) return null;
  const path: number[] = [];
  let n = target;
  while (n !== sp.source) {
    const eid = sp.prev.get(n)!;
    path.push(eid);
    n = g.edges[eid].from;
  }
  return path.reverse();
}

/** Network (walking) distance from `source` to every node, ignoring one-way rules. */
export function networkDistances(g: Graph, source: number): Map<number, number> {
  const dist = new Map<number, number>([[source, 0]]);
  const heap = new MinHeap();
  heap.push(0, source);
  while (heap.size) {
    const [d, u] = heap.pop();
    if (d > (dist.get(u) ?? Infinity)) continue;
    for (const sid of g.touching.get(u) ?? []) {
      const s = g.segments[sid];
      const a = s.nodes[0];
      const v = a === u ? s.nodes[s.nodes.length - 1] : a;
      const nd = d + s.length;
      if (nd < (dist.get(v) ?? Infinity)) {
        dist.set(v, nd);
        heap.push(nd, v);
      }
    }
  }
  return dist;
}

/** Nearest graph node (intersection / dead end) to a point. */
export function nearestNode(g: Graph, p: LatLng): number {
  let best = -1;
  let bestD = Infinity;
  for (const n of g.touching.keys()) {
    const d = haversine(p, g.coords.get(n)!);
    if (d < bestD) {
      bestD = d;
      best = n;
    }
  }
  return best;
}
