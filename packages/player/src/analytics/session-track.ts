/**
 * The session-level analytics track `.session/analytics`: read the server's for its reports and report request, and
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
import { ANALYTICS_PUBLISHER_PRIORITY, AnalyticsTrackPublisher } from './track-publisher.js';
import type { AnalyticsLog, AnalyticsPublishConnection } from './track-publisher.js';

export const SESSION_TRACK_NAMESPACE = '.session';
export const SESSION_ANALYTICS_TRACK = 'analytics';
/** Report interval without the server's request, ms. */
export const DEFAULT_SESSION_REPORT_INTERVAL_MS = 2000;

/** Whether a Full Track Name is `.session/analytics`. */
export function isSessionAnalyticsTrack(namespace: readonly Uint8Array[], trackName: Uint8Array): boolean {
  const td = new TextDecoder();
  return namespace.length === 1 && td.decode(namespace[0]) === SESSION_TRACK_NAMESPACE
    && td.decode(trackName) === SESSION_ANALYTICS_TRACK;
}

/** A report request: which metric sets, how often, whether as delta reports, and from a server where. Empty withdraws. */
export interface ReportRequest {
  readonly metricSets?: readonly string[];
  readonly intervalMs?: number;
  readonly deltaReports?: boolean;
  /** From a server only: the collection point at which it asks for the client's reports. */
  readonly connectionURI?: string;
}

/** A report's `reportRequest` member; null when absent or not a map. */
export function parseReportRequest(value: unknown): ReportRequest | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const r = value as Record<string, unknown>;
  const sets = r['metricSets'];
  const interval = r['reportInterval'];
  return {
    ...(Array.isArray(sets) && sets.every((s) => typeof s === 'string') ? { metricSets: sets as string[] } : {}),
    ...(typeof interval === 'number' && Number.isFinite(interval)
      ? { intervalMs: Math.max(MIN_REPORT_INTERVAL_MS, Math.round(interval)) } : {}),
    ...(typeof r['deltaReports'] === 'boolean' ? { deltaReports: r['deltaReports'] } : {}),
    ...(typeof r['connectionURI'] === 'string' ? { connectionURI: r['connectionURI'] } : {}),
  };
}

/** The wire form of a client's own report request. */
function reportRequestMember(request: ReportRequest): Record<string, unknown> {
  return {
    ...(request.metricSets ? { metricSets: [...request.metricSets] } : {}),
    ...(request.intervalMs !== undefined ? { reportInterval: request.intervalMs } : {}),
    ...(request.deltaReports !== undefined ? { deltaReports: request.deltaReports } : {}),
  };
}

const isEmpty = (request: ReportRequest | null): boolean => request === null || Object.keys(request).length === 0;

function sameRequest(a: ReportRequest | null, b: ReportRequest): boolean {
  return a !== null && JSON.stringify(a) === JSON.stringify(b);
}

/** The client's reports are the objects of one open group on one stream. */
const ONE_STREAM = { oneStream: true } as const;
/** The client's PUBLISH sets the lowest Subscriber Priority too. */
const PUBLISHED = { ...ONE_STREAM, subscriberPriority: ANALYTICS_PUBLISHER_PRIORITY } as const;

/** How often a track that carries only the client's own request repeats it. */
const OWN_REQUEST_REFRESH_MS = 30_000;
/**
 * How long a new session waits for the server's SUBSCRIBE before publishing only to carry the client's own request:
 * a PUBLISH in flight makes the server's SUBSCRIBE to the same track a duplicate.
 */
export const OWN_REQUEST_PUBLISH_DELAY_MS = 2_000;

/** The subset of MoqtConnection the session track uses. */
export interface SessionTrackConnection extends AnalyticsPublishConnection {
  readonly draftVersion: DraftVersion;
  subscribeTrack(
    namespace: Uint8Array[], name: Uint8Array, options?: { onObject?: (obj: MoqtObject) => void },
  ): Promise<{ readonly requestId: bigint; unsubscribe(): Promise<void> }>;
  acceptSubscribe(requestId: bigint, trackAlias: bigint): Promise<void>;
}

