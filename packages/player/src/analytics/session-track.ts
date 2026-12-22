/**
 * The session-level analytics track `.session/analytics`: read the server's for its guidance, and
 * serve the client's own Metric Reports when the server subscribes.
 *
 * @see draft-marzot-moq-client-analytics, Session-Level Analytics Track
 * @module
 */

import { isRequestStreamDraft } from '@openmoq/transport';
import type { ControlMessage, DraftVersion, MoqtObject } from '@openmoq/transport';
import { MIN_REPORT_INTERVAL_MS } from './catalog.js';
import { ANALYTICS_REPORT_VERSION, newReporterId, reporterInfo } from './report.js';
import type { MetricReport, MetricSet, ReporterInfo } from './report.js';
import { AnalyticsTrackPublisher } from './track-publisher.js';
import type { AnalyticsLog, AnalyticsPublishConnection } from './track-publisher.js';

export const SESSION_TRACK_NAMESPACE = '.session';
export const SESSION_ANALYTICS_TRACK = 'analytics';
/** Report interval without guidance, ms. */
export const DEFAULT_SESSION_REPORT_INTERVAL_MS = 2000;

/** Whether a Full Track Name is `.session/analytics`. */
export function isSessionAnalyticsTrack(namespace: readonly Uint8Array[], trackName: Uint8Array): boolean {
  const td = new TextDecoder();
  return namespace.length === 1 && td.decode(namespace[0]) === SESSION_TRACK_NAMESPACE
    && td.decode(trackName) === SESSION_ANALYTICS_TRACK;
}

/** The server's guidance, as this client applies it. */
export interface Guidance {
  readonly metricSets?: readonly string[];
  readonly intervalMs?: number;
}

/** Guidance from a report's `guidance` member; null when absent or not a map. */
export function parseGuidance(value: unknown): Guidance | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const g = value as Record<string, unknown>;
  const sets = g['metricSets'];
  const interval = g['reportInterval'];
  return {
    ...(Array.isArray(sets) && sets.every((s) => typeof s === 'string') ? { metricSets: sets as string[] } : {}),
    ...(typeof interval === 'number' && Number.isFinite(interval)
      ? { intervalMs: Math.max(MIN_REPORT_INTERVAL_MS, Math.round(interval)) } : {}),
  };
}

function sameGuidance(a: Guidance | null, b: Guidance): boolean {
  return a !== null && JSON.stringify(a) === JSON.stringify(b);
}

/** The subset of MoqtConnection the session track uses. */
export interface SessionTrackConnection extends AnalyticsPublishConnection {
  readonly draftVersion: DraftVersion;
  subscribeTrack(
    namespace: Uint8Array[], name: Uint8Array, options?: { onObject?: (obj: MoqtObject) => void },
  ): Promise<{ readonly requestId: bigint; unsubscribe(): Promise<void> }>;
  acceptSubscribe(requestId: bigint, trackAlias: bigint): Promise<void>;
}

export interface SessionAnalyticsOptions {
  /** The metric sets for a report at `now`; `environment` when the guidance asks for that set. */
  readonly collect: (now: number, environment: boolean) => MetricSet[] | Promise<MetricSet[]>;
  /** A fresh track alias for the served track. */
  readonly nextAlias: () => bigint;
  readonly reporterId?: string;
  readonly reporter?: ReporterInfo | Promise<ReporterInfo>;
  readonly log?: AnalyticsLog;
  /** Wall clock, ms since the epoch. */
  readonly now?: () => number;
  /** The server's track: its first report (true) or a refusal (false). */
  readonly onServerTrack?: (served: boolean) => void;
  readonly onGuidance?: (guidance: Guidance) => void;
  /** Reporting to the server started or changed (interval in ms), or ended (null). */
  readonly onReporting?: (intervalMs: number | null) => void;
}

/** The server's latest report about the session: its reporter, and its sets merged by set ID. */
export interface ServerSessionReport {
  readonly reporter: Readonly<Record<string, unknown>>;
  /** The newest report's generatedAt, ms since the epoch. */
  readonly generatedAt: number | undefined;
  /** When the newest report arrived, ms since the epoch. */
  readonly receivedAt: number;
  readonly sets: readonly MetricSet[];
}

/** A set this much older than the newest report is one the server stopped reporting. */
const SERVER_SET_STALE_MS = 10_000;

