/**
 * Per-track receive counters for the `inbound-track` metric set.
 *
 * @see draft-marzot-moq-analytics, inbound-track
 * @module
 */

import type { ReportedLocation } from './report.js';

export interface InboundTrackSnapshot {
  readonly objectsReceived: number;
  readonly bytesReceived: number;
  readonly groupsReceived: number;
  readonly largestLocation: ReportedLocation;
}

interface TrackCounts {
  objects: number;
  bytes: number;
  groups: number;
  largestGroup: bigint;
  largestObject: bigint;
  recentGroups: Set<bigint>;
}

/** Groups remembered to tell a new group from a late object of an old one. */
const RECENT_GROUPS = 64;

function count(tracks: Map<string, TrackCounts>, trackName: string, g: bigint, o: bigint, bytes: number): void {
  let t = tracks.get(trackName);
  if (!t) {
    t = { objects: 0, bytes: 0, groups: 0, largestGroup: g, largestObject: o, recentGroups: new Set() };
    tracks.set(trackName, t);
  }
  t.objects++;
  t.bytes += bytes;
  if (!t.recentGroups.has(g)) {
    t.groups++;
    t.recentGroups.add(g);
    if (t.recentGroups.size > RECENT_GROUPS) {
      t.recentGroups.delete(t.recentGroups.values().next().value as bigint);
    }
  }
  if (g > t.largestGroup || (g === t.largestGroup && o > t.largestObject)) {
    t.largestGroup = g;
    t.largestObject = o;
  }
}

function snapshotOf(t: TrackCounts | undefined): InboundTrackSnapshot | undefined {
  if (!t) return undefined;
  return {
    objectsReceived: t.objects,
    bytesReceived: t.bytes,
    groupsReceived: t.groups,
    largestLocation: { group: Number(t.largestGroup), object: Number(t.largestObject) },
  };
}

/** Counts per track over the player's lifetime, and over the current session for the sets bound to it. */
export class InboundTrackCounters {
  private readonly tracks = new Map<string, TrackCounts>();
  private session = new Map<string, TrackCounts>();

  /** Count an object; one that did not arrive on the current session (`current` false) counts over the lifetime only. */
  record(trackName: string, groupId: bigint | number, objectId: bigint | number, bytes: number, current = true): void {
    const g = BigInt(groupId);
    const o = BigInt(objectId);
    count(this.tracks, trackName, g, o, bytes);
    if (current) count(this.session, trackName, g, o, bytes);
  }

  /** A new session: its counts start from zero. */
  newSession(): void {
    this.session = new Map();
  }

  trackNames(): string[] {
    return [...this.tracks.keys()];
  }

  snapshot(trackName: string): InboundTrackSnapshot | undefined {
    return snapshotOf(this.tracks.get(trackName));
  }

  /** Tracks received in the current session. */
  sessionTrackNames(): string[] {
    return [...this.session.keys()];
  }

  sessionSnapshot(trackName: string): InboundTrackSnapshot | undefined {
    return snapshotOf(this.session.get(trackName));
  }

  clear(): void {
    this.tracks.clear();
    this.session.clear();
  }
}

/** Counts since the bases last marked; a count that goes back, as a new media element's does, counts from zero on. */
export class CountsSince<K extends string> {
  private base = new Map<K, number>();

  mark(values: Readonly<Record<K, number | null | undefined>>): void {
    this.base = new Map();
    for (const key of Object.keys(values) as K[]) this.base.set(key, values[key] ?? 0);
  }

  since<T extends number | null | undefined>(key: K, value: T): T {
    if (value == null) return value;
    let base = this.base.get(key) ?? 0;
    if (value < base) this.base.set(key, base = 0);
    return (value - base) as T;
  }
}

/** Bitrate from a previous byte count to this one, bits per second; undefined without an interval. */
export function bitrateSince(
  previous: { readonly bytes: number; readonly atMs: number } | undefined,
  bytes: number,
  atMs: number,
): number | undefined {
  if (!previous || atMs <= previous.atMs || bytes < previous.bytes) return undefined;
  return Math.round(((bytes - previous.bytes) * 8 * 1000) / (atMs - previous.atMs));
}

/** Frames per second from a previous frame count to this one; undefined without an interval or a count. */
export function framesPerSecondSince(
  previous: { readonly frames: number; readonly atMs: number } | undefined,
  frames: number | null | undefined,
  atMs: number,
): number | undefined {
  if (!previous || frames == null || atMs <= previous.atMs || frames < previous.frames) return undefined;
  return Math.round(((frames - previous.frames) * 1000 * 10) / (atMs - previous.atMs)) / 10;
}