export interface SessionAnalyticsOptions {
  /** The metric sets for a report at `now`; `environment` when the server's request asks for that set. */
  readonly collect: (now: number, environment: boolean) => MetricSet[] | Promise<MetricSet[]>;
  /** A fresh track alias for the client's track. */
  readonly nextAlias: () => bigint;
  readonly reporterId?: string;
  readonly reporter?: ReporterInfo | Promise<ReporterInfo>;
  readonly log?: AnalyticsLog;
  /** Wall clock, ms since the epoch. */
  readonly now?: () => number;
  /** The server's track: its first report (true) or a refusal (false). */
  readonly onServerTrack?: (served: boolean) => void;
  readonly onReportRequest?: (request: ReportRequest) => void;
  /** Reporting to the server started or changed (interval in ms), or ended (null). */
  readonly onReporting?: (intervalMs: number | null) => void;
  /**
   * The client's PUBLISH of its track, for request counts: sent, its request ID once known, and its response, for a
   * host that does not see the responses this track claims.
   */
  readonly onPublish?: {
    sent(): void;
    named?(requestId: bigint): void;
    answered?(requestId: bigint, errorCode?: bigint): void;
  };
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

/** The latest report of `.session/analytics` one way: its location and payload as sent or received. */
export interface SessionTrackGroup {
  readonly groupId: bigint;
  readonly objectId: bigint;
  /** When it was sent or received, ms since the epoch. */
  readonly at: number;
  readonly payload: Uint8Array;
}

/** The latest group each way: the client's last report sent, the server's last received. */
export interface SessionTrackGroups {
  readonly sent: SessionTrackGroup | null;
  readonly received: SessionTrackGroup | null;
}

/** The session track of one session, both directions. */
export class SessionAnalytics {
  readonly reporterId: string;
  private readonly now: () => number;
  private readonly info: Promise<ReporterInfo>;
  private serverRequestInEffect: ReportRequest | null = null;
  /** The client's own request for the server's reports; null when none. */
  private ownRequest: ReportRequest | null = null;
  /** A withdrawn own request still to be sent as an empty one. */
  private withdrawPending = false;
  /** The server refused the track the client published: not published again on this session. */
  private publishRefused = false;
  /** The server ended the track the client published: published again only for a changed request of the server's. */
  private publishEnded = false;
  private serverRequest: bigint | null = null;
  private serverSub: { unsubscribe(): Promise<void> } | null = null;
  private reading = false;
  private serverSeen = false;
  private serverReporter: Record<string, unknown> = {};
  private serverGeneratedAt: number | undefined;
  private serverReceivedAt = 0;
  /** The server's sets by ID, each the merge of what its reports said. */
  private readonly serverSets = new Map<string, MetricSet>();
  /** The client's track: served on the server's SUBSCRIBE, or published on the session. */
  private out: { readonly mode: 'served' | 'published'; readonly publisher: AnalyticsTrackPublisher } | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private lastSent: SessionTrackGroup | null = null;
  private lastReceived: SessionTrackGroup | null = null;
  /** The interval last passed to onReporting; null when not reporting. */
  private reportingMs: number | null = null;
  private sequence = 0;
  private stopped = false;
  /** The final report is being made: no other report goes out. */
  private finishing = false;
  /** Settles once every report being made has gone out or been dropped. */
  private inFlight: Promise<unknown> = Promise.resolve();
  /** Set until OWN_REQUEST_PUBLISH_DELAY_MS after the session track was made. */
  private holdTimer: ReturnType<typeof setTimeout> | null;
  /** The server's SUBSCRIBEs being accepted. */
  private accepting = 0;
  /** A SUBSCRIBE of the server's that crossed the client's PUBLISH: served only if the PUBLISH ends. */
  private crossed: AnalyticsTrackPublisher | null = null;

  constructor(private readonly conn: SessionTrackConnection, private readonly opts: SessionAnalyticsOptions) {
    this.reporterId = opts.reporterId ?? newReporterId();
    this.now = opts.now ?? Date.now;
    this.info = Promise.resolve(opts.reporter).then(reporterInfo, () => ({}));
    this.holdTimer = setTimeout(() => {
      this.holdTimer = null;
      if (!this.out) this.reconcile();
    }, OWN_REQUEST_PUBLISH_DELAY_MS);
  }

  /** The server's report request in effect; null before any. */
  get reportRequest(): ReportRequest | null { return this.serverRequestInEffect; }

