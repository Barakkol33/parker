/**
 * Parking search route: BFS-style rings around the destination, and inside each ring
 * a greedy "Hamiltonian" tour that drives every street segment once (a Rural Postman
 * approximation), improved with 2-opt.
 */
import {
  networkDistances,
  pathTo,
  shortestPaths,
  type Graph,
  type ShortestPaths,
} from './graph';

export type Priority = 'mixed' | 'streets' | 'lots';

export interface PlanOptions {
  /** Width of each ring, meters of walking distance from the destination. */
  ringWidth: number;
  /** Segments and lots farther than this (walking) are ignored. */
  radius: number;
  /** Order of street parking vs. large lots. */
  priority: Priority;
  /** Stop adding legs once the route is this long (meters). */
  maxLength: number;
  /** Improve each ring's order with 2-opt. */
  twoOpt: boolean;
}

export const DEFAULT_OPTIONS: PlanOptions = {
  ringWidth: 150,
  radius: 500,
  priority: 'mixed',
  maxLength: 20000,
  twoOpt: true,
};


/** Greedy lookahead: how many nearest candidates to compare, within what extra distance. */
const LOOKAHEAD = 5;
const LOOKAHEAD_SLACK = 150;
const LOOKAHEAD_WEIGHT = 0.5;

export interface LotStop {
  id: number;
  node: number;
}

export type Target = { kind: 'seg'; seg: number } | { kind: 'lot'; lot: number };

export interface Leg {
  /** Driving edges from the previous position, ending with the scanned edge (if any). */
  edges: number[];
  target: Target;
  ring: number;
}

export interface SearchPlan {
  legs: Leg[];
  length: number;
  startNode: number;
  /** Walking distance from the destination to each node. */
  destDist: Map<number, number>;
  /** Ring of every segment within the radius. */
  segRing: Map<number, number>;
  lotRing: Map<number, number>;
  /** Targets that could not be reached (one-way traps, disconnected streets). */
  unreachable: Target[];
  truncated: boolean;
}

interface Choice {
  target: Target;
  /** node where scanning starts */
  entry: number;
  /** node where scanning ends */
  exit: number;
  /** edge driven to scan a segment (undefined for lots) */
  scanEdge?: number;
}

