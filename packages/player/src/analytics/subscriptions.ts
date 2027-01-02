/**
 * `subscription` metric sets: each subscription the player requested, from its request to its end.
 *
 * @see draft-marzot-moq-client-analytics, subscription
 * @module
 */

import { Histogram } from './histogram.js';
import { RESPONSE_TIME_BOUNDS } from './requests.js';
import { metricSet } from './report.js';
import type { MetricSet } from './report.js';

export type SubscriptionState = 'pending' | 'active' | 'done' | 'error';

/** How a subscription ended. */
export interface SubscriptionEnd {
  readonly state: 'done' | 'error';
  readonly errorCode?: number | bigint | undefined;
  readonly reason?: string | undefined;
}

interface Sub {
  readonly session: number;
  readonly requestId: bigint;
  readonly namespace: readonly string[];
  readonly trackName: string;
  readonly priority: number | undefined;
  groupOrder: 'ascending' | 'descending' | undefined;
  readonly sentMs: number;
  state: SubscriptionState;
  readonly responseTime: Histogram;
  okMs: number | null;
  firstObjectSec: number | undefined;
  paused: boolean;
  pausedSinceMs: number | null;
  pauseMs: number;
  repairs: number;
  alias: bigint | null;
}

const key = (session: number, requestId: bigint): string => `${session}:${requestId}`;

export class SubscriptionRecords {
  private readonly subs = new Map<string, Sub>();
  /** Established subscriptions still waiting for their first object, by track alias. */
  private readonly firstObjectDue = new Map<bigint, Sub>();

  constructor(private readonly nowMs: () => number = () => performance.now()) {}

  /** True while some subscription waits for its first object: the per-object check is skipped otherwise. */
  get awaitingFirstObject(): boolean {
    return this.firstObjectDue.size > 0;
  }

  sent(
    session: number, requestId: bigint, trackName: string, namespace: readonly string[],
    opts: { priority?: number | undefined; groupOrder?: 'ascending' | 'descending' | undefined } = {},
  ): void {
    this.subs.set(key(session, requestId), {
      session, requestId, namespace, trackName, priority: opts.priority, groupOrder: opts.groupOrder,
      sentMs: this.nowMs(), state: 'pending', responseTime: new Histogram(RESPONSE_TIME_BOUNDS), okMs: null,
      firstObjectSec: undefined, paused: false, pausedSinceMs: null, pauseMs: 0, repairs: 0, alias: null,
    });
  }

  /**
   * The response that established the subscription; `alias` starts the wait for its first object.
   * `publisherGroupOrder` is the publisher's order, in effect when the subscriber sent none.
   */
  established(
    session: number, requestId: bigint, alias?: bigint, publisherGroupOrder?: 'ascending' | 'descending',
  ): void {
    const s = this.subs.get(key(session, requestId));
    if (!s || s.state !== 'pending') return;
    const now = this.nowMs();
    s.state = 'active';
    s.groupOrder ??= publisherGroupOrder ?? 'ascending';
    s.okMs = now;
    s.responseTime.observe((now - s.sentMs) / 1000);
    if (alias !== undefined) {
      s.alias = alias;
      this.firstObjectDue.set(alias, s);
    }
  }

  /** An object arrived on track alias `alias`. */
  objectArrived(alias: bigint): void {
    const s = this.firstObjectDue.get(alias);
    if (!s) return;
    this.firstObjectDue.delete(alias);
    s.firstObjectSec = s.okMs === null ? 0 : Math.max(0, (this.nowMs() - s.okMs) / 1000);
  }

  setPaused(session: number, requestId: bigint, paused: boolean): void {
    const s = this.subs.get(key(session, requestId));
    if (!s || s.paused === paused) return;
    const now = this.nowMs();
    if (paused) s.pausedSinceMs = now;
    else if (s.pausedSinceMs !== null) {
      s.pauseMs += now - s.pausedSinceMs;
      s.pausedSinceMs = null;
    }
    s.paused = paused;
  }

  /** A FETCH issued to recover objects missing from the subscription. */
  repair(session: number, requestId: bigint): void {
    const s = this.subs.get(key(session, requestId));
    if (s) s.repairs++;
  }

  /** The subscription ended: its set once more with `ended`; null when it is not recorded. */
  end(
    session: number, requestId: bigint, end: SubscriptionEnd, timestamp: number, trackId?: (name: string) => string | undefined,
  ): MetricSet | null {
    const k = key(session, requestId);
    const s = this.subs.get(k);
    if (!s) return null;
    this.subs.delete(k);
    if (s.alias !== null && this.firstObjectDue.get(s.alias) === s) this.firstObjectDue.delete(s.alias);
    s.state = end.state;
    return this.setOf(s, timestamp, trackId?.(s.trackName), {
      ended: true,
      errorCode: end.errorCode === undefined ? undefined : Number(end.errorCode),
      reason: end.reason || undefined,
    });
  }

  /** Every subscription of an ended session, once more with `ended`. */
  endSession(session: number, end: SubscriptionEnd, timestamp: number, trackId?: (name: string) => string | undefined): MetricSet[] {
    const ended: MetricSet[] = [];
    for (const s of [...this.subs.values()]) {
      if (s.session !== session) continue;
      const set = this.end(session, s.requestId, end, timestamp, trackId);
      if (set) ended.push(set);
    }
    return ended;
  }

  /** The sets of session `session`'s subscriptions. */
  sets(session: number, timestamp: number, trackId: (name: string) => string | undefined): MetricSet[] {
    const sets: MetricSet[] = [];
    for (const s of this.subs.values()) {
      if (s.session === session) sets.push(this.setOf(s, timestamp, trackId(s.trackName)));
    }
    return sets;
  }

  private setOf(s: Sub, timestamp: number, trackId: string | undefined, extra: Record<string, unknown> = {}): MetricSet {
    const pausedNowMs = s.pausedSinceMs === null ? 0 : this.nowMs() - s.pausedSinceMs;
    return metricSet('subscription', `subscription:${s.session}:${s.requestId}`, timestamp, {
      namespace: s.namespace,
      trackName: s.trackName,
      sessionId: `session:${s.session}`,
      trackId,
      requestId: Number(s.requestId),
      state: s.state,
      paused: s.paused,
      priority: s.priority,
      groupOrder: s.groupOrder,
      responseTime: s.responseTime.snapshot(),
      firstObjectTime: s.firstObjectSec,
      totalPauseTime: (s.pauseMs + pausedNowMs) / 1000,
      repairRequestCount: s.repairs,
      ...extra,
    });
  }
}