/** The session track of one session, both directions. */
export class SessionAnalytics {
  readonly reporterId: string;
  private readonly now: () => number;
  private readonly info: Promise<ReporterInfo>;
  private guidanceInEffect: Guidance | null = null;
  private serverRequest: bigint | null = null;
  private serverSub: { unsubscribe(): Promise<void> } | null = null;
  private reading = false;
  private serverSeen = false;
  private serverReporter: Record<string, unknown> = {};
  private serverGeneratedAt: number | undefined;
  private serverReceivedAt = 0;
  /** The server's sets by ID, each the merge of what its reports said. */
  private readonly serverSets = new Map<string, MetricSet>();
  private served: { readonly requestId: bigint; readonly publisher: AnalyticsTrackPublisher } | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private sequence = 0;
  private stopped = false;

  constructor(private readonly conn: SessionTrackConnection, private readonly opts: SessionAnalyticsOptions) {
    this.reporterId = opts.reporterId ?? newReporterId();
    this.now = opts.now ?? Date.now;
    this.info = Promise.resolve(opts.reporter).then(reporterInfo, () => ({}));
  }

  /** The guidance in effect; null before any. */
  get guidance(): Guidance | null { return this.guidanceInEffect; }

  /** The server's latest report about this session; null before the first. */
  get serverReport(): ServerSessionReport | null {
    if (!this.serverSeen) return null;
    return {
      reporter: this.serverReporter, generatedAt: this.serverGeneratedAt, receivedAt: this.serverReceivedAt,
      sets: [...this.serverSets.values()],
    };
  }

  /**
   * SUBSCRIBE to the server's track, once. A refusal ends it; the session goes on. Resolves true when subscribed,
   * false when refused, null when no SUBSCRIBE was sent.
   */
  async readServerTrack(): Promise<boolean | null> {
    if (this.stopped || this.reading || !isRequestStreamDraft(this.conn.draftVersion)) return null;
    this.reading = true;
    const te = new TextEncoder();
    try {
      const sub = await this.conn.subscribeTrack([te.encode(SESSION_TRACK_NAMESPACE)], te.encode(SESSION_ANALYTICS_TRACK), {
        onObject: (obj) => this.onServerObject(obj),
      });
      this.serverRequest = sub.requestId;
      if (this.stopped) {
        void sub.unsubscribe().catch(() => {});
        return true;
      }
      this.serverSub = sub;
      return true;
    } catch {
      if (!this.stopped) this.opts.onServerTrack?.(false);
      return false;
    }
  }

  /** Answer a peer SUBSCRIBE when it is for `.session/analytics`; false otherwise. */
  onSubscribe(requestId: bigint, namespace: readonly Uint8Array[], trackName: Uint8Array): boolean {
    if (this.stopped || !isSessionAnalyticsTrack(namespace, trackName)) return false;
    void this.serve(requestId);
    return true;
  }

  /** The server ended its subscription to our track. */
  onSubscribeClosed(requestId: bigint): void {
    if (this.served?.requestId !== requestId) return;
    this.endServing();
  }

  /** Claim a control message for either direction; true when it was this track's. */
  onControlMessage(msg: ControlMessage): boolean {
    if (!('requestId' in msg)) return false;
    const id = BigInt((msg as { requestId: bigint | number }).requestId);
    if (this.served && id === this.served.requestId) {
      if (msg.type === 'UNSUBSCRIBE') this.endServing();
      return true;
    }
    return this.serverRequest !== null && id === this.serverRequest;
  }

