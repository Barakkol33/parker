/**
 * Street coverage as a directed Rural Postman Problem, solved the classic way:
 *
 *   1. every street to scan is a required arc (two-way streets get the direction
 *      that best balances the junctions),
 *   2. separate groups of streets are joined by the cheapest connecting drives,
 *   3. a min-cost flow adds the cheapest extra drives ("deadhead") so that at every
 *      junction you leave as many times as you arrive,
 *   4. the result has an Euler trail: drive it from the start, every arc once.
 *
 * With only one-way streets in one connected group this is the optimal route.
 * Mixed one-way/two-way streets (NP-hard in general) use the balancing heuristic in step 1.
 */
import { pathTo, type Graph, type ShortestPaths } from './graph';

export type CoverTarget = { kind: 'seg'; seg: number } | { kind: 'lot'; node: number };

export interface CoverStep {
  /** Drives from the previous position, ending with the scanned edge (for a segment). */
  edges: number[];
  target: CoverTarget;
}

interface Arc {
  from: number;
  to: number;
  /** real directed edges driven along this arc (empty for the virtual end arcs) */
  edges: number[];
  /** the required segment this arc scans */
  seg?: number;
}

/** Virtual node: the trail starts with X→start and ends with v→X (free), making it a circuit. */
const X = -1;

export function coverEuler(
  g: Graph,
  start: number,
  segs: number[],
  lotNodes: number[],
  sp: (n: number) => ShortestPaths,
): CoverStep[] | null {
  const fromStart = sp(start);

  // ---- 1. required arcs ----
  const arcs: Arc[] = [{ from: X, to: start, edges: [] }];
  const twoWay: number[] = []; // arc indexes that may be flipped
  for (const sid of segs) {
    const options = g.segments[sid].edges.filter((eid) => fromStart.dist.has(g.edges[eid].from));
    if (!options.length) continue; // unreachable
    const e = g.edges[options[0]];
    if (options.length > 1) twoWay.push(arcs.length);
    arcs.push({ from: e.from, to: e.to, edges: [e.id], seg: sid });
  }
  const lots = lotNodes.filter((n) => fromStart.dist.has(n));
  if (arcs.length === 1 && !lots.length) return [];

  const delta = new Map<number, number>(); // out - in
  const bump = (n: number, d: number) => delta.set(n, (delta.get(n) ?? 0) + d);
  const addArc = (a: Arc) => {
    arcs.push(a);
    bump(a.from, 1);
    bump(a.to, -1);
  };
  for (const a of arcs) {
    bump(a.from, 1);
    bump(a.to, -1);
  }

  // orient two-way streets to reduce imbalance
  for (let pass = 0; pass < 6; pass++) {
    let changed = false;
    for (const i of twoWay) {
      const a = arcs[i];
      const du = delta.get(a.from)!;
      const dv = delta.get(a.to)!;
      const gain = Math.abs(du) + Math.abs(dv) - (Math.abs(du - 2) + Math.abs(dv + 2));
      if (gain <= 0) continue;
      const rev = g.segments[a.seg!].edges.map((eid) => g.edges[eid]).find((e) => e.from === a.to)!;
      if (!fromStart.dist.has(rev.from)) continue;
      bump(a.from, -2);
      bump(a.to, 2);
      arcs[i] = { from: rev.from, to: rev.to, edges: [rev.id], seg: a.seg };
      changed = true;
    }
    if (!changed) break;
  }

  // ---- 2. connect separate groups (nearest-neighbour chain from the start) ----
  const parent = new Map<number, number>();
  const find = (n: number): number => {
    let r = n;
    while (parent.has(r) && parent.get(r) !== r) r = parent.get(r)!;
    parent.set(n, r);
    return r;
  };
  const union = (a: number, b: number) => parent.set(find(a), find(b));
  const nodesOf = new Set<number>([start, ...lots]);
  for (const a of arcs) {
    if (a.from === X) continue;
    nodesOf.add(a.from);
    nodesOf.add(a.to);
    union(a.from, a.to);
  }
  const groups = new Map<number, number[]>();
  for (const n of nodesOf) {
    const r = find(n);
    const arr = groups.get(r);
    if (arr) arr.push(n);
    else groups.set(r, [n]);
  }
  if (groups.size > 1) {
    const joined = new Set([find(start)]);
    let rep = start;
    while (joined.size < groups.size) {
      const from = sp(rep);
      let best: number | null = null;
      let bestD = Infinity;
      for (const [r, nodes] of groups) {
        if (joined.has(r)) continue;
        for (const n of nodes) {
          const d = from.dist.get(n);
          if (d !== undefined && d < bestD) {
            bestD = d;
            best = n;
          }
        }
      }
      if (best === null) break; // the rest cannot be reached from here
      addArc({ from: rep, to: best, edges: pathTo(g, from, best)! });
      joined.add(find(best));
      rep = best;
    }
    // drop groups that could not be reached at all
    for (let i = arcs.length - 1; i > 0; i--) {
      const a = arcs[i];
      if (a.seg !== undefined && !joined.has(find(a.from))) {
        bump(a.from, -1);
        bump(a.to, 1);
        arcs.splice(i, 1);
      }
    }
    for (let i = lots.length - 1; i >= 0; i--) if (!joined.has(find(lots[i]))) lots.splice(i, 1);
  }

  // ---- 3. balance with min-cost flow ----
  // nodes with more arrivals than departures must get extra departing drives
  const sources: { node: number; supply: number }[] = [];
  const sinks: { node: number; demand: number }[] = [];
  for (const [n, d] of delta) {
    if (d < 0) sources.push({ node: n, supply: -d });
    else if (d > 0) sinks.push({ node: n, demand: d });
  }
  const flow = transport(sources, sinks, (s, t) =>
    t === X ? 0 : (sp(s).dist.get(t) ?? Infinity),
  );
  if (!flow) return null;
  for (const [s, t, units] of flow) {
    const edges = t === X ? [] : pathTo(g, sp(s), t)!;
    for (let k = 0; k < units; k++) addArc({ from: s, to: t, edges });
  }

  // ---- 4. Euler circuit from X (Hierholzer) ----
  const out = new Map<number, number[]>();
  arcs.forEach((a, i) => {
    const l = out.get(a.from);
    if (l) l.push(i);
    else out.set(a.from, [i]);
  });
  // pop() takes the last: put deadhead first so scanning arcs are preferred
  for (const l of out.values()) l.sort((i, j) => Number(arcs[i].seg !== undefined) - Number(arcs[j].seg !== undefined));
  const circuit: number[] = [];
  const stack: { node: number; arc: number }[] = [{ node: X, arc: -1 }];
  while (stack.length) {
    const top = stack[stack.length - 1];
    const l = out.get(top.node);
    if (l && l.length) {
      const i = l.pop()!;
      stack.push({ node: arcs[i].to, arc: i });
    } else {
      stack.pop();
      if (top.arc >= 0) circuit.push(top.arc);
    }
  }
  circuit.reverse();
  if (circuit.length !== arcs.length) return null; // not connected: should not happen

  // ---- turn the circuit into steps ----
  const steps: CoverStep[] = [];
  const pendingLots = new Set(lots);
  const doneSegs = new Set<number>();
  let buffer: number[] = [];
  if (pendingLots.delete(start)) steps.push({ edges: [], target: { kind: 'lot', node: start } });
  for (const ai of circuit) {
    const a = arcs[ai];
    for (const eid of a.edges) {
      buffer.push(eid);
      const to = g.edges[eid].to;
      if (a.seg !== undefined && !doneSegs.has(a.seg)) {
        doneSegs.add(a.seg);
        steps.push({ edges: buffer, target: { kind: 'seg', seg: a.seg } });
        buffer = [];
      }
      if (pendingLots.delete(to)) {
        steps.push({ edges: buffer, target: { kind: 'lot', node: to } });
        buffer = [];
      }
    }
  }
  return steps;
}

