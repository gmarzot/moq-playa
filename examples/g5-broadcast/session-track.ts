/**
 * The broadcaster's `.session/analytics`: the relay's reports on the session, and the broadcaster's own when the
 * relay subscribes or asks (draft-marzot-moq-client-analytics, Session-Level Analytics Track).
 */

import { isRequestStreamDraft } from '@openmoq/transport';
import { SESSION_ANALYTICS_TRACK, SessionAnalytics, isSessionAnalyticsTrack } from '@openmoq/player';
import type { MetricSet, ReporterInfo, RequestTally, SessionTrackConnection } from '@openmoq/player';
import { ANALYTICS_TRACK_ALIAS, analyticsLog } from './analytics.js';

export interface BroadcastSessionTrackOptions {
  readonly reporterId: string;
  readonly reporter: ReporterInfo | Promise<ReporterInfo>;
  /** The broadcaster's sets for a report at `now`; `environment` when the relay's request asks for that set. */
  readonly collect: (now: number, environment: boolean) => MetricSet[] | Promise<MetricSet[]>;
  readonly log: (line: string) => void;
  /** Reporting to the relay started or changed interval (ms), or ended (null). */
  readonly onReporting?: (intervalMs: number | null) => void;
  /** The session's requests, which count the broadcaster's PUBLISH of its track. */
  readonly requests?: RequestTally;
}

/** Longest wait for a session's final reports before it closes, ms. */
export const FINAL_REPORT_MS = 1_000;

/** Settles when `finals` does, or after FINAL_REPORT_MS; never rejects. */
export function withinFinalWait(finals: Promise<unknown>): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    finals.then(() => {}, () => {}),
    new Promise<void>((resolve) => { timer = setTimeout(resolve, FINAL_REPORT_MS); }),
  ]).finally(() => clearTimeout(timer));
}

/** Admit the relay's SUBSCRIBE to `.session/analytics`, which the session otherwise refuses. Call before connect. */
export function admitSessionTrack(conn: { serveSessionTrack(trackName: string): void }): void {
  conn.serveSessionTrack(SESSION_ANALYTICS_TRACK);
}

/** The session's `.session/analytics` on draft 18 and later, else null. Its aliases sit above the catalog-track reporter's. */
export function newSessionTrack(conn: SessionTrackConnection, opts: BroadcastSessionTrackOptions): SessionAnalytics | null {
  if (!isRequestStreamDraft(conn.draftVersion)) return null;
  let alias = ANALYTICS_TRACK_ALIAS;
  const { log, requests } = opts;
  return new SessionAnalytics(conn, {
    nextAlias: () => ++alias,
    reporterId: opts.reporterId,
    reporter: opts.reporter,
    log: analyticsLog(log),
    collect: (now, environment) => opts.collect(now, environment),
    onServerTrack: (served) => log(served ? 'Analytics: the relay serves session analytics' : 'Analytics: the relay has no session analytics'),
    onReportRequest: (r) => log(`Analytics: the relay's report request${r.metricSets ? `: sets ${r.metricSets.join(', ')}` : ''}`
      + `${r.intervalMs ? `, every ${r.intervalMs / 1000} s` : ''}`),
    onReporting: (ms) => {
      log(ms === null ? 'Analytics: reports on this session stopped' : `Analytics: reports on this session every ${ms / 1000} s`);
      opts.onReporting?.(ms);
    },
    ...(requests ? {
      onPublish: {
        sent: () => requests.sent('publish'),
        answered: (requestId: bigint, errorCode?: bigint) => requests.responded('publish', requestId, errorCode),
      },
    } : {}),
  });
}

/** Answer the relay's SUBSCRIBE when it is for `.session/analytics`, counted in `requests`; false for any other track. */
export function answerSessionTrackSubscribe(
  track: SessionAnalytics | null, requests: RequestTally, requestId: bigint, namespace: readonly Uint8Array[], trackName: Uint8Array,
): boolean {
  if (!track || !isSessionAnalyticsTrack(namespace, trackName) || !track.onSubscribe(requestId, namespace, trackName)) return false;
  requests.received('subscribe', requestId);
  requests.answered('subscribe', requestId);
  return true;
}

/** SUBSCRIBE to the relay's `.session/analytics`, counted in `requests` once answered. */
export function readRelaySessionTrack(track: SessionAnalytics, requests: RequestTally): void {
  void track.readServerTrack().then((subscribed) => {
    if (subscribed !== null) requests.outcome('subscribe', 'outgoing', subscribed ? 'succeeded' : 'failed');
  });
}
