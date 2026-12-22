import { describe, it, expect, vi, afterEach } from 'vitest';
import { SessionAnalytics, parseGuidance, isSessionAnalyticsTrack } from './session-track.js';
import type { SessionTrackConnection } from './session-track.js';
import type { MoqtObject } from '@openmoq/transport';

const te = new TextEncoder();
afterEach(() => { vi.useRealTimers(); });

function fakeConn(draftVersion: 16 | 18 | 22 = 18) {
  let onObject: ((obj: MoqtObject) => void) | undefined;
  const conn = {
    draftVersion,
    subscribeTrack: vi.fn(async (_ns: Uint8Array[], _name: Uint8Array, opts?: { onObject?: (obj: MoqtObject) => void }) => {
      onObject = opts?.onObject;
      return { requestId: 7n, unsubscribe: vi.fn(async () => {}) };
    }),
    acceptSubscribe: vi.fn(async () => {}),
    openSubgroup: vi.fn(async () => 1n),
    sendObject: vi.fn(async () => {}),
    closeSubgroup: vi.fn(async () => {}),
    publishDone: vi.fn(async () => {}),
    publish: vi.fn(async () => 0n),
    getSubscribeForwardState: vi.fn(() => true),
  };
  const deliver = (report: unknown) => onObject?.({
    kind: 'data', groupId: 1n, objectId: 0n, payload: te.encode(JSON.stringify(report)),
  } as unknown as MoqtObject);
  return { conn: conn as typeof conn & SessionTrackConnection, deliver };
}

describe('parseGuidance', () => {
  it('reads metricSets and reportInterval, and nothing else', () => {
    expect(parseGuidance({ metricSets: ['playback'], reportInterval: 5000 }))
      .toEqual({ metricSets: ['playback'], intervalMs: 5000 });
    expect(parseGuidance({})).toEqual({});
    expect(parseGuidance({ delivery: 'none', metricSets: [1], reportInterval: 'x' })).toEqual({});
    expect(parseGuidance({ reportInterval: 10 })).toEqual({ intervalMs: 500 });
    expect(parseGuidance(null)).toBeNull();
    expect(parseGuidance([])).toBeNull();
  });
});

describe('isSessionAnalyticsTrack', () => {
  it('is exactly .session/analytics', () => {
    expect(isSessionAnalyticsTrack([te.encode('.session')], te.encode('analytics'))).toBe(true);
    expect(isSessionAnalyticsTrack([te.encode('.session'), te.encode('x')], te.encode('analytics'))).toBe(false);
    expect(isSessionAnalyticsTrack([te.encode('.session')], te.encode('metrics'))).toBe(false);
  });
});

