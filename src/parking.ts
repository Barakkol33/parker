import { haversine, pointToPolylineDist, polygonArea, type LatLng } from './geo';
import type { Graph, Tags } from './graph';
import { nearestNode } from './graph';

/** A parking-related OSM object (lot, garage or a mapped street bay). */
export interface ParkingFeature {
  osmId: string;
  tags: Tags;
  /** Outline for ways (closed ring), single point for nodes, center for relations. */
  points: LatLng[];
  center: LatLng;
}

const POSITIVE = new Set([
  'lane', 'street_side', 'on_kerb', 'half_on_kerb', 'shoulder', 'layby',
  'parallel', 'diagonal', 'perpendicular', 'marked', 'yes',
]);
const NEGATIVE = new Set(['no', 'no_parking', 'no_stopping', 'no_standing', 'fire_lane']);
const BAY_TYPES = new Set(['street_side', 'lane', 'layby', 'on_kerb', 'half_on_kerb']);
const NO_PARKING_HIGHWAYS = new Set(['primary_link', 'secondary_link', 'tertiary_link', 'trunk', 'trunk_link', 'motorway', 'motorway_link']);

/**
 * How promising a street is for finding a spot, from its OSM tags.
 * Reads both the current `parking:<side>` scheme and the older `parking:lane:<side>` one.
 * 2 = parking bays / marked street parking, 1 = unknown, 0 = parking not allowed.
 */
export function streetParkingScore(tags: Tags): 0 | 1 | 2 {
  let negativeSides = 0;
  for (const side of ['left', 'right']) {
    const value =
      tags[`parking:${side}`] ?? tags['parking:both'] ??
      tags[`parking:lane:${side}`] ?? tags['parking:lane:both'];
    const restriction =
      tags[`parking:${side}:restriction`] ?? tags['parking:both:restriction'] ??
      tags[`parking:condition:${side}`] ?? tags['parking:condition:both'];
    const restricted = restriction !== undefined && NEGATIVE.has(restriction);
    if (value !== undefined && POSITIVE.has(value) && !restricted) return 2;
    if ((value !== undefined && NEGATIVE.has(value)) || restricted) negativeSides++;
  }
  if (negativeSides === 2) return 0;
  if (NO_PARKING_HIGHWAYS.has(tags.highway)) return 0;
  return 1;
}

export function isStreetBay(f: ParkingFeature): boolean {
  return f.tags.amenity === 'parking' && BAY_TYPES.has(f.tags.parking ?? '');
}

/** Raise to 2 the score of segments that have a separately mapped parking bay alongside. */
export function applyStreetBays(g: Graph, features: ParkingFeature[], maxDist = 25): number {
  let matched = 0;
  for (const f of features) {
    if (!isStreetBay(f) || f.tags.access === 'private' || f.tags.access === 'no') continue;
    let best = -1;
    let bestD = maxDist;
    for (const s of g.segments) {
      // cheap reject before the exact distance
      if (haversine(f.center, s.geometry[0]) > s.length + maxDist + 50) continue;
      const d = pointToPolylineDist(f.center, s.geometry);
      if (d < bestD) {
        bestD = d;
        best = s.id;
      }
    }
    if (best >= 0) {
      g.segments[best].score = 2;
      matched++;
    }
  }
  return matched;
}

export interface ParkingLot {
  id: number;
  osmId: string;
  name: string;
  center: LatLng;
  capacity: number;
  capacityEstimated: boolean;
  /** 'yes' | 'no' | undefined */
  fee?: string;
  /** surface / multi-storey / underground ... */
  kind?: string;
  /** graph node used as the lot's entrance */
  node: number;
}

export const LARGE_CAPACITY = 50;
export const LARGE_AREA_M2 = 1500;
const M2_PER_SPACE = 25;

/** Public lots and garages big enough to be worth driving to. */
export function findLargeLots(g: Graph, features: ParkingFeature[]): ParkingLot[] {
  const lots: ParkingLot[] = [];
  for (const f of features) {
    const t = f.tags;
    if (t.amenity !== 'parking' || isStreetBay(f)) continue;
    if (t.access === 'private' || t.access === 'no') continue;
    const cap = parseInt(t.capacity ?? '', 10);
    const area = f.points.length >= 3 ? polygonArea(f.points) : 0;
    const levels = parseInt(t['building:levels'] ?? t.levels ?? '1', 10) || 1;
    let capacity: number;
    let estimated = false;
    if (!Number.isNaN(cap)) {
      if (cap < LARGE_CAPACITY) continue;
      capacity = cap;
    } else {
      if (area < LARGE_AREA_M2) continue;
      capacity = Math.round((area * levels) / M2_PER_SPACE);
      estimated = true;
    }
    lots.push({
      id: lots.length,
      osmId: f.osmId,
      name: t.name ?? t['name:he'] ?? '',
      center: f.center,
      capacity,
      capacityEstimated: estimated,
      fee: t.fee,
      kind: t.parking,
      node: nearestNode(g, f.center),
    });
  }
  return lots;
}

