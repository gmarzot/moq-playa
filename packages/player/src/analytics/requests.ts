/**
 * `requests` metric sets: one session's requests per kind and direction.
 *
 * @see draft-marzot-moq-client-analytics, requests
 * @module
 */

import { Histogram } from './histogram.js';
import { metricSet } from './report.js';
import type { MetricSet } from './report.js';

export type RequestKind = 'subscribe' | 'fetch' | 'publish' | 'publish-namespace' | 'subscribe-namespace' | 'track-status';
export type RequestDirection = 'incoming' | 'outgoing';

/** Upper bounds (s) of the response-time histogram. */
export const RESPONSE_TIME_BOUNDS = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5] as const;

interface RequestCounts {
  readonly kind: RequestKind;
  readonly direction: RequestDirection;
  count: number;
  succeeded: number;
  failed: number;
  cancelled: number;
  /** Start times (ms) of requests not yet answered, by request ID. */
  readonly pending: Map<bigint, number>;
  /** Start times (ms) of requests sent before their ID was known. */
  readonly unnamed: number[];
  readonly times: Histogram;
  readonly errorCodes: Map<number, number>;
}

/** One session's requests, per kind and direction. */
export class RequestTally {
  private readonly byKey = new Map<string, RequestCounts>();
  /** Responses to IDs not yet known while some request was sent without its ID, at most EARLY_MAX. */
  private readonly early = new Map<bigint, { atMs: number; errorCode: bigint | undefined }>();
  private static readonly EARLY_MAX = 16;
  /** Cancelled requests as `<direction>:<id>`, at most WITHDRAWN_MAX; a late answer to one is not counted. */
  private readonly withdrawn = new Set<string>();
  private static readonly WITHDRAWN_MAX = 1_024;

  constructor(private readonly nowMs: () => number = () => performance.now()) {}

  received(kind: RequestKind, requestId: bigint): void {
    this.open(kind, 'incoming', requestId);
  }

  /** `errorCode` for a REQUEST_ERROR; absent for a success. */
  answered(kind: RequestKind, requestId: bigint, errorCode?: bigint): void {
    this.close(kind, 'incoming', requestId, errorCode);
  }

  /** `requestId` may be unknown when the request goes out; its response then closes the oldest such request. */
  sent(kind: RequestKind, requestId?: bigint): void {
    this.open(kind, 'outgoing', requestId);
  }

  responded(kind: RequestKind, requestId: bigint, errorCode?: bigint): void {
    this.close(kind, 'outgoing', requestId, errorCode);
  }

  /** A request known only by its outcome: no ID and no response time. `failed` with no code adds none to `errorCodes`. */
  outcome(kind: RequestKind, direction: RequestDirection, result: 'succeeded' | 'failed'): void {
    const c = this.counts(kind, direction);
    c.count++;
    c[result]++;
  }

  /** A response to an outgoing request of any kind, by its ID; false when the ID is neither pending nor recently cancelled. */
  responseTo(requestId: bigint, errorCode?: bigint): boolean {
    if (this.withdrawn.delete(`outgoing:${requestId}`)) return true;
    for (const c of this.byKey.values()) {
      if (c.direction === 'outgoing' && c.pending.has(requestId)) {
        this.close(c.kind, 'outgoing', requestId, errorCode);
        return true;
      }
    }
    if ([...this.byKey.values()].some((c) => c.unnamed.length > 0)) {
      this.early.set(requestId, { atMs: this.nowMs(), errorCode });
      if (this.early.size > RequestTally.EARLY_MAX) this.early.delete(this.early.keys().next().value as bigint);
    }
    return false;
  }

  /**
   * The sender withdrew request `requestId` of any kind before its answer: this endpoint for `outgoing`, the peer for
   * `incoming`. False when no such request awaits its answer.
   */
  cancelled(direction: RequestDirection, requestId: bigint): boolean {
    for (const c of this.byKey.values()) {
      if (c.direction !== direction || !c.pending.delete(requestId)) continue;
      c.cancelled++;
      this.withdrawn.add(`${direction}:${requestId}`);
      if (this.withdrawn.size > RequestTally.WITHDRAWN_MAX) this.withdrawn.delete(this.withdrawn.values().next().value as string);
      return true;
    }
    return false;
  }

  /** The oldest request of `kind` sent without its ID has `requestId`; a response that came first closes it now. */
  named(kind: RequestKind, requestId: bigint): void {
    const c = this.counts(kind, 'outgoing');
    const startMs = c.unnamed.shift();
    if (startMs === undefined) return;
    const early = this.early.get(requestId);
    if (!early) {
      c.pending.set(requestId, startMs);
      return;
    }
    this.early.delete(requestId);
    c.pending.set(requestId, startMs);
    this.close(kind, 'outgoing', requestId, early.errorCode, early.atMs);
  }

  /** The sets of session number `session`, labelled `requests:<session>:<kind>:<direction>`. */
  sets(session: number, now: number): MetricSet[] {
    return [...this.byKey.values()].map((c) => metricSet('requests', `requests:${session}:${c.kind}:${c.direction}`, now, {
      kind: c.kind,
      direction: c.direction,
      sessionId: `session:${session}`,
      count: c.count,
      succeeded: c.succeeded,
      failed: c.failed,
      cancelled: c.cancelled,
      active: c.pending.size + c.unnamed.length,
      responseTime: c.times.snapshot(),
      errorCodes: c.errorCodes.size > 0 ? [...c.errorCodes].sort(([a], [b]) => a - b) : undefined,
    }));
  }

  private counts(kind: RequestKind, direction: RequestDirection): RequestCounts {
    const key = `${kind}:${direction}`;
    let c = this.byKey.get(key);
    if (!c) {
      c = {
        kind, direction, count: 0, succeeded: 0, failed: 0, cancelled: 0, pending: new Map(), unnamed: [],
        times: new Histogram(RESPONSE_TIME_BOUNDS), errorCodes: new Map(),
      };
      this.byKey.set(key, c);
    }
    return c;
  }

  private open(kind: RequestKind, direction: RequestDirection, requestId: bigint | undefined): void {
    const c = this.counts(kind, direction);
    c.count++;
    if (requestId === undefined) c.unnamed.push(this.nowMs());
    else c.pending.set(requestId, this.nowMs());
  }

  private close(
    kind: RequestKind, direction: RequestDirection, requestId: bigint, errorCode: bigint | undefined, atMs = this.nowMs(),
  ): void {
    if (this.withdrawn.delete(`${direction}:${requestId}`)) return;
    const c = this.counts(kind, direction);
    let startMs = c.pending.get(requestId);
    if (startMs !== undefined) c.pending.delete(requestId);
    else startMs = c.unnamed.shift();
    if (startMs !== undefined) c.times.observe((atMs - startMs) / 1000);
    // Answered without being seen: counted, with no response time.
    else c.count++;
    if (errorCode === undefined) {
      c.succeeded++;
    } else {
      c.failed++;
      const code = Number(errorCode);
      c.errorCodes.set(code, (c.errorCodes.get(code) ?? 0) + 1);
    }
  }
}
