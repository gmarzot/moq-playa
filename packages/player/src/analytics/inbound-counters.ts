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

export class InboundTrackCounters {
  private readonly tracks = new Map<string, TrackCounts>();

  record(trackName: string, groupId: bigint | number, objectId: bigint | number, bytes: number): void {
    const g = BigInt(groupId);
    const o = BigInt(objectId);
    let t = this.tracks.get(trackName);
    if (!t) {
      t = { objects: 0, bytes: 0, groups: 0, largestGroup: g, largestObject: o, recentGroups: new Set() };
      this.tracks.set(trackName, t);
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

  trackNames(): string[] {
    return [...this.tracks.keys()];
  }

  snapshot(trackName: string): InboundTrackSnapshot | undefined {
    const t = this.tracks.get(trackName);
    if (!t) return undefined;
    return {
      objectsReceived: t.objects,
      bytesReceived: t.bytes,
      groupsReceived: t.groups,
      largestLocation: { group: Number(t.largestGroup), object: Number(t.largestObject) },
    };
  }

  clear(): void {
    this.tracks.clear();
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
