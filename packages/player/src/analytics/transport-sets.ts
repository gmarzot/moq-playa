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

/** A `transport` set from WebTransport connection stats; RTTs arrive in ms and are reported in seconds. */
export function transportSet(
  id: string, sessionId: string, timestamp: number, stats: FlatTransportStats,
): MetricSet {
  return metricSet('transport', id, timestamp, {
    sessionId,
    bytesSent: stats['bytesSent'],
    bytesReceived: stats['bytesReceived'],
    packetsSent: stats['packetsSent'],
    packetsReceived: stats['packetsReceived'],
    packetsLost: stats['packetsLost'],
    latestRtt: ms(stats['latestRtt']),
    minRtt: ms(stats['minRtt']),
    smoothedRtt: ms(stats['smoothedRtt']),
    rttVar: ms(stats['rttVariation']),
    availableBitrate: stats['estimatedSendRate'],
    datagramsLost: stats['datagrams.lostOutgoing'],
  });
}

export interface SessionSetInput {
  readonly transportId?: string;
  readonly draftVersion?: number;
  readonly binding?: 'quic' | 'webtransport';
  readonly state?: 'connecting' | 'established' | 'draining' | 'closed';
  /** ms from connection start to MoQT setup complete. */
  readonly setupTimeMs?: number | null;
  /** The ID the relay gave the reported session. */
  readonly sessionUid?: Uint8Array | undefined;
}

const hex = (bytes: Uint8Array): string => Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');

export function sessionSet(id: string, timestamp: number, input: SessionSetInput): MetricSet {
  return metricSet('session', id, timestamp, {
    transportId: input.transportId,
    version: input.draftVersion !== undefined ? `draft-${input.draftVersion}` : undefined,
    binding: input.binding,
    state: input.state,
    setupTime: input.setupTimeMs != null ? input.setupTimeMs / 1000 : undefined,
    sessionUid: input.sessionUid !== undefined ? hex(input.sessionUid) : undefined,
  });
}
