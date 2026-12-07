/**
 * Parking search route: BFS-style rings around the destination, and inside each ring
 * a tour that drives every street segment (a Rural Postman problem). Each ring is solved
 * with min-cost flow + Euler trail (euler.ts) and, separately, greedily; the shorter wins.
 */
import { coverEuler } from './euler';
import {
  MinHeap,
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
  /**
   * 'euler' = min-cost flow + Euler trail per ring (optimal for each ring on its own);
   * 'greedy' = nearest-neighbour + 2-opt; 'auto' = plan both, keep the better one.
   * 'efficient' = no strict rings: always drive to where the most new nearby street
   * length per meter driven is, avoiding streets already driven; skips streets that
   * cost too much repeat driving to reach.
   */
  method: 'efficient' | 'auto' | 'euler' | 'greedy';
  /** efficient: skip a street when new street meters per meter driven to scan it falls below this. */
  minRatio: number;
  /** efficient: routing cost factor for streets already driven. */
  repeatPenalty: number;
  /** Improve the greedy order with 2-opt. */
  twoOpt: boolean;
}

export const DEFAULT_OPTIONS: PlanOptions = {
  ringWidth: 150,
  radius: 500,
  priority: 'mixed',
  maxLength: 20000,
  method: 'efficient',
  minRatio: 0.25,
  repeatPenalty: 1.5,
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
  if (opt.method === 'efficient' && options.repeatPenalty === undefined) {
    // no single setting wins on every street layout: try a few, keep the one that
    // scans the most new street per meter driven (strict rings included)
    const candidates = [
      ...[1.5, 2, 3].map((repeatPenalty) =>
        planSearchRoute(g, destNode, startNode, lots, { ...opt, repeatPenalty }),
      ),
      planSearchRoute(g, destNode, startNode, lots, { ...opt, method: 'auto' }),
    ];
    let best = candidates[0];
    let bestScore = -1;
    for (const p of candidates) {
      const score = newStreetMeters(g, p) / (p.length || 1);
      if (score > bestScore + 1e-9) {
        bestScore = score;
        best = p;
      }
    }
    return best;
  }
  if (opt.method === 'auto') {
    // per-ring optimal routes do not always chain into the best overall route
    const euler = planSearchRoute(g, destNode, startNode, lots, { ...opt, method: 'euler' });
    const greedy = planSearchRoute(g, destNode, startNode, lots, { ...opt, method: 'greedy' });
    const scanned = (p: SearchPlan) => {
      const segs = new Set(routeEdges(p).map((e) => g.edges[e].seg).filter((sid) => p.segRing.has(sid)));
      return segs.size + p.legs.filter((l) => l.target.kind === 'lot').length;
    };
    if (scanned(greedy) !== scanned(euler)) return scanned(greedy) > scanned(euler) ? greedy : euler;
    return greedy.length < euler.length ? greedy : euler;
  }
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
  const allStreets = (withLots: boolean): Target[] => [
    ...(withLots ? lotTargets() : []),
    ...[...segRing.keys()]
      .filter((sid) => g.segments[sid].score > 0 && g.segments[sid].edges.length > 0)
      .map((sid): Target => ({ kind: 'seg', seg: sid })),
  ];
  const efficient = opt.method === 'efficient';
  if (opt.priority === 'lots') {
    pushLotsInOrder();
    if (efficient) groups.push({ targets: allStreets(false), ordered: false });
    else pushRings(false);
  } else if (opt.priority === 'streets') {
    if (efficient) groups.push({ targets: allStreets(false), ordered: false });
    else pushRings(false);
    pushLotsInOrder();
  } else if (efficient) {
    groups.push({ targets: allStreets(true), ordered: false });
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

  // ---- efficient mode: value-per-meter greedy that avoids driving streets twice ----
  const midDist = (sid: number) => {
    const s = g.segments[sid];
    return (destDist.get(s.nodes[0])! + destDist.get(s.nodes[s.nodes.length - 1])!) / 2;
  };
  /** nearer streets are worth more: keeps the search close to the destination first */
  const proximity = (d: number) => 1 / (1 + d / opt.ringWidth) ** 2;
  const LOT_VALUE = 400;

  /** Returns false when the length budget ran out. */
  const coverEfficient = (targets: Target[]): boolean => {
    const pendingSegs = new Map<number, number>(); // seg -> value (length weighted by proximity)
    const pendingLots = new Map<number, number>(); // lot -> value
    for (const t of targets) {
      if (t.kind === 'seg') {
        const s = g.segments[t.seg];
        pendingSegs.set(t.seg, proximity(midDist(t.seg)) * s.length * (s.score === 2 ? 2 : 1));
      } else pendingLots.set(t.lot, proximity(destDist.get(lotNode.get(t.lot)!)!) * LOT_VALUE);
    }
    const lotsAt = new Map<number, number[]>();
    for (const id of pendingLots.keys()) {
      const n = lotNode.get(id)!;
      lotsAt.set(n, [...(lotsAt.get(n) ?? []), id]);
    }

    while (pendingSegs.size || pendingLots.size) {
      // shortest-path tree where repeats are expensive and new target streets cheap;
      // along it, track real meters driven and value collected on the way
      const cost = new Map<number, number>([[current, 0]]);
      const real = new Map<number, number>([[current, 0]]);
      const gain = new Map<number, number>([[current, 0]]);
      const fresh = new Map<number, number>([[current, 0]]); // new target meters on the way
      const prev = new Map<number, number>();
      const heap = new MinHeap();
      heap.push(0, current);
      while (heap.size) {
        const [c, u] = heap.pop();
        if (c > cost.get(u)!) continue;
        for (const eid of g.out.get(u) ?? []) {
          const e = g.edges[eid];
          const pending = pendingSegs.get(e.seg);
          const w = e.length * (visitedSegs.has(e.seg) ? opt.repeatPenalty : pending !== undefined ? 0.6 : 1);
          const nc = c + w;
          if (nc < (cost.get(e.to) ?? Infinity)) {
            cost.set(e.to, nc);
            real.set(e.to, real.get(u)! + e.length);
            gain.set(e.to, gain.get(u)! + (pending ?? 0));
            fresh.set(e.to, fresh.get(u)! + (pending !== undefined ? e.length : 0));
            prev.set(e.to, eid);
            heap.push(nc, e.to);
          }
        }
      }

      // choose by proximity-weighted value per meter; skip a street when reaching it
      // means driving more than 1/minRatio times its length (mostly repeats)
      let best: { ratio: number; node: number; edge?: number; lot?: number } | null = null;
      for (const [sid, value] of pendingSegs) {
        for (const eid of g.segments[sid].edges) {
          const e = g.edges[eid];
          if (!real.has(e.from)) continue;
          const driven = real.get(e.from)! + e.length;
          if ((fresh.get(e.from)! + e.length) / driven < opt.minRatio) continue;
          const ratio = (gain.get(e.from)! + value) / driven;
          if (!best || ratio > best.ratio) best = { ratio, node: e.from, edge: eid };
        }
      }
      for (const [id, value] of pendingLots) {
        const n = lotNode.get(id)!;
        if (!real.has(n)) continue;
        const ratio = (gain.get(n)! + value) / (real.get(n)! + 1);
        if (!best || ratio > best.ratio) best = { ratio, node: n, lot: id };
      }
      if (!best) return true;

      const path: number[] = [];
      for (let n = best.node; n !== current; n = g.edges[prev.get(n)!].from) path.push(prev.get(n)!);
      path.reverse();
      const edges = best.edge !== undefined ? [...path, best.edge] : path;
      // emit a leg for every lot passed and the target; segments on the way count as scanned
      let buffer: number[] = [];
      const flushLotsAt = (n: number) => {
        for (const id of lotsAt.get(n) ?? []) {
          if (!pendingLots.delete(id)) continue;
          visitedLots.add(id);
          legs.push({ edges: buffer, target: { kind: 'lot', lot: id }, ring: lotRing.get(id)! });
          buffer = [];
        }
      };
      flushLotsAt(current);
      for (const eid of edges) {
        const e = g.edges[eid];
        buffer.push(eid);
        visitedSegs.add(e.seg);
        length += e.length;
        if (pendingSegs.delete(e.seg) || eid === best.edge) {
          legs.push({ edges: buffer, target: { kind: 'seg', seg: e.seg }, ring: segRing.get(e.seg)! });
          buffer = [];
        }
        flushLotsAt(e.to);
      }
      if (edges.length) current = g.edges[edges[edges.length - 1]].to;
      if (length > opt.maxLength) return false;
    }
    return true;
  };

  outer: for (const group of groups) {
    const targets = group.targets.filter((t) => !isDone(t));
    if (!targets.length) continue;
    if (!group.ordered && efficient) {
      if (!coverEfficient(targets)) {
        truncated = true;
        break;
      }
      for (const t of targets) if (!isDone(t)) unreachable.push(t);
      continue;
    }
    if (!group.ordered && opt.method === 'euler') {
      const segs = targets.flatMap((t) => (t.kind === 'seg' ? [t.seg] : []));
      const lotIds = targets.flatMap((t) => (t.kind === 'lot' ? [t.lot] : []));
      const steps = coverEuler(g, current, segs, [...new Set(lotIds.map((id) => lotNode.get(id)!))], sp);
      if (steps) {
        for (const step of steps) {
          for (const eid of step.edges) {
            visitedSegs.add(g.edges[eid].seg);
            length += g.edges[eid].length;
          }
          if (step.edges.length) current = g.edges[step.edges[step.edges.length - 1]].to;
          if (step.target.kind === 'seg') {
            legs.push({ edges: step.edges, target: step.target, ring: segRing.get(step.target.seg)! });
          } else {
            const node = step.target.node;
            lotIds
              .filter((id) => lotNode.get(id) === node)
              .forEach((id, k) => {
                visitedLots.add(id);
                legs.push({ edges: k === 0 ? step.edges : [], target: { kind: 'lot', lot: id }, ring: lotRing.get(id)! });
              });
          }
          if (length > opt.maxLength) {
            truncated = true;
            break outer;
          }
        }
        for (const t of targets) if (!isDone(t)) unreachable.push(t);
        continue;
      }
    }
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

/** Meters of target street (within the radius, parking allowed) that the plan drives at least once. */
export function newStreetMeters(g: Graph, plan: SearchPlan): number {
  const seen = new Set(routeEdges(plan).map((e) => g.edges[e].seg));
  let m = 0;
  for (const sid of plan.segRing.keys()) if (seen.has(sid) && g.segments[sid].score > 0) m += g.segments[sid].length;
  return m;
}

/** All directed edges of the plan, in driving order. */
export function routeEdges(plan: SearchPlan): number[] {
  return plan.legs.flatMap((l) => l.edges);
}