  /** End both directions: PUBLISH_DONE for the served track, and unsubscribe from the server's. */
  async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    this.clearTimer();
    const served = this.served;
    this.served = null;
    const sub = this.serverSub;
    this.serverSub = null;
    await Promise.all([
      served?.publisher.stop(),
      sub?.unsubscribe().catch(() => {}),
    ]);
  }

  /** Collect and send one report now. */
  async tick(): Promise<boolean> {
    const served = this.served;
    if (this.stopped || !served || served.publisher.state !== 'active') return false;
    const wanted = this.guidanceInEffect?.metricSets;
    const now = this.now();
    let sets: MetricSet[];
    try {
      sets = await this.opts.collect(now, wanted?.includes('environment') ?? false);
    } catch (err) {
      this.opts.log?.warn('Analytics: collecting metric sets failed: %s', (err as Error)?.message ?? String(err));
      return false;
    }
    const report: MetricReport = {
      version: ANALYTICS_REPORT_VERSION,
      reporter: { id: this.reporterId, ...await this.info },
      generatedAt: now,
      sequence: this.sequence,
      sets: wanted ? sets.filter((s) => wanted.includes(s.type)) : sets.filter((s) => s.type !== 'environment'),
    };
    const sent = await served.publisher.send(report);
    if (sent) this.sequence++;
    // The send can stop the publisher.
    if ((served.publisher.state as string) === 'stopped' && this.served === served) this.endServing();
    return sent;
  }

  private async serve(requestId: bigint): Promise<void> {
    const alias = this.opts.nextAlias();
    try {
      await this.conn.acceptSubscribe(requestId, alias);
    } catch (err) {
      this.opts.log?.warn('Analytics: accepting the SUBSCRIBE to .session/analytics failed: %s', (err as Error)?.message ?? String(err));
      return;
    }
    if (this.stopped) return;
    const previous = this.served;
    const publisher = new AnalyticsTrackPublisher(this.conn, [SESSION_TRACK_NAMESPACE], SESSION_ANALYTICS_TRACK, alias, this.opts.log);
    publisher.serveAccepted(requestId);
    this.served = { requestId, publisher };
    void previous?.publisher.stop();
    this.schedule();
  }

  private endServing(): void {
    if (!this.served) return;
    this.served = null;
    this.clearTimer();
    this.opts.onReporting?.(null);
  }

  private schedule(): void {
    this.clearTimer();
    if (!this.served || this.stopped) return;
    const intervalMs = this.guidanceInEffect?.intervalMs ?? DEFAULT_SESSION_REPORT_INTERVAL_MS;
    this.timer = setInterval(() => { void this.tick(); }, intervalMs);
    this.opts.onReporting?.(intervalMs);
  }

  private clearTimer(): void {
    if (this.timer !== null) clearInterval(this.timer);
    this.timer = null;
  }

  private onServerObject(obj: MoqtObject): void {
    if (this.stopped || obj.kind !== 'data' || obj.payload.byteLength === 0) return;
    let report: unknown;
    try {
      report = JSON.parse(new TextDecoder().decode(obj.payload));
    } catch {
      return;
    }
    if (!this.serverSeen) {
      this.serverSeen = true;
      this.opts.onServerTrack?.(true);
    }
    this.noteServerReport(report);
    const guidance = parseGuidance((report as { guidance?: unknown } | null)?.guidance);
    if (guidance === null || sameGuidance(this.guidanceInEffect, guidance)) return;
    const intervalChanged = guidance.intervalMs !== this.guidanceInEffect?.intervalMs;
    this.guidanceInEffect = guidance;
    this.opts.onGuidance?.(guidance);
    if (intervalChanged) this.schedule();
  }

  /** Keep the server's reporter and merge its sets by ID; an ended set, or one gone stale, is dropped. */
  private noteServerReport(report: unknown): void {
    if (typeof report !== 'object' || report === null) return;
    const r = report as { reporter?: unknown; generatedAt?: unknown; sets?: unknown };
    if (typeof r.reporter === 'object' && r.reporter !== null && !Array.isArray(r.reporter)) {
      this.serverReporter = r.reporter as Record<string, unknown>;
    }
    if (typeof r.generatedAt === 'number' && Number.isFinite(r.generatedAt)) this.serverGeneratedAt = r.generatedAt;
    this.serverReceivedAt = this.now();
    if (Array.isArray(r.sets)) {
      for (const s of r.sets) {
        if (typeof s !== 'object' || s === null || Array.isArray(s)) continue;
        const set = s as MetricSet;
        if (typeof set.id !== 'string' || typeof set.type !== 'string' || typeof set.timestamp !== 'number') continue;
        if (set['ended'] === true) this.serverSets.delete(set.id);
        else this.serverSets.set(set.id, { ...this.serverSets.get(set.id), ...set });
      }
    }
    const newest = this.serverGeneratedAt;
    if (newest === undefined) return;
    for (const [id, set] of this.serverSets) {
      if (newest - set.timestamp > SERVER_SET_STALE_MS) this.serverSets.delete(id);
    }
  }
}
