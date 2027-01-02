/**
 * Media of a draining session, kept playing until its replacement delivers the
 * same tracks. Both relays carry the broadcast's own group numbers, so each
 * track changes over at a group boundary: the old session up to it, the new one
 * from it.
 *
 * @see draft-ietf-moq-transport-22 §7.4.1 (Graceful Subscriber Relay Switchover)
 * @module
 */

/** One track of the draining session. */
export interface BridgedTrack {
  readonly trackName: string;
  readonly mediaType: 'video' | 'audio';
  /** Alias its objects are routed under: the replacement may reuse the session's own. */
  readonly routeAlias: bigint;
  readonly requestId: bigint;
  /** Newest group it delivered; null before any. */
  readonly lastGroup: bigint | null;
}

interface TrackState extends BridgedTrack {
  last: bigint | null;
  /** First group taken from the new session. */
  cut: bigint | null;
  done: boolean;
}

/**
 * `play`: the object belongs to the new session's part. `drop`: the old session
 * delivers its group. `restart`: the relays number groups differently, so the
 * track starts over on the new session.
 */
export type BridgeVerdict = 'play' | 'drop' | 'restart';

/** Groups further apart than this are not the same numbering. */
const MAX_GROUP_DISTANCE = 5n;

export class SessionBridge {
  private readonly byAlias = new Map<bigint, TrackState>();
  private readonly routes = new Set<bigint>();

  /** @param tracks By the draining session's own track alias. */
  constructor(tracks: ReadonlyMap<bigint, BridgedTrack>) {
    for (const [alias, t] of tracks) {
      this.byAlias.set(alias, { ...t, last: t.lastGroup, cut: null, done: false });
      this.routes.add(t.routeAlias);
    }
  }

  /** `alias` routes objects of the draining session. */
  isRoute(alias: bigint): boolean { return this.routes.has(alias); }

  get tracks(): readonly BridgedTrack[] { return [...this.byAlias.values()]; }

  /** Every track has changed over. */
  get done(): boolean { return [...this.byAlias.values()].every((t) => t.done); }

  carries(trackName: string): boolean { return this.find(trackName) !== undefined; }

  /** The alias to route an object of the draining session under, or null to drop it. */
  fromOld(alias: bigint, group: bigint): bigint | null {
    const t = this.byAlias.get(alias);
    if (!t || t.done) return null;
    if (t.cut !== null && group >= t.cut) {
      t.done = true;
      return null;
    }
    if (t.last === null || group > t.last) t.last = group;
    return t.routeAlias;
  }

  /** What to do with an object of the new session. */
  fromNew(trackName: string, group: bigint): BridgeVerdict {
    const t = this.find(trackName);
    if (!t) return 'play';
    if (t.cut === null) {
      if (t.last !== null && (group > t.last + MAX_GROUP_DISTANCE || group + MAX_GROUP_DISTANCE < t.last)) {
        t.cut = group;
        t.done = true;
        return 'restart';
      }
      // The old session finishes the group it is in.
      t.cut = t.last !== null && group <= t.last ? t.last + 1n : group;
    }
    return group >= t.cut ? 'play' : 'drop';
  }

  /** Whether the new session has started on this track. */
  started(trackName: string): boolean { return (this.find(trackName)?.cut ?? null) !== null; }

  /** The old session has nothing more to give for this track. */
  finish(trackName: string): void {
    const t = this.find(trackName);
    if (t) t.done = true;
  }

  private find(trackName: string): TrackState | undefined {
    for (const t of this.byAlias.values()) if (t.trackName === trackName) return t;
    return undefined;
  }
}
