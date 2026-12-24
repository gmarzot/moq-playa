/**
 * `session` and `transport` metric sets from a connection.
 *
 * @see draft-marzot-moq-analytics, session and transport
 * @module
 */

import { metricSet } from './report.js';
import type { MetricSet } from './report.js';

/** WebTransport `getStats()` flattened one level deep, as MoqtConnection.getTransportStats returns it. */
export type FlatTransportStats = Readonly<Record<string, number>>;

const ms = (v: number | undefined): number | undefined => (v === undefined ? undefined : v / 1000);

/** Packets declared lost. WebTransport's `packetsLost` goes down when such a packet arrives; this adds up its increases. */
export class LostPackets {
  private last = 0;
  private total = 0;

  /** The count after a `packetsLost` reading; undefined without one. */
  update(packetsLost: number | undefined): number | undefined {
    if (packetsLost === undefined) return undefined;
    this.total += Math.max(0, packetsLost - this.last);
    this.last = packetsLost;
    return this.total;
  }
}

/** Streams and datagrams the endpoint counted itself. */
export interface TransportCountsLike {
  readonly streamsOpened: number;
  readonly datagramsSent: number;
  readonly datagramsReceived: number;
}

/**
 * A `transport` set from WebTransport connection stats, where the browser has them, and from
 * the streams and datagrams the endpoint counted itself. RTTs arrive in ms and are reported in
 * seconds. `lost` belongs to the connection.
 * @see draft-marzot-moq-analytics, WebTransport Statistics
 */
export function transportSet(
  id: string, sessionId: string, timestamp: number, stats: FlatTransportStats | null, lost: LostPackets,
  counts?: TransportCountsLike,
): MetricSet {
  const payload = stats?.['bytesSent'];
  const overhead = stats?.['bytesSentOverhead'];
  return metricSet('transport', id, timestamp, {
    sessionId,
    bytesSent: payload !== undefined && overhead !== undefined ? payload + overhead : undefined,
    bytesReceived: stats?.['bytesReceived'],
    packetsSent: stats?.['packetsSent'],
    packetsReceived: stats?.['packetsReceived'],
    packetsLost: stats ? lost.update(stats['packetsLost']) : undefined,
    latestRtt: ms(stats?.['latestRtt']),
    minRtt: ms(stats?.['minRtt']),
    smoothedRtt: ms(stats?.['smoothedRtt']),
    rttVar: ms(stats?.['rttVariation']),
    availableBitrate: stats?.['estimatedSendRate'],
    streamsOpened: counts?.streamsOpened,
    datagramsSent: counts?.datagramsSent,
    datagramsReceived: counts?.datagramsReceived,
    datagramsLost: stats?.['datagrams.lostOutgoing'],
  });
}

export interface SessionSetInput {
  /** The reporter's role in the session. */
  readonly role?: 'client' | 'server';
  readonly transportId?: string;
  readonly draftVersion?: number;
  readonly binding?: 'quic' | 'webtransport';
  readonly state?: 'connecting' | 'established' | 'draining' | 'closed';
  /** ms from connection start to MoQT setup complete. */
  readonly setupTimeMs?: number | null;
  /** The 64-bit ID the relay gave the reported session, 8 bytes big-endian; other lengths are not reported. */
  readonly sessionUid?: Uint8Array | undefined;
  /** When setup completed, ms since the epoch. */
  readonly startedAt?: number | undefined;
  readonly goawayCount?: number | undefined;
  /** How the session closed; for its final set. */
  readonly errorCode?: number | undefined;
  readonly reason?: string | undefined;
}

const hex = (bytes: Uint8Array): string => Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');

export function sessionSet(id: string, timestamp: number, input: SessionSetInput): MetricSet {
  return metricSet('session', id, timestamp, {
    role: input.role,
    transportId: input.transportId,
    version: input.draftVersion !== undefined ? `draft-${input.draftVersion}` : undefined,
    binding: input.binding,
    state: input.state,
    setupTime: input.setupTimeMs != null ? input.setupTimeMs / 1000 : undefined,
    startedAt: input.startedAt,
    goawayCount: input.goawayCount,
    sessionUid: input.sessionUid?.length === 8 ? hex(input.sessionUid) : undefined,
    errorCode: input.errorCode,
    reason: input.reason,
  });
}