/**
 * Min-cost transportation (successive shortest paths with potentials).
 * Returns [source, sink, units] triples, or null if demand cannot be met.
 */
export function transport(
  sources: { node: number; supply: number }[],
  sinks: { node: number; demand: number }[],
  cost: (s: number, t: number) => number,
): [number, number, number][] | null {
  const S = sources.length;
  const T = sinks.length;
  if (!S && !T) return [];
  // graph: 0 = super source, 1..S sources, S+1..S+T sinks, S+T+1 super sink
  const N = S + T + 2;
  const sink = N - 1;
  const to: number[] = [];
  const cap: number[] = [];
  const cst: number[] = [];
  const head: number[][] = Array.from({ length: N }, () => []);
  const add = (u: number, v: number, c: number, w: number) => {
    head[u].push(to.length);
    to.push(v), cap.push(c), cst.push(w);
    head[v].push(to.length);
    to.push(u), cap.push(0), cst.push(-w);
  };
  let need = 0;
  sources.forEach((s, i) => add(0, 1 + i, s.supply, 0));
  sinks.forEach((t, j) => {
    add(1 + S + j, sink, t.demand, 0);
    need += t.demand;
  });
  const pairArc: { i: number; j: number; e: number }[] = [];
  for (let i = 0; i < S; i++)
    for (let j = 0; j < T; j++) {
      const c = cost(sources[i].node, sinks[j].node);
      if (!Number.isFinite(c)) continue;
      pairArc.push({ i, j, e: to.length });
      add(1 + i, 1 + S + j, Infinity, c);
    }

  const pot = new Array(N).fill(0);
  let sent = 0;
  while (sent < need) {
    // Dijkstra on reduced costs (dense: N is small)
    const dist = new Array(N).fill(Infinity);
    const prevE = new Array(N).fill(-1);
    const done = new Array(N).fill(false);
    dist[0] = 0;
    for (;;) {
      let u = -1;
      for (let v = 0; v < N; v++) if (!done[v] && dist[v] < Infinity && (u < 0 || dist[v] < dist[u])) u = v;
      if (u < 0) break;
      done[u] = true;
      for (const e of head[u]) {
        if (cap[e] <= 0) continue;
        const v = to[e];
        const nd = dist[u] + cst[e] + pot[u] - pot[v];
        if (nd < dist[v] - 1e-9) {
          dist[v] = nd;
          prevE[v] = e;
        }
      }
    }
    if (dist[sink] === Infinity) return null;
    for (let v = 0; v < N; v++) if (dist[v] < Infinity) pot[v] += dist[v];
    let push = need - sent;
    for (let v = sink; v !== 0; v = to[prevE[v] ^ 1]) push = Math.min(push, cap[prevE[v]]);
    for (let v = sink; v !== 0; v = to[prevE[v] ^ 1]) {
      cap[prevE[v]] -= push;
      cap[prevE[v] ^ 1] += push;
    }
    sent += push;
  }
  const result: [number, number, number][] = [];
  for (const { i, j, e } of pairArc) {
    const units = cap[e ^ 1];
    if (units > 0) result.push([sources[i].node, sinks[j].node, units]);
  }
  return result;
}
