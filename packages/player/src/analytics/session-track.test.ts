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
  it('reads delivery, metricSets and reportInterval; absent fields take their defaults', () => {
    expect(parseGuidance({ delivery: 'none', metricSets: ['playback'], reportInterval: 5000 }))
      .toEqual({ delivery: 'none', metricSets: ['playback'], intervalMs: 5000 });
    expect(parseGuidance({})).toEqual({ delivery: 'session' });
    expect(parseGuidance({ delivery: 'elsewhere', metricSets: [1], reportInterval: 'x' })).toEqual({ delivery: 'session' });
    expect(parseGuidance({ reportInterval: 10 })).toEqual({ delivery: 'session', intervalMs: 500 });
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
