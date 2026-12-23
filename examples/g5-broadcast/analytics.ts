/**
 * Broadcaster analytics (draft-marzot-moq-analytics): the catalog entry that asks viewers to
 * report, and the broadcaster's own metric sets. DOM-free so it is unit-testable.
 */
import {
  ANALYTICS_JSON_MIME_TYPE, ANALYTICS_PACKAGING, ANALYTICS_ROLE, REPORTER_ID_PLACEHOLDER,
  metricSet, newReporterId, bitrateSince, sessionSet, transportSet, LostPackets, RequestTally,
} from '@openmoq/player';
import type { AnalyticsLog, AnalyticsRequest, FlatTransportStats, MetricSet, TransportCountsLike } from '@openmoq/player';
import type { SendStreamTotals } from '@openmoq/webtransport';

export const ANALYTICS_TRACK_NAME = 'analytics';
export const ANALYTICS_INTERVAL_MS = 2000;
/** The sets viewers are asked for by default: all a G5 player measures except `environment`. */
export const VIEWER_METRIC_SETS: readonly string[] = ['session', 'transport', 'inbound-track', 'inbound-media', 'playback'];
/** Alias of the broadcaster's own analytics PUBLISH: above the subscription alias allocator's range. */
export const ANALYTICS_TRACK_ALIAS = 1n << 32n;

/** The metric set types draft-marzot-moq-analytics defines. */
export const KNOWN_METRIC_SETS: readonly string[] = [
  'session', 'requests', 'transport', 'outbound-track', 'inbound-track', 'subscription', 'media-source', 'inbound-media',
  'playback', 'environment',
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
  /** Frames and keyframes out of the encoder this session, sent or not; absent, the sent counts stand in. */
  readonly encodedFrames?: number | undefined;
  readonly encodedKeyframes?: number | undefined;
  readonly videoBytes: number;
  readonly audioChunks: number;
  readonly audioBytes: number;
  readonly videoGroups?: number | undefined;
  readonly audioGroups?: number | undefined;
  readonly videoDropped?: number | undefined;
  readonly audioDropped?: number | undefined;
  /** The track's unclosed send streams, from their own stats. */
  readonly videoUpload?: SendStreamTotals | null | undefined;
  readonly audioUpload?: SendStreamTotals | null | undefined;
}

/** Extension members: bytes of a track written and not yet sent, and sent and not yet acknowledged. */
export const EXT_BYTES_UNSENT = 'org.openmoq.playa.bytesUnsent';
export const EXT_BYTES_IN_FLIGHT = 'org.openmoq.playa.bytesInFlight';

const uploadMembers = (s: SendStreamTotals | null | undefined): Record<string, number> => (s ? {
  [EXT_BYTES_UNSENT]: s.bytesWritten - s.bytesSent,
  [EXT_BYTES_IN_FLIGHT]: s.bytesSent - s.bytesAcknowledged,
} : {});

/** A MoQT location as the broadcaster holds it. */
export interface TrackLocation {
  readonly group: bigint;
  readonly object: bigint;
}

export interface BroadcastSample {
  readonly now: number;
  readonly draftVersion: number;
  readonly sessionUid?: Uint8Array | undefined;
  readonly namespace: string;
  readonly transport: FlatTransportStats | null;
  /** Streams and datagrams the connection counted itself; the transport set without getStats(). */
  readonly transportCounts?: TransportCountsLike | undefined;
  /** Null before the media publisher exists. */
  readonly counters: BroadcastCounters | null;
  readonly video: {
    readonly codec: string; readonly width: number; readonly height: number;
    readonly keyFrameIntervalSec?: number | undefined;
    readonly largest?: TrackLocation | null | undefined;
    readonly priority?: number | undefined;
    readonly subscriptions?: number | undefined;
  };
  readonly audio?: {
    readonly codec: string;
    readonly deliveryMode?: 'subgroup' | 'datagram' | undefined;
    readonly largest?: TrackLocation | null | undefined;
    readonly priority?: number | undefined;
    readonly subscriptions?: number | undefined;
  };
  /** The session's requests. */
  readonly requests?: RequestTally | undefined;
  /** Encode time this session, ms; null when not measured. */
  readonly encodeMsTotal: number | null;
  /** ms from the start of the connection to setup complete. */
  readonly setupTimeMs?: number | undefined;
  /** When setup completed, ms since the epoch. */
  readonly startedAt?: number | undefined;
  /** GOAWAY messages received on the session. */
  readonly goawayCount?: number | undefined;
}

/** How a session ended, for its final sets. */
export interface SessionEnd {
  readonly errorCode?: number | undefined;
  readonly reason?: string | undefined;
}

const location = (l: TrackLocation | null | undefined) =>
  (l ? { group: Number(l.group), object: Number(l.object) } : undefined);

/** Builds one session's sets, `session:N` and the sets under it; keeps the previous sample for rates. */
export class BroadcastMetrics {
  private readonly lost = new LostPackets();
  private previous: { atMs: number; videoBytes: number; audioBytes: number; videoFrames: number } | undefined;
  private last: MetricSet[] = [];

