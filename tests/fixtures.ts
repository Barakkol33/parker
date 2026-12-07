import { buildGraph, type RawWay, type Tags } from '../src/graph';
import type { LatLng } from '../src/geo';

type Extra = Record<string, string | undefined>;

/** ~100 m between grid lines around Tel Aviv. */
export const STEP = 0.0009;
export const ORIGIN: LatLng = { lat: 32.08, lon: 34.78 };

export const nodeId = (r: number, c: number) => r * 100 + c + 1;

/**
 * n x n street grid. Rows are ways 1000+r, columns ways 2000+c.
 * `rowTags` / `colTags` override tags per way.
 */
export function grid(
  n: number,
  rowTags: (r: number) => Extra = () => ({}),
  colTags: (c: number) => Extra = () => ({}),
) {
  const coords = new Map<number, LatLng>();
  for (let r = 0; r < n; r++)
    for (let c = 0; c < n; c++)
      coords.set(nodeId(r, c), { lat: ORIGIN.lat + r * STEP, lon: ORIGIN.lon + c * STEP * 1.18 });
  const ways: RawWay[] = [];
  for (let r = 0; r < n; r++)
    ways.push({
      id: 1000 + r,
      nodes: Array.from({ length: n }, (_, c) => nodeId(r, c)),
      tags: { highway: 'residential', name: `row${r}`, ...rowTags(r) } as Tags,
    });
  for (let c = 0; c < n; c++)
    ways.push({
      id: 2000 + c,
      nodes: Array.from({ length: n }, (_, r) => nodeId(r, c)),
      tags: { highway: 'residential', name: `col${c}`, ...colTags(c) } as Tags,
    });
  return { graph: buildGraph(ways, coords), coords, ways };
}
