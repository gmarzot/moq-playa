/**
 * Broadcaster analytics (draft-marzot-moq-analytics): the catalog entry that asks viewers to
 * report, and the broadcaster's own metric sets. DOM-free so it is unit-testable.
 */
import {
  ANALYTICS_JSON_MIME_TYPE, ANALYTICS_PACKAGING, ANALYTICS_ROLE, REPORTER_ID_PLACEHOLDER,
  metricSet, bitrateSince, sessionSet, transportSet,
} from '@openmoq/player';
import type { AnalyticsLog, AnalyticsRequest, FlatTransportStats, MetricSet } from '@openmoq/player';

export const ANALYTICS_TRACK_NAME = 'qoe';
export const ANALYTICS_INTERVAL_MS = 2000;
/** The sets a G5 player measures. */
export const VIEWER_METRIC_SETS: readonly string[] = ['session', 'transport', 'inbound-track', 'inbound-media', 'playback'];
/** Alias of the broadcaster's own analytics PUBLISH: above the subscription alias allocator's range. */
export const ANALYTICS_TRACK_ALIAS = 1n << 32n;

/** `<broadcast namespace>/analytics/%reporterId%`. */
export function analyticsNamespaceFor(broadcastNamespace: string): string {
  return `${broadcastNamespace}/analytics/${REPORTER_ID_PLACEHOLDER}`;
}

/** The catalog publishTracks entry asking each viewer to report, on its own session or to `collector`. */
export function analyticsPublishTrack(broadcastNamespace: string, collector?: string) {
  return {
    namespace: analyticsNamespaceFor(broadcastNamespace),
    name: ANALYTICS_TRACK_NAME,
    packaging: ANALYTICS_PACKAGING,
    isLive: true,
    role: ANALYTICS_ROLE,
    mimeType: ANALYTICS_JSON_MIME_TYPE,
    metricSets: VIEWER_METRIC_SETS,
    reportInterval: ANALYTICS_INTERVAL_MS,
    ...(collector !== undefined ? { connectionURI: collector } : {}),
  };
}

/** The broadcaster reports every set it has on the same track layout. */
export function broadcasterRequest(broadcastNamespace: string): AnalyticsRequest {
  return { namespace: analyticsNamespaceFor(broadcastNamespace), trackName: ANALYTICS_TRACK_NAME, intervalMs: ANALYTICS_INTERVAL_MS };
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
  private previous: { atMs: number; videoBytes: number; audioBytes: number; videoFrames: number } | undefined;

  sets(s: BroadcastSample): MetricSet[] {
    const sets: MetricSet[] = [
      sessionSet('S1', s.now, { transportId: 'T1', draftVersion: s.draftVersion, binding: 'webtransport', state: 'established' }),
    ];
    if (s.transport) sets.push(transportSet('T1', 'S1', s.now, s.transport));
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
