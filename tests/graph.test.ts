import { describe, expect, it } from 'vitest';
import { networkDistances, pathTo, shortestPaths, onewayDir } from '../src/graph';
import { streetParkingScore } from '../src/parking';
import { grid, nodeId } from './fixtures';

describe('buildGraph', () => {
  it('splits ways at intersections', () => {
    const { graph } = grid(5);
    expect(graph.segments.length).toBe(2 * 5 * 4);
    expect(graph.edges.length).toBe(2 * 2 * 5 * 4);
  });

  it('one-way streets get a single directed edge', () => {
    const { graph } = grid(3, (r) => (r === 0 ? { oneway: 'yes' } : {}));
    const row0 = graph.segments.filter((s) => s.wayId === 1000);
    expect(row0.every((s) => s.edges.length === 1)).toBe(true);
    expect(onewayDir({ oneway: '-1' })).toBe(-1);
    expect(onewayDir({ junction: 'roundabout' })).toBe(1);
  });
});

describe('shortest paths', () => {
  it('respect one-way streets', () => {
    // row 0 is one-way eastwards: going west along it must detour through row 1
    const { graph } = grid(3, (r) => (r === 0 ? { oneway: 'yes' } : {}));
    const sp = shortestPaths(graph, nodeId(0, 2));
    const path = pathTo(graph, sp, nodeId(0, 0))!;
    expect(path.length).toBe(4);
    const back = shortestPaths(graph, nodeId(0, 0));
    expect(pathTo(graph, back, nodeId(0, 2))!.length).toBe(2);
  });

  it('walking distance ignores one-way', () => {
    const { graph } = grid(3, () => ({ oneway: 'yes' }), () => ({ oneway: 'yes' }));
    const d = networkDistances(graph, nodeId(2, 2));
    expect(d.get(nodeId(0, 0))).toBeGreaterThan(300);
    expect(d.get(nodeId(0, 0))).toBeLessThan(500);
  });
});

describe('streetParkingScore', () => {
  it('reads both tagging schemes', () => {
    expect(streetParkingScore({ highway: 'residential', 'parking:both': 'lane' })).toBe(2);
    expect(streetParkingScore({ highway: 'residential', 'parking:lane:right': 'parallel' })).toBe(2);
    expect(streetParkingScore({ highway: 'residential' })).toBe(1);
    expect(streetParkingScore({ highway: 'residential', 'parking:both': 'no' })).toBe(0);
    expect(
      streetParkingScore({ highway: 'residential', 'parking:both': 'lane', 'parking:both:restriction': 'no_stopping' }),
    ).toBe(0);
    expect(streetParkingScore({ highway: 'residential', 'parking:left': 'no' })).toBe(1);
  });
});