describe('SessionAnalytics', () => {
  it('keeps the server\'s report: a complete one replaces the sets, a delta updates them by ID', async () => {
    const { conn, deliver } = fakeConn();
    const track = new SessionAnalytics(conn, { collect: () => [], nextAlias: () => 1n, now: () => 5_000 });
    expect(track.serverReport).toBeNull();
    await track.readServerTrack();
    deliver({
      version: 'draft-00', reporter: { id: 'r', relay: true }, generatedAt: 1_000, sets: [
        { type: 'session', id: 'session:1', timestamp: 1_000, state: 'established', transportId: 'transport:1' },
        { type: 'transport', id: 'transport:1', timestamp: 1_000, smoothedRtt: 0.02, bytesSent: 10 },
        { type: 'subscription', id: 'subscription:1:4', timestamp: 1_000, trackName: 'video', state: 'active' },
        { id: 'no-type', timestamp: 1 }, 'junk', null,
      ],
    });
    expect(track.serverReport).toMatchObject({ reporter: { id: 'r', relay: true }, generatedAt: 1_000, receivedAt: 5_000 });
    expect(track.serverReport!.sets.map((s) => s.id)).toEqual(['session:1', 'transport:1', 'subscription:1:4']);

    // A delta: unchanged sets stay, a changed one is updated, an ended one goes.
    deliver({
      version: 'draft-00', reporter: { id: 'r', relay: true }, generatedAt: 3_000, base: 1_000, sets: [
        { type: 'transport', id: 'transport:1', timestamp: 3_000, bytesSent: 20 },
        { type: 'subscription', id: 'subscription:1:4', timestamp: 3_000, ended: true },
      ],
    });
    expect(track.serverReport!.sets.find((s) => s.id === 'transport:1')).toMatchObject({ smoothedRtt: 0.02, bytesSent: 20, timestamp: 3_000 });
    expect(track.serverReport!.sets.map((s) => s.id)).toEqual(['session:1', 'transport:1']);

    // A complete report replaces them all.
    deliver({ version: 'draft-00', reporter: { id: 'r' }, generatedAt: 40_000, sets: [{ type: 'transport', id: 'transport:2', timestamp: 40_000 }] });
    expect(track.serverReport!.sets.map((s) => s.id)).toEqual(['transport:2']);
    expect(track.serverReport!.reporter).toEqual({ id: 'r' });
    await track.stop();
  });

  it('reads nothing before draft 18', async () => {
    const { conn } = fakeConn(16);
    const onServerTrack = vi.fn();
    await new SessionAnalytics(conn, { collect: () => [], nextAlias: () => 1n, onServerTrack }).readServerTrack();
    expect(conn.subscribeTrack).not.toHaveBeenCalled();
    expect(onServerTrack).not.toHaveBeenCalled();
  });

  it('reports at the lowest priority, asks collect for environment only when guided to, and ends with PUBLISH_DONE', async () => {
    vi.useFakeTimers();
    const { conn, deliver } = fakeConn();
    const collect = vi.fn((now: number, environment: boolean) => [
      { type: 'session', id: 'session:1', timestamp: now },
      ...(environment ? [{ type: 'environment', id: 'environment:1', timestamp: now }] : []),
    ]);
    const track = new SessionAnalytics(conn, { collect, nextAlias: () => 9n, reporter: {} });
    await track.readServerTrack();
    expect(track.onSubscribe(3n, [te.encode('.session')], te.encode('analytics'))).toBe(true);
    await vi.advanceTimersByTimeAsync(2000);
    expect(conn.acceptSubscribe).toHaveBeenCalledWith(3n, 9n);
    expect(conn.openSubgroup).toHaveBeenCalledWith(9n, expect.any(BigInt), 0n, expect.objectContaining({ publisherPriority: 255 }));
    expect(collect).toHaveBeenLastCalledWith(expect.any(Number), false);

    deliver({ sets: [], guidance: { metricSets: ['session', 'environment'], reportInterval: 2000 } });
    await vi.advanceTimersByTimeAsync(2000);
    expect(collect).toHaveBeenLastCalledWith(expect.any(Number), true);
    const sent = JSON.parse(new TextDecoder().decode(conn.sendObject.mock.calls.at(-1)![2] as Uint8Array));
    expect(sent.sets.map((s: { type: string }) => s.type)).toEqual(['session', 'environment']);

    await track.stop();
    expect(conn.publishDone).toHaveBeenCalledWith(3n, expect.anything(), 'analytics stopped');
    const calls = collect.mock.calls.length;
    await vi.advanceTimersByTimeAsync(5000);
    expect(collect.mock.calls.length).toBe(calls);
  });

  it('holds reports while the server keeps its subscription at Forward State 0', async () => {
    vi.useFakeTimers();
    const { conn } = fakeConn();
    conn.getSubscribeForwardState.mockReturnValue(false);
    const track = new SessionAnalytics(conn, { collect: (now) => [{ type: 'session', id: 'session:1', timestamp: now }], nextAlias: () => 1n });
    track.onSubscribe(3n, [te.encode('.session')], te.encode('analytics'));
    await vi.advanceTimersByTimeAsync(3000);
    expect(conn.openSubgroup).not.toHaveBeenCalled();
    conn.getSubscribeForwardState.mockReturnValue(true);
    await vi.advanceTimersByTimeAsync(1000);
    expect(conn.openSubgroup).toHaveBeenCalledOnce();
    await track.stop();
  });
});
