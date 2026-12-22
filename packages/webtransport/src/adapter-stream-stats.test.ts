import { describe, it, expect } from 'vitest';
import { MoqtConnection } from './adapter.js';

/** A stream with W3C WebTransport stream stats. */
const withStats = (stats: Record<string, number | bigint>) => ({ getStats: async () => stats });

describe('MoqtConnection stream stats', () => {
  it('totals the open receive and send streams, and is null without any that offer stats', async () => {
    const conn = new MoqtConnection(18);
    const internals = conn as unknown as {
      openReceiveStreams: Set<unknown>;
      outgoingStreams: Map<bigint, { source?: unknown }>;
    };
    expect(await conn.getStreamStats()).toBeNull();
    internals.openReceiveStreams.add(withStats({ bytesReceived: 1000, bytesRead: 600 }));
    internals.openReceiveStreams.add(withStats({ bytesReceived: 50n, bytesRead: 50n }));
    internals.openReceiveStreams.add({});
    internals.openReceiveStreams.add({ getStats: async () => { throw new Error('closed'); } });
    internals.outgoingStreams.set(1n, { source: withStats({ bytesWritten: 300, bytesSent: 200, bytesAcknowledged: 100 }) });
    internals.outgoingStreams.set(2n, {});
    expect(await conn.getStreamStats()).toEqual({
      receiveStreams: 2, bytesReceived: 1050, bytesRead: 650,
      sendStreams: 1, bytesWritten: 300, bytesSent: 200, bytesAcknowledged: 100,
    });
    internals.openReceiveStreams.clear();
    internals.outgoingStreams.clear();
    expect(await conn.getStreamStats()).toBeNull();
  });

  it('gives the transport\'s protocol, congestion control, reliability and datagram size', () => {
    const conn = new MoqtConnection(18);
    expect(conn.transportInfo).toEqual({});
    (conn as unknown as { transport: unknown }).transport = {
      protocol: 'moqt-18', congestionControl: 'default', reliability: 'supports-unreliable', datagrams: { maxDatagramSize: 1211 },
    };
    expect(conn.transportInfo).toEqual({ protocol: 'moqt-18', congestionControl: 'default', reliability: 'supports-unreliable', maxDatagramSize: 1211 });
    (conn as unknown as { transport: unknown }).transport = { protocol: '', datagrams: {} };
    expect(conn.transportInfo).toEqual({});
  });

  it('totals the given send streams only, and is null when none of them offers stats', async () => {
    const conn = new MoqtConnection(18);
    const outgoing = (conn as unknown as { outgoingStreams: Map<bigint, { source?: unknown }> }).outgoingStreams;
    outgoing.set(1n, { source: withStats({ bytesWritten: 900, bytesSent: 500, bytesAcknowledged: 200 }) });
    outgoing.set(2n, { source: withStats({ bytesWritten: 100, bytesSent: 100, bytesAcknowledged: 100 }) });
    outgoing.set(3n, { source: withStats({ bytesWritten: 7, bytesSent: 7, bytesAcknowledged: 7 }) });
    expect(await conn.getSendStreamStats([1n, 2n, 9n])).toEqual({ streams: 2, bytesWritten: 1000, bytesSent: 600, bytesAcknowledged: 300 });
    expect(await conn.getSendStreamStats([9n])).toBeNull();
    expect(await conn.getSendStreamStats([])).toBeNull();
  });
});
