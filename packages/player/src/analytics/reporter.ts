/**
 * Periodic Metric Reports on an analytics track: collect the host's metric sets every interval,
 * keep the requested types, and publish one report per tick.
 *
 * @see draft-marzot-moq-analytics, Metric Reports and Catalog-Directed Delivery
 * @module
 */

import { analyticsNamespace } from './catalog.js';
import type { AnalyticsRequest } from './catalog.js';
import { ANALYTICS_REPORT_VERSION, newReporterId, reporterInfo } from './report.js';
import type { MetricReport, MetricSet, ReporterInfo } from './report.js';
import { AnalyticsTrackPublisher } from './track-publisher.js';
import type { AnalyticsLog, AnalyticsPublishConnection } from './track-publisher.js';
import type { ControlMessage } from '@openmoq/transport';

export interface AnalyticsSessionOptions {
  /** The host's metric sets at time `now` (ms since the epoch). */
  readonly collect: (now: number) => MetricSet[] | Promise<MetricSet[]>;
  /** Track alias for the PUBLISH; must not collide with the host's other published tracks. */
  readonly trackAlias: bigint;
  readonly reporterId?: string;
  /** The next `sequence`, shared with the reporter this one continues; absent, it starts at 0. */
  readonly sequence?: { next: number };
  /** userId, client and location for every report; a promise is awaited before the first. */
  readonly reporter?: ReporterInfo | Promise<ReporterInfo>;
  readonly log?: AnalyticsLog;
  /** Wall clock, ms since the epoch. */
  readonly now?: () => number;
}

/** One reporter publishing on one session. */
export class AnalyticsSession {
  readonly reporterId: string;
  readonly namespace: readonly string[];
  private readonly publisher: AnalyticsTrackPublisher;
  private readonly now: () => number;
  private readonly info: Promise<ReporterInfo>;
  private timer: ReturnType<typeof setInterval> | null = null;
  private readonly sequence: { next: number };
  private stopped = false;
  /** The final report is being made: no other report goes out. */
  private finishing = false;
  /** Settles once every report being made has gone out or been dropped. */
  private inFlight: Promise<unknown> = Promise.resolve();

  constructor(
    conn: AnalyticsPublishConnection,
    readonly request: AnalyticsRequest,
    private readonly opts: AnalyticsSessionOptions,
  ) {
    this.reporterId = opts.reporterId ?? newReporterId();
    this.sequence = opts.sequence ?? { next: 0 };
    this.namespace = analyticsNamespace(request.namespace, this.reporterId);
    this.now = opts.now ?? Date.now;
    this.info = Promise.resolve(opts.reporter).then(reporterInfo, (err: unknown) => {
      opts.log?.warn('Analytics: reporter info unavailable: %s', (err as Error)?.message ?? String(err));
      return {};
    });
    this.publisher = new AnalyticsTrackPublisher(conn, this.namespace, request.trackName, opts.trackAlias, opts.log);
  }

  get state(): AnalyticsTrackPublisher['state'] { return this.publisher.state; }

  /** The track's PUBLISH request ID; null before it is known. */
  get requestId(): bigint | null { return this.publisher.requestId; }

  /** PUBLISH the track and report every interval until stopped. */
  async start(): Promise<void> {
    if (this.stopped || this.timer !== null) return;
    this.timer = setInterval(() => { void this.tick(); }, this.request.intervalMs);
    await this.publisher.start();
    if (this.publisherStopped()) this.clearTimer();
  }

  /** Route a control message; true when it was this track's. */
  onControlMessage(msg: ControlMessage): boolean {
    const mine = this.publisher.onControlMessage(msg);
    if (mine && this.publisherStopped()) this.clearTimer();
    return mine;
  }

  /** The track's Largest Location for a peer's REQUEST_UPDATE on `requestId`, or null. */
  largestLocation(requestId: bigint): { group: bigint; object: bigint } | null {
    return this.publisher.largestLocation(requestId);
  }

  /** Collect and send one report now. */
  tick(): Promise<boolean> {
    if (this.finishing) return Promise.resolve(false);
    const run = this.report(this.now());
    this.inFlight = Promise.all([this.inFlight, run.catch(() => false)]).then(() => {});
    return run;
  }

  /** Send one last report, its sets those `final` makes of the collected ones, then end the track. */
  async finish(final: (sets: MetricSet[]) => MetricSet[]): Promise<void> {
    if (this.stopped || this.finishing) return;
    this.finishing = true;
    this.clearTimer();
    if (this.publisher.state === 'active') {
      const now = this.now();
      // Collected at once: the host may be tearing down what it reads.
      const collected = (async () => final(await this.opts.collect(now)))();
      collected.catch(() => {});
      await this.inFlight;
      await this.report(now, collected);
    }
    await this.stop();
  }

  /** One report made at `now`: of the sets collected then, or with `final` the last report's. */
  private async report(now: number, final?: Promise<MetricSet[]>): Promise<boolean> {
    if (this.stopped || !this.publisher.ready) return false;
    let sets: MetricSet[];
    try {
      sets = await (final ?? this.opts.collect(now));
    } catch (err) {
      this.opts.log?.warn('Analytics: collecting metric sets failed: %s', (err as Error)?.message ?? String(err));
      return false;
    }
    const wanted = this.request.metricSets;
    const info = await this.info;
    // Only for a report that goes out now; taken before the send and never given back.
    if (this.stopped || !this.publisher.ready || (this.finishing && !final)) return false;
    const sequence = this.sequence.next++;
    const report: MetricReport = {
      version: ANALYTICS_REPORT_VERSION,
      reporter: { id: this.reporterId, ...info },
      generatedAt: now,
      sequence,
      sets: wanted ? sets.filter((s) => wanted.includes(s.type)) : sets,
    };
    const sent = await this.publisher.send(report);
    if (this.publisherStopped()) this.clearTimer();
    return sent;
  }

  async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    this.clearTimer();
    await this.publisher.stop();
  }

  private publisherStopped(): boolean {
    return this.publisher.state === 'stopped';
  }

  private clearTimer(): void {
    if (this.timer !== null) clearInterval(this.timer);
    this.timer = null;
  }
}