  /**
   * The client's own request for the server's reports, sent in its reports on its track; null withdraws it. Without
   * a track open, the client publishes one only to carry the request.
   */
  setOwnRequest(request: ReportRequest | null): void {
    if (this.stopped || this.finishing) return;
    const next = isEmpty(request) ? null : request;
    if (JSON.stringify(next) === JSON.stringify(this.ownRequest)) return;
    if (next === null && this.ownRequest !== null && this.out) this.withdrawPending = true;
    this.ownRequest = next;
    this.reconcile();
    void this.tick();
  }

  /** The server's latest report about this session; null before the first. */
  get serverReport(): ServerSessionReport | null {
    if (!this.serverSeen) return null;
    return {
      reporter: this.serverReporter, generatedAt: this.serverGeneratedAt, receivedAt: this.serverReceivedAt,
      sets: [...this.serverSets.values()],
    };
  }

  /** The latest group each way, payloads as on the wire. */
  get latestGroups(): SessionTrackGroups {
    return { sent: this.lastSent, received: this.lastReceived };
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
    if (this.stopped || this.finishing || !isSessionAnalyticsTrack(namespace, trackName)) return false;
    void this.serve(requestId);
    return true;
  }

  /** The server ended its subscription to our track. */
  onSubscribeClosed(requestId: bigint): void {
    if (this.crossed?.requestId === requestId) this.crossed = null;
    if (this.out?.mode !== 'served' || this.out.publisher.requestId !== requestId) return;
    this.endOut();
  }

  /** Claim a control message for either direction; true when it was this track's. */
  onControlMessage(msg: ControlMessage): boolean {
    if (!('requestId' in msg)) return false;
    const id = BigInt((msg as { requestId: bigint | number }).requestId);
    const out = this.out;
    if (out?.mode === 'served' && id === out.publisher.requestId) {
      if (msg.type === 'UNSUBSCRIBE') this.endOut();
      return true;
    }
    if (this.crossed !== null && id === this.crossed.requestId) {
      if (msg.type === 'UNSUBSCRIBE') this.crossed = null;
      return true;
    }
    if (out?.mode === 'published') {
      const wasActive = out.publisher.state === 'active';
      if (out.publisher.onControlMessage(msg)) {
        if (out.publisher.state === 'stopped') this.endOut(true);
        else if (!wasActive && (out.publisher.state as string) === 'active') void this.tick();
        return true;
      }
    }
    return this.serverRequest !== null && id === this.serverRequest;
  }

  /** End both directions: PUBLISH_DONE for the client's track, and unsubscribe from the server's. */
  async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    this.clearTimer();
    if (this.holdTimer !== null) clearTimeout(this.holdTimer);
    this.holdTimer = null;
    const out = this.out;
    this.out = null;
    const crossed = this.crossed;
    this.crossed = null;
    const sub = this.serverSub;
    this.serverSub = null;
    await Promise.all([
      out?.publisher.stop(),
      crossed?.stop(),
      sub?.unsubscribe().catch(() => {}),
    ]);
  }


  /** Collect and send one report now: the metric sets the server asks for, and the client's own request. */
  tick(): Promise<boolean> {
    if (this.finishing) return Promise.resolve(false);
    const run = this.report(this.now());
    this.inFlight = Promise.all([this.inFlight, run.catch(() => false)]).then(() => {});
    return run;
  }

  /**
   * Send one last report, its sets those `final` makes of the collected ones, then end both directions. Without an
   * active track that carries metric sets, only ends them.
   */
  async finish(final: (sets: MetricSet[]) => MetricSet[]): Promise<void> {
    if (this.stopped || this.finishing) return;
    this.finishing = true;
    this.clearTimer();
    const out = this.out;
    if (out?.publisher.state === 'active' && this.carriesSets()) {
      const now = this.now();
      // Collected at once: the host may be tearing down what it reads.
      const collected = (async () => final(await this.opts.collect(now, this.wantsEnvironment())))();
      collected.catch(() => {});
      await this.inFlight;
      await this.report(now, collected);
    }
    await this.stop();
  }

  private wantsEnvironment(): boolean {
    return this.serverRequestInEffect?.metricSets?.includes('environment') ?? false;
  }

