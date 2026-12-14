/**
 * Broadcaster analytics (draft-marzot-moq-analytics): the catalog entry that asks viewers to
 * report, and the broadcaster's own metric sets. DOM-free so it is unit-testable.
 */
import {
  ANALYTICS_JSON_MIME_TYPE, ANALYTICS_PACKAGING, ANALYTICS_ROLE, REPORTER_ID_PLACEHOLDER,
  metricSet, bitrateSince, sessionSet, transportSet, LostPackets,
} from '@openmoq/player';
import type { AnalyticsLog, AnalyticsRequest, FlatTransportStats, MetricSet } from '@openmoq/player';

export const ANALYTICS_TRACK_NAME = 'analytics';
export const ANALYTICS_INTERVAL_MS = 2000;
/** The sets viewers are asked for by default: all a G5 player measures except `environment`. */
export const VIEWER_METRIC_SETS: readonly string[] = ['session', 'transport', 'inbound-track', 'inbound-media', 'playback'];
/** Alias of the broadcaster's own analytics PUBLISH: above the subscription alias allocator's range. */
export const ANALYTICS_TRACK_ALIAS = 1n << 32n;

/** The metric set types draft-marzot-moq-analytics defines. */
export const KNOWN_METRIC_SETS: readonly string[] = [
  'session', 'transport', 'inbound-track', 'inbound-media', 'playback', 'outbound-track', 'media-source', 'environment',
];
/** `{ns}` stands for the broadcast namespace. */
export const DEFAULT_ANALYTICS_NAMESPACE = `{ns}/analytics/${REPORTER_ID_PLACEHOLDER}`;
export const MIN_ANALYTICS_INTERVAL_MS = 500;
/** The longest delay a timer honours. */
const MAX_ANALYTICS_INTERVAL_MS = 2_147_483_647;

/** Where and how reports are asked for; each field falls back to its default. */
export interface AnalyticsOptions {
  /** Namespace template; must contain `%reporterId%`. */
  readonly namespaceTemplate?: string;
  readonly trackName?: string;
  readonly intervalMs?: number;
  /** The sets viewers are asked for. */
  readonly metricSets?: readonly string[];
  /** Reports go to this collector on their own session (MSF-02 connectionURI). */
  readonly collector?: string;
}

/**
 * The broadcaster's analytics URL parameters: analyticsNs, analyticsTrack, analyticsInterval,
 * analyticsSets and analyticsCollector. An invalid value is reported and its default kept.
 */
export function analyticsOptionsFromParams(params: URLSearchParams, report: (problem: string) => void): AnalyticsOptions {
  const options: { -readonly [K in keyof AnalyticsOptions]: AnalyticsOptions[K] } = {};
  const ns = params.get('analyticsNs');
  if (ns) {
    const problem = namespaceTemplateProblem(ns);
    if (problem) report(`analyticsNs=${ns} ignored: ${problem}`);
    else options.namespaceTemplate = ns;
  }
  const track = params.get('analyticsTrack');
  if (track) options.trackName = track;
  const interval = params.get('analyticsInterval');
  if (interval) {
    const ms = Number(interval);
    if (!Number.isInteger(ms) || ms < MIN_ANALYTICS_INTERVAL_MS || ms > MAX_ANALYTICS_INTERVAL_MS) {
      report(`analyticsInterval=${interval} ignored: a whole number of ms from ${MIN_ANALYTICS_INTERVAL_MS} to ${MAX_ANALYTICS_INTERVAL_MS}`);
    } else {
      options.intervalMs = ms;
    }
  }
  const sets = params.get('analyticsSets');
  if (sets) {
    const list = sets.split(',').map((x) => x.trim()).filter(Boolean);
    const unknown = list.filter((x) => !KNOWN_METRIC_SETS.includes(x));
    if (list.length === 0 || unknown.length) report(`analyticsSets=${sets} ignored: unknown ${unknown.join(', ') || 'list'}; known: ${KNOWN_METRIC_SETS.join(', ')}`);
    else options.metricSets = list;
  }
  const collector = params.get('analyticsCollector');
  if (collector) options.collector = collector;
  return options;
}

/** Why a namespace template is unusable, or null. Without `%reporterId%` every reporter would publish the same track. */
export function namespaceTemplateProblem(template: string): string | null {
  if (!template.includes(REPORTER_ID_PLACEHOLDER)) return `must contain ${REPORTER_ID_PLACEHOLDER}`;
  if (template.split('/').some((field) => field === '')) return 'empty namespace field';
  return null;
}

/** The analytics namespace for a broadcast, `%reporterId%` still in place. */
export function analyticsNamespaceFor(broadcastNamespace: string, template: string = DEFAULT_ANALYTICS_NAMESPACE): string {
  return template.split('{ns}').join(broadcastNamespace);
}