  /** @param session The session's number within the broadcast, from 1. */
  constructor(private readonly session: number) {}

  sets(s: BroadcastSample): MetricSet[] {
    const n = this.session;
    const sessionId = `session:${n}`;
    const transportId = `transport:${n}`;
    const { type, id, timestamp, ...session } = sessionSet(sessionId, s.now, {
      role: 'client',
      ...(s.transport || s.transportCounts ? { transportId } : {}),
      draftVersion: s.draftVersion, binding: 'webtransport', state: 'established',
      setupTimeMs: s.setupTimeMs ?? null, sessionUid: s.sessionUid,
    });
    const sets: MetricSet[] = [
      metricSet(type, id, timestamp, { ...session, startedAt: s.startedAt, goawayCount: s.goawayCount }),
    ];
    if (s.transport || s.transportCounts) {
      sets.push(transportSet(transportId, sessionId, s.now, s.transport, this.lost, s.transportCounts));
    }
    if (s.requests) sets.push(...s.requests.sets(n, s.now));
    const c = s.counters;
    if (c) {
      const namespace = s.namespace.split('/');
      const prev = this.previous;
      const mark = (bytes: number | undefined) => (prev && bytes !== undefined ? { bytes, atMs: prev.atMs } : undefined);
      sets.push(metricSet('outbound-track', `outbound-track:${n}:video`, s.now, {
        namespace, trackName: 'video', sessionId, deliveryMode: 'subgroup', priority: s.video.priority,
        objectsSent: c.videoFrames, bytesSent: c.videoBytes, groupsSent: c.videoGroups, objectsDropped: c.videoDropped,
        subscriptions: s.video.subscriptions, largestLocation: location(s.video.largest),
        ...uploadMembers(c.videoUpload),
      }));
      sets.push(metricSet('media-source', `media-source:${n}:video`, s.now, {
        trackId: `outbound-track:${n}:video`, kind: 'video', codec: s.video.codec,
        bitrate: bitrateSince(mark(prev?.videoBytes), c.videoBytes, s.now),
        framesEncoded: c.encodedFrames ?? c.videoFrames, keyFramesEncoded: c.encodedKeyframes ?? c.keyframes,
        framesPerSecond: prev && s.now > prev.atMs ? ((c.videoFrames - prev.videoFrames) * 1000) / (s.now - prev.atMs) : undefined,
        keyFrameInterval: s.video.keyFrameIntervalSec,
        frameWidth: s.video.width, frameHeight: s.video.height,
        totalEncodeTime: s.encodeMsTotal !== null ? s.encodeMsTotal / 1000 : undefined,
      }));
      if (s.audio) {
        sets.push(metricSet('outbound-track', `outbound-track:${n}:audio`, s.now, {
          namespace, trackName: 'audio', sessionId, deliveryMode: s.audio.deliveryMode, priority: s.audio.priority,
          objectsSent: c.audioChunks, bytesSent: c.audioBytes, groupsSent: c.audioGroups, objectsDropped: c.audioDropped,
          subscriptions: s.audio.subscriptions, largestLocation: location(s.audio.largest),
          ...uploadMembers(c.audioUpload),
        }));
        sets.push(metricSet('media-source', `media-source:${n}:audio`, s.now, {
          trackId: `outbound-track:${n}:audio`, kind: 'audio', codec: s.audio.codec,
          bitrate: bitrateSince(mark(prev?.audioBytes), c.audioBytes, s.now),
        }));
      }
      this.previous = { atMs: s.now, videoBytes: c.videoBytes, audioBytes: c.audioBytes, videoFrames: c.videoFrames };
    }
    this.last = sets;
    return sets;
  }

  /** The session's sets once more with `ended`, from the last sample; the session set carries how it ended. */
  finalSets(now: number, end: SessionEnd = {}): MetricSet[] {
    return this.last.map((set) => {
      const rates = set.type === 'media-source' ? { bitrate: undefined, framesPerSecond: undefined } : {};
      const closed = set.type === 'session'
        ? { state: 'closed', errorCode: end.errorCode, reason: end.reason || undefined } : {};
      const { type, id, timestamp: _t, ...members } = set;
      return metricSet(type, id, now, { ...members, ...rates, ...closed, ended: true });
    });
  }
}

/** What a broadcast's reports keep across its sessions: one reporter ID, one `sequence`, the session count. */
export class BroadcastReporting {
  readonly reporterId = newReporterId();
  readonly sequence = { next: 0 };
  private sessions = 0;
  private ended: MetricSet[] = [];

  /** A new session: its number for set IDs. */
  nextSession(): number {
    return ++this.sessions;
  }

  /** An ended session's final sets, sent with the next report. */
  sessionEnded(sets: readonly MetricSet[]): void {
    this.ended.push(...sets);
  }

  /** The final sets not yet sent; each goes out once. */
  takeEnded(): MetricSet[] {
    const sets = this.ended;
    this.ended = [];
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