  /** One report made at `now`: of the sets collected then, or with `final` the last report's. */
  private async report(now: number, final?: Promise<MetricSet[]>): Promise<boolean> {
    const out = this.out;
    if (this.stopped || !out || out.publisher.state !== 'active') return false;
    const wanted = this.serverRequestInEffect?.metricSets;
    let sets: MetricSet[] = [];
    if (this.carriesSets()) {
      try {
        sets = await (final ?? this.opts.collect(now, this.wantsEnvironment()));
      } catch (err) {
        this.opts.log?.warn('Analytics: collecting metric sets failed: %s', (err as Error)?.message ?? String(err));
        return false;
      }
      sets = wanted ? sets.filter((s) => wanted.includes(s.type)) : sets.filter((s) => s.type !== 'environment');
    }
    const info = await this.info;
    if (this.finishing && !final) return false;
    const withdrawing = this.ownRequest === null && this.withdrawPending;
    const request = this.ownRequest ? reportRequestMember(this.ownRequest) : withdrawing ? {} : undefined;
    const report: MetricReport = {
      version: ANALYTICS_REPORT_VERSION,
      reporter: { id: this.reporterId, ...info },
      generatedAt: now,
      sequence: this.sequence,
      sets,
      ...(request ? { reportRequest: request } : {}),
    };
    const sent = await out.publisher.send(report);
    if (sent) {
      const group = out.publisher.lastGroup;
      if (group) this.lastSent = { ...group, at: this.now() };
      this.sequence++;
      if (withdrawing) {
        this.withdrawPending = false;
        this.reconcile();
      }
    }
    // The send can stop the publisher.
    if ((out.publisher.state as string) === 'stopped' && this.out === out) this.endOut(out.mode === 'published');
    return sent;
  }

  /** The server asks for the client's reports on this session: by subscribing, or in a request without a collector. */
  private carriesSets(): boolean {
    return this.out?.mode === 'served' || this.serverAsks();
  }

  private serverAsks(): boolean {
    const request = this.serverRequestInEffect;
    return !isEmpty(request) && request!.connectionURI === undefined;
  }

  /** Publish the client's track when the server's request or the client's own needs it, and end it when neither does. */
  private reconcile(): void {
    if (this.stopped || this.finishing || !isRequestStreamDraft(this.conn.draftVersion)) return;
    const needed = this.serverAsks() || this.ownRequest !== null || this.withdrawPending;
    if (!this.out && needed && !this.publishRefused && !this.publishEnded) {
      if ((this.holdTimer !== null || this.accepting > 0) && !this.serverAsks()) return;
      this.publish();
    } else if (this.out?.mode === 'published' && !needed) {
      const out = this.out;
      this.endOut();
      void out.publisher.stop();
      return;
    }
    this.schedule();
  }

  private publish(): void {
    const hooks = this.opts.onPublish;
    const publisher = new AnalyticsTrackPublisher(this.conn, [SESSION_TRACK_NAMESPACE], SESSION_ANALYTICS_TRACK,
      this.opts.nextAlias(), this.opts.log,
      hooks?.answered ? { ...PUBLISHED, onAnswer: (id, code) => hooks.answered?.(id, code) } : PUBLISHED);
    this.out = { mode: 'published', publisher };
    hooks?.sent();
    void publisher.start().then(() => {
      if (publisher.requestId !== null) hooks?.named?.(publisher.requestId);
      if (this.out?.publisher !== publisher) return;
      if (publisher.state === 'stopped') this.endOut(true);
      else if (publisher.state === 'active') void this.tick();
    });
  }

  private async serve(requestId: bigint): Promise<void> {
    const alias = this.opts.nextAlias();
    this.accepting++;
    let accepted = true;
    try {
      await this.conn.acceptSubscribe(requestId, alias);
    } catch (err) {
      accepted = false;
      this.opts.log?.warn('Analytics: accepting the SUBSCRIBE to .session/analytics failed: %s', (err as Error)?.message ?? String(err));
    }
    this.accepting--;
    if (!accepted) {
      this.reconcile();
      return;
    }
    if (this.stopped) return;
    const publisher = new AnalyticsTrackPublisher(this.conn, [SESSION_TRACK_NAMESPACE], SESSION_ANALYTICS_TRACK, alias, this.opts.log, ONE_STREAM);
    publisher.serveAccepted(requestId);
    // The server keeps a PUBLISH that crossed its SUBSCRIBE and ends the subscription.
    if (this.out?.mode === 'published' || this.finishing) {
      void this.crossed?.stop();
      this.crossed = publisher;
      return;
    }
    const previous = this.out;
    this.out = { mode: 'served', publisher };
    void previous?.publisher.stop();
    this.schedule();
  }