/** The catalog publishTracks entry asking each viewer to report, on its own session or to the collector. */
export function analyticsPublishTrack(broadcastNamespace: string, options: AnalyticsOptions = {}) {
  return {
    namespace: analyticsNamespaceFor(broadcastNamespace, options.namespaceTemplate),
    name: options.trackName ?? ANALYTICS_TRACK_NAME,
    packaging: ANALYTICS_PACKAGING,
    isLive: true,
    role: ANALYTICS_ROLE,
    mimeType: ANALYTICS_JSON_MIME_TYPE,
    metricSets: options.metricSets ?? VIEWER_METRIC_SETS,
    reportInterval: options.intervalMs ?? ANALYTICS_INTERVAL_MS,
    ...(options.collector !== undefined ? { connectionURI: options.collector } : {}),
  };
}

/** The broadcaster reports every set it has, on the layout and interval viewers are asked for. */
export function broadcasterRequest(broadcastNamespace: string, options: AnalyticsOptions = {}): AnalyticsRequest {
  return {
    namespace: analyticsNamespaceFor(broadcastNamespace, options.namespaceTemplate),
    trackName: options.trackName ?? ANALYTICS_TRACK_NAME,
    intervalMs: options.intervalMs ?? ANALYTICS_INTERVAL_MS,
  };
}

export interface BroadcastCounters {
  readonly videoFrames: number;
  readonly keyframes: number;
  readonly videoBytes: number;
  readonly audioChunks: number;
  readonly audioBytes: number;
}

export interface BroadcastSample {
  readonly now: number;
  readonly draftVersion: number;
  readonly sessionUid?: Uint8Array | undefined;
  readonly namespace: string;
  readonly transport: FlatTransportStats | null;
  /** Null before the media publisher exists. */
  readonly counters: BroadcastCounters | null;
  readonly video: { readonly codec: string; readonly width: number; readonly height: number };
  readonly audio?: { readonly codec: string };
  /** Cumulative encode time, ms; null when not measured. */
  readonly encodeMsTotal: number | null;
}

/** Builds the broadcaster's sets; keeps the previous sample for rates. */
export class BroadcastMetrics {
  private readonly lost = new LostPackets();
  private previous: { atMs: number; videoBytes: number; audioBytes: number; videoFrames: number } | undefined;

  sets(s: BroadcastSample): MetricSet[] {
    const sets: MetricSet[] = [
      sessionSet('S1', s.now, {
        ...(s.transport ? { transportId: 'T1' } : {}),
        draftVersion: s.draftVersion, binding: 'webtransport', state: 'established', sessionUid: s.sessionUid,
      }),
    ];
    if (s.transport) sets.push(transportSet('T1', 'S1', s.now, s.transport, this.lost));
    const c = s.counters;
    if (!c) return sets;
    const namespace = s.namespace.split('/');
    const prev = this.previous;
    const mark = (bytes: number | undefined) => (prev && bytes !== undefined ? { bytes, atMs: prev.atMs } : undefined);
    sets.push(metricSet('outbound-track', 'OT:video', s.now, {
      namespace, trackName: 'video', sessionId: 'S1', objectsSent: c.videoFrames, bytesSent: c.videoBytes,
    }));
    sets.push(metricSet('media-source', 'MS:video', s.now, {
      trackId: 'OT:video', kind: 'video', codec: s.video.codec,
      bitrate: bitrateSince(mark(prev?.videoBytes), c.videoBytes, s.now),
      framesEncoded: c.videoFrames, keyFramesEncoded: c.keyframes,
      framesPerSecond: prev && s.now > prev.atMs ? ((c.videoFrames - prev.videoFrames) * 1000) / (s.now - prev.atMs) : undefined,
      width: s.video.width, height: s.video.height,
      totalEncodeTime: s.encodeMsTotal !== null ? s.encodeMsTotal / 1000 : undefined,
    }));
    if (s.audio) {
      sets.push(metricSet('outbound-track', 'OT:audio', s.now, {
        namespace, trackName: 'audio', sessionId: 'S1', objectsSent: c.audioChunks, bytesSent: c.audioBytes,
      }));
      sets.push(metricSet('media-source', 'MS:audio', s.now, {
        trackId: 'OT:audio', kind: 'audio', codec: s.audio.codec,
        bitrate: bitrateSince(mark(prev?.audioBytes), c.audioBytes, s.now),
      }));
    }
    this.previous = { atMs: s.now, videoBytes: c.videoBytes, audioBytes: c.audioBytes, videoFrames: c.videoFrames };
    return sets;
  }
}

/** Adapts the page log to the analytics logger's printf-style calls. */
export function analyticsLog(log: (line: string) => void): AnalyticsLog {
  const fmt = (msg: string, args: unknown[]): string => {
    let i = 0;
    return msg.replace(/%[sd]/g, () => String(args[i++]));
  };
  return { info: (m, ...a) => log(fmt(m, a)), warn: (m, ...a) => log(fmt(m, a)) };
}