export function planSearchRoute(
  g: Graph,
  destNode: number,
  startNode: number,
  lots: LotStop[],
  options: Partial<PlanOptions> = {},
): SearchPlan {
  const opt = { ...DEFAULT_OPTIONS, ...options };
  const destDist = networkDistances(g, destNode);

  // ---- 1. BFS rings by walking distance from the destination ----
  // equal-width rings, so the last one is not a thin scattered band
  const ringCount = Math.max(1, Math.round(opt.radius / opt.ringWidth));
  const width = opt.radius / ringCount;
  const ringAt = (d: number) => Math.min(ringCount - 1, Math.floor(d / width));
  const segRing = new Map<number, number>();
  for (const s of g.segments) {
    const a = destDist.get(s.nodes[0]);
    const b = destDist.get(s.nodes[s.nodes.length - 1]);
    if (a === undefined || b === undefined) continue;
    const mid = (a + b) / 2;
    if (mid > opt.radius) continue;
    segRing.set(s.id, ringAt(mid));
  }
  const lotRing = new Map<number, number>();
  const sortedLots = lots
    .filter((l) => (destDist.get(l.node) ?? Infinity) <= opt.radius)
    .sort((x, y) => destDist.get(x.node)! - destDist.get(y.node)!);
  for (const l of sortedLots) lotRing.set(l.id, ringAt(destDist.get(l.node)!));

  let maxRing = 0;
  for (const r of [...segRing.values(), ...lotRing.values()]) maxRing = Math.max(maxRing, r);

  // ---- 2. stages: groups of targets, visited group after group ----
  const ringTargets = (k: number, score: number): Target[] => {
    const out: Target[] = [];
    for (const [sid, r] of segRing) {
      if (r === k && g.segments[sid].score === score && g.segments[sid].edges.length > 0) {
        out.push({ kind: 'seg', seg: sid });
      }
    }
    return out;
  };
  const lotTargets = (k?: number): Target[] =>
    sortedLots
      .filter((l) => k === undefined || lotRing.get(l.id) === k)
      .map((l) => ({ kind: 'lot', lot: l.id }));

  const groups: { targets: Target[]; ordered: boolean }[] = [];
  const pushRings = (withLots: boolean) => {
    for (let k = 0; k <= maxRing; k++) {
      const first = [...(withLots ? lotTargets(k) : []), ...ringTargets(k, 2)];
      groups.push({ targets: first, ordered: false });
      groups.push({ targets: ringTargets(k, 1), ordered: false });
    }
  };
  // Lots in the "lots" / "streets" modes are visited strictly by ascending distance.
  const pushLotsInOrder = () => {
    for (const t of lotTargets()) groups.push({ targets: [t], ordered: true });
  };
  if (opt.priority === 'lots') {
    pushLotsInOrder();
    pushRings(false);
  } else if (opt.priority === 'streets') {
    pushRings(false);
    pushLotsInOrder();
  } else {
    pushRings(true);
  }

  // ---- 3. drive each group ----
  const lotNode = new Map(lots.map((l) => [l.id, l.node]));
  const visitedSegs = new Set<number>();
  const visitedLots = new Set<number>();
  const legs: Leg[] = [];
  const unreachable: Target[] = [];
  let current = startNode;
  let length = 0;
  let truncated = false;

  const spCache = new Map<number, ShortestPaths>();
  const sp = (n: number) => {
    let r = spCache.get(n);
    if (!r) {
      r = shortestPaths(g, n);
      spCache.set(n, r);
    }
    return r;
  };
  const isDone = (t: Target) => (t.kind === 'seg' ? visitedSegs.has(t.seg) : visitedLots.has(t.lot));
  const ringOf = (t: Target) => (t.kind === 'seg' ? segRing.get(t.seg)! : lotRing.get(t.lot)!);

  /** Cheapest way to scan `t` from the paths in `from`. */
  const bestChoice = (from: ShortestPaths, t: Target): { choice: Choice; cost: number } | null => {
    if (t.kind === 'lot') {
      const n = lotNode.get(t.lot)!;
      const d = from.dist.get(n);
      return d === undefined ? null : { choice: { target: t, entry: n, exit: n }, cost: d };
    }
    let best: { choice: Choice; cost: number } | null = null;
    for (const eid of g.segments[t.seg].edges) {
      const e = g.edges[eid];
      const d = from.dist.get(e.from);
      if (d === undefined) continue;
      if (!best || d < best.cost) {
        best = { choice: { target: t, entry: e.from, exit: e.to, scanEdge: eid }, cost: d };
      }
    }
    return best;
  };

  /** Greedy nearest-neighbour order (the Hamiltonian-path heuristic). */
  const greedy = (start: number, targets: Target[]): Choice[] => {
    const left = targets.filter((t) => !isDone(t));
    const order: Choice[] = [];
    const simulated = new Set<number>();
    let pos = start;
    while (left.length) {
      const from = sp(pos);
      const cands: { choice: Choice; cost: number; i: number }[] = [];
      for (let i = 0; i < left.length; i++) {
        const c = bestChoice(from, left[i]);
        if (c) cands.push({ ...c, i });
      }
      if (!cands.length) break;
      // one-step lookahead among the closest few: prefer a target whose exit
      // leads straight into another one (avoids looping around one-way blocks)
      cands.sort((x, y) => x.cost - y.cost);
      let best = cands[0];
      let bestScore = Infinity;
      for (const c of cands.slice(0, LOOKAHEAD)) {
        if (c.cost > cands[0].cost + LOOKAHEAD_SLACK) break;
        const after = sp(c.choice.exit);
        let next = 0;
        if (left.length > 1) {
          next = Infinity;
          for (let j = 0; j < left.length; j++) {
            if (j === c.i) continue;
            const n = bestChoice(after, left[j]);
            if (n && n.cost < next) next = n.cost;
          }
          if (next === Infinity) next = 0;
        }
        const score = c.cost + LOOKAHEAD_WEIGHT * next;
        if (score < bestScore) {
          bestScore = score;
          best = c;
        }
      }
      const bestI = best.i;
      left.splice(bestI, 1);
      order.push(best.choice);
      // segments driven on the way count as scanned
      for (const eid of pathTo(g, from, best.choice.entry) ?? []) simulated.add(g.edges[eid].seg);
      if (best.choice.scanEdge !== undefined) simulated.add(g.edges[best.choice.scanEdge].seg);
      for (let i = left.length - 1; i >= 0; i--) {
        const t = left[i];
        if (t.kind === 'seg' && simulated.has(t.seg)) left.splice(i, 1);
      }
      pos = best.choice.exit;
    }
    return order;
  };

  const tourCost = (start: number, order: Choice[]): number => {
    let c = 0;
    let pos = start;
    for (const ch of order) {
      c += sp(pos).dist.get(ch.entry) ?? 1e9;
      pos = ch.exit;
    }
    return c;
  };

  /** 2-opt on the visiting order (orientation of each segment kept). */
  const twoOpt = (start: number, order: Choice[]): Choice[] => {
    if (order.length < 4 || order.length > 120) return order;
    let best = order;
    let bestCost = tourCost(start, best);
    let improved = true;
    let rounds = 0;
    while (improved && rounds++ < 20) {
      improved = false;
      for (let i = 0; i < best.length - 1; i++) {
        for (let j = i + 1; j < best.length; j++) {
          const cand = [...best.slice(0, i), ...best.slice(i, j + 1).reverse(), ...best.slice(j + 1)];
          const c = tourCost(start, cand);
          if (c + 1e-6 < bestCost) {
            best = cand;
            bestCost = c;
            improved = true;
          }
        }
      }
    }
    return best;
  };

  const drive = (ch: Choice) => {
    const path = pathTo(g, sp(current), ch.entry);
    if (!path) return;
    const edges = ch.scanEdge !== undefined ? [...path, ch.scanEdge] : path;
    for (const eid of edges) visitedSegs.add(g.edges[eid].seg);
    if (ch.target.kind === 'lot') visitedLots.add(ch.target.lot);
    legs.push({ edges, target: ch.target, ring: ringOf(ch.target) });
    for (const eid of edges) length += g.edges[eid].length;
    current = ch.exit;
  };

  outer: for (const group of groups) {
    const targets = group.targets.filter((t) => !isDone(t));
    if (!targets.length) continue;
    let order: Choice[];
    if (group.ordered) {
      order = [];
      for (const t of targets) {
        const c = bestChoice(sp(current), t);
        if (c) order.push(c.choice);
      }
    } else {
      order = greedy(current, targets);
      if (opt.twoOpt) order = twoOpt(current, order);
    }
    for (const ch of order) {
      if (isDone(ch.target)) continue;
      // re-pick the direction: covering in transit may have moved us elsewhere
      const c = bestChoice(sp(current), ch.target)?.choice;
      if (c) drive(c);
      if (length > opt.maxLength) {
        truncated = true;
        break outer;
      }
    }
    for (const t of targets) if (!isDone(t)) unreachable.push(t);
  }

  return { legs, length, startNode, destDist, segRing, lotRing, unreachable, truncated };
}

/** All directed edges of the plan, in driving order. */
export function routeEdges(plan: SearchPlan): number[] {
  return plan.legs.flatMap((l) => l.edges);
}