  /** The client's track ended; `byServer` when the server refused or ended one the client published. */
  private endOut(byServer = false): void {
    if (!this.out) return;
    if (byServer && this.out.publisher.refused) this.publishRefused = true;
    else if (byServer) this.publishEnded = true;
    this.out = null;
    this.clearTimer();
    const crossed = this.crossed;
    this.crossed = null;
    if (crossed?.state === 'active' && !this.stopped && !this.finishing) {
      this.out = { mode: 'served', publisher: crossed };
      this.schedule();
      return;
    }
    this.noteReporting(null);
    this.reconcile();
  }

  private schedule(): void {
    this.clearTimer();
    if (!this.out || this.stopped) return;
    const intervalMs = this.carriesSets()
      ? this.serverRequestInEffect?.intervalMs ?? DEFAULT_SESSION_REPORT_INTERVAL_MS
      : OWN_REQUEST_REFRESH_MS;
    this.timer = setInterval(() => { void this.tick(); }, intervalMs);
    this.noteReporting(intervalMs);
  }

  /** Tell onReporting only when reporting starts, stops or changes interval. */
  private noteReporting(intervalMs: number | null): void {
    if (intervalMs === this.reportingMs) return;
    this.reportingMs = intervalMs;
    this.opts.onReporting?.(intervalMs);
  }

  private clearTimer(): void {
    if (this.timer !== null) clearInterval(this.timer);
    this.timer = null;
  }

  private onServerObject(obj: MoqtObject): void {
    if (this.stopped || obj.kind !== 'data' || obj.payload.byteLength === 0) return;
    this.lastReceived = { groupId: obj.groupId, objectId: obj.objectId, at: this.now(), payload: obj.payload };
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
    this.noteServerReport(report, obj.objectId === 0n);
    const request = parseReportRequest((report as { reportRequest?: unknown } | null)?.reportRequest);
    if (request === null || sameRequest(this.serverRequestInEffect, request)) return;
    this.serverRequestInEffect = request;
    if (this.serverAsks()) this.publishEnded = false;
    this.opts.onReportRequest?.(request);
    if (request.connectionURI !== undefined) {
      this.opts.log?.warn('Analytics: the server asks for reports at a collection point, which this client does not support');
    }
    this.reconcile();
  }

  /**
   * Keep the server's reporter and sets. A complete sample, a report without `base` that starts a group (`groupStart`)
   * or carries `reportRequest`, replaces the sets; any other report updates them by set ID, since a reporter may leave
   * out unchanged sets, and removes a set marked ended.
   */
  private noteServerReport(report: unknown, groupStart: boolean): void {
    if (typeof report !== 'object' || report === null) return;
    const r = report as { reporter?: unknown; generatedAt?: unknown; sets?: unknown; base?: unknown; reportRequest?: unknown };
    if (typeof r.reporter === 'object' && r.reporter !== null && !Array.isArray(r.reporter)) {
      this.serverReporter = r.reporter as Record<string, unknown>;
    }
    if (typeof r.generatedAt === 'number' && Number.isFinite(r.generatedAt)) this.serverGeneratedAt = r.generatedAt;
    this.serverReceivedAt = this.now();
    if (!Array.isArray(r.sets)) return;
    if (r.base === undefined && (groupStart || r.reportRequest !== undefined)) this.serverSets.clear();
    for (const s of r.sets) {
      if (typeof s !== 'object' || s === null || Array.isArray(s)) continue;
      const set = s as MetricSet;
      if (typeof set.id !== 'string' || typeof set.type !== 'string' || typeof set.timestamp !== 'number') continue;
      if (set['ended'] === true) this.serverSets.delete(set.id);
      else this.serverSets.set(set.id, { ...this.serverSets.get(set.id), ...set });
    }
  }
}
