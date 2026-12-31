import { describe, it, expect, vi, afterEach } from 'vitest';
import type { ControlMessage } from '@openmoq/transport';
import { SessionAnalytics, parseReportRequest, isSessionAnalyticsTrack } from './session-track.js';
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
  const deliver = (report: unknown, objectId = 0n) => onObject?.({
    kind: 'data', groupId: 1n, objectId, payload: te.encode(JSON.stringify(report)),
  } as unknown as MoqtObject);
  return { conn: conn as typeof conn & SessionTrackConnection, deliver };
}

describe('parseReportRequest', () => {
  it('reads metricSets, reportInterval, deltaReports and connectionURI, and nothing else', () => {
    expect(parseReportRequest({ metricSets: ['playback'], reportInterval: 5000, deltaReports: true }))
      .toEqual({ metricSets: ['playback'], intervalMs: 5000, deltaReports: true });
    expect(parseReportRequest({ connectionURI: 'moqt://c.example' })).toEqual({ connectionURI: 'moqt://c.example' });
    expect(parseReportRequest({})).toEqual({});
    expect(parseReportRequest({ delivery: 'none', metricSets: [1], reportInterval: 'x', deltaReports: 'yes' })).toEqual({});
    expect(parseReportRequest({ reportInterval: 10 })).toEqual({ intervalMs: 500 });
    expect(parseReportRequest(null)).toBeNull();
    expect(parseReportRequest([])).toBeNull();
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
  it('keeps the server\'s report: a complete sample replaces the sets, other reports update them by ID', async () => {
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

    // A later object of the group without reportRequest may leave out unchanged sets: they stay.
    deliver({ version: 'draft-00', reporter: { id: 'r', relay: true }, generatedAt: 5_000, sets: [
      { type: 'transport', id: 'transport:1', timestamp: 5_000, bytesSent: 30 },
    ] }, 3n);
    expect(track.serverReport!.sets.map((s) => s.id)).toEqual(['session:1', 'transport:1']);
    // One that carries reportRequest is a complete sample.
    deliver({ version: 'draft-00', reporter: { id: 'r', relay: true }, generatedAt: 7_000, reportRequest: {}, sets: [
      { type: 'transport', id: 'transport:1', timestamp: 7_000, bytesSent: 40 },
    ] }, 4n);
    expect(track.serverReport!.sets.map((s) => s.id)).toEqual(['transport:1']);

    // So is the first report of a group.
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

    deliver({ sets: [], reportRequest: { metricSets: ['session', 'environment'], reportInterval: 2000 } });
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

  it('keeps the latest group each way, payloads as on the wire, unparsable ones too', async () => {
    vi.useFakeTimers({ now: 10_000 });
    const { conn, deliver } = fakeConn();
    const track = new SessionAnalytics(conn, { collect: (now) => [{ type: 'session', id: 'session:1', timestamp: now }], nextAlias: () => 9n, reporter: {} });
    expect(track.latestGroups).toEqual({ sent: null, received: null });
    await track.readServerTrack();
    deliver({ version: 'draft-02', sets: [] });
    expect(track.latestGroups.received).toMatchObject({ groupId: 1n, objectId: 0n, at: 10_000 });
    expect(new TextDecoder().decode(track.latestGroups.received!.payload)).toBe('{"version":"draft-02","sets":[]}');
    expect(track.latestGroups.sent).toBeNull();

    track.onSubscribe(3n, [te.encode('.session')], te.encode('analytics'));
    await vi.advanceTimersByTimeAsync(2000);
    const sentGroup = (conn.openSubgroup.mock.calls.at(-1) as unknown as [bigint, bigint])[1];
    const { sent } = track.latestGroups;
    expect(sent).toMatchObject({ groupId: sentGroup, objectId: 0n, at: 12_000 });
    expect(sent!.payload).toBe(conn.sendObject.mock.calls.at(-1)![2]);

    // The latest replaces the one before; a payload that is not JSON is kept as received.
    const later = conn.subscribeTrack.mock.calls[0]![2]!.onObject!;
    later({ kind: 'data', groupId: 2n, objectId: 3n, payload: te.encode('not json') } as unknown as MoqtObject);
    expect(track.latestGroups.received).toMatchObject({ groupId: 2n, objectId: 3n });
    expect(new TextDecoder().decode(track.latestGroups.received!.payload)).toBe('not json');
    await track.stop();
  });

  const sentReports = (conn: { sendObject: { mock: { calls: unknown[][] } } }) =>
    conn.sendObject.mock.calls.map((c) => JSON.parse(new TextDecoder().decode(c[2] as Uint8Array)));
  const publishOk = { type: 'PUBLISH_OK', requestId: 0n } as unknown as ControlMessage;

  it('publishes its track when the server\'s report request asks for its reports, and ends it when withdrawn', async () => {
    vi.useFakeTimers();
    const { conn, deliver } = fakeConn();
    const collect = vi.fn((now: number) => [{ type: 'session', id: 'session:1', timestamp: now }, { type: 'playback', id: 'playback:1', timestamp: now }]);
    const track = new SessionAnalytics(conn, { collect, nextAlias: () => 4n });
    await track.readServerTrack();
    deliver({ sets: [], reportRequest: { metricSets: ['session'], reportInterval: 1000 } });
    await vi.advanceTimersByTimeAsync(0);
    expect(conn.publish).toHaveBeenCalledOnce();
    expect(track.onControlMessage(publishOk)).toBe(true);
    await vi.advanceTimersByTimeAsync(2100);
    const reports = sentReports(conn);
    expect(reports.length).toBeGreaterThanOrEqual(2);
    expect(reports.every((r) => r.sets.length === 1 && r.sets[0].type === 'session' && r.reportRequest === undefined)).toBe(true);

    deliver({ sets: [], reportRequest: {} });
    await vi.advanceTimersByTimeAsync(0);
    expect(conn.publishDone).toHaveBeenCalled();
    const count = conn.sendObject.mock.calls.length;
    await vi.advanceTimersByTimeAsync(3000);
    expect(conn.sendObject.mock.calls.length).toBe(count);
    await track.stop();
  });

  it('publishes its track only to carry its own request, and sends an empty one to withdraw it', async () => {
    vi.useFakeTimers();
    const { conn } = fakeConn();
    const collect = vi.fn(() => []);
    const track = new SessionAnalytics(conn, { collect, nextAlias: () => 4n });
    track.setOwnRequest({ metricSets: ['session', 'transport'], intervalMs: 2000 });
    // A new session first waits for the server's SUBSCRIBE.
    await vi.advanceTimersByTimeAsync(1_900);
    expect(conn.publish).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(100);
    expect(conn.publish).toHaveBeenCalledOnce();
    track.onControlMessage(publishOk);
    await vi.advanceTimersByTimeAsync(0);
    expect(sentReports(conn)).toEqual([expect.objectContaining({ sets: [], reportRequest: { metricSets: ['session', 'transport'], reportInterval: 2000 } })]);
    expect(collect).not.toHaveBeenCalled();
    // Repeated about every 30 s while it stands.
    await vi.advanceTimersByTimeAsync(30_000);
    expect(sentReports(conn)).toHaveLength(2);

    track.setOwnRequest(null);
    await vi.advanceTimersByTimeAsync(0);
    expect(sentReports(conn).at(-1)).toEqual(expect.objectContaining({ sets: [], reportRequest: {} }));
    expect(conn.publishDone).toHaveBeenCalled();
    await track.stop();
  });

  it('adds its own request to the reports of a track the server subscribed to, and keeps the track when withdrawn', async () => {
    vi.useFakeTimers();
    const { conn } = fakeConn();
    const track = new SessionAnalytics(conn, { collect: (now) => [{ type: 'session', id: 'session:1', timestamp: now }], nextAlias: () => 9n });
    track.onSubscribe(3n, [te.encode('.session')], te.encode('analytics'));
    await vi.advanceTimersByTimeAsync(0);
    track.setOwnRequest({ metricSets: ['transport'] });
    await vi.advanceTimersByTimeAsync(2000);
    expect(conn.publish).not.toHaveBeenCalled();
    expect(sentReports(conn).at(-1)).toEqual(expect.objectContaining({ reportRequest: { metricSets: ['transport'] } }));
    expect(sentReports(conn).at(-1).sets).toHaveLength(1);
    track.setOwnRequest(null);
    await vi.advanceTimersByTimeAsync(2000);
    const reports = sentReports(conn);
    expect(reports.filter((r) => r.reportRequest && Object.keys(r.reportRequest).length === 0)).toHaveLength(1);
    expect(reports.at(-1).reportRequest).toBeUndefined();
    expect(conn.publishDone).not.toHaveBeenCalled();
    await track.stop();
  });

  it('tells onReporting only when reporting starts, changes interval or stops', async () => {
    vi.useFakeTimers();
    const { conn, deliver } = fakeConn();
    const reporting: Array<number | null> = [];
    const track = new SessionAnalytics(conn, {
      collect: (now) => [{ type: 'session', id: 'session:1', timestamp: now }], nextAlias: () => 9n,
      onReporting: (ms) => reporting.push(ms),
    });
    await track.readServerTrack();
    track.onSubscribe(3n, [te.encode('.session')], te.encode('analytics'));
    await vi.advanceTimersByTimeAsync(0);
    track.setOwnRequest({ metricSets: ['transport'] });
    track.setOwnRequest(null);
    deliver({ version: 'draft-00', reporter: { id: 'r' }, generatedAt: 1, sets: [], reportRequest: { reportInterval: 2000 } });
    deliver({ version: 'draft-00', reporter: { id: 'r' }, generatedAt: 2, sets: [], reportRequest: { reportInterval: 5000 } });
    await vi.advanceTimersByTimeAsync(0);
    expect(reporting).toEqual([2000, 5000]);
    // The served track ends; the server's request still asks, so the client publishes its own.
    track.onSubscribeClosed(3n);
    expect(reporting).toEqual([2000, 5000, null, 5000]);
    await track.stop();
  });

  it.each([18, 22] as const)('publishes its own track at the lowest Subscriber Priority only on draft 22 (draft %i)', async (draft) => {
    vi.useFakeTimers();
    const { conn } = fakeConn(draft);
    const track = new SessionAnalytics(conn, { collect: () => [], nextAlias: () => 4n });
    track.setOwnRequest({ metricSets: ['transport'] });
    await vi.advanceTimersByTimeAsync(2000);
    expect(conn.publish).toHaveBeenCalledOnce();
    expect((conn.publish.mock.calls[0] as unknown[])[3]).toEqual(draft === 22
      ? { sessionLevel: true, parameters: new Map([[0x20n, [255n]]]) } : { sessionLevel: true });
    await track.stop();
  });

  it('does not publish again on a session whose server refused its PUBLISH', async () => {
    vi.useFakeTimers();
    const { conn } = fakeConn();
    const track = new SessionAnalytics(conn, { collect: () => [], nextAlias: () => 4n });
    track.setOwnRequest({ metricSets: ['transport'] });
    await vi.advanceTimersByTimeAsync(0);
    track.onControlMessage({ type: 'REQUEST_ERROR', requestId: 0n, errorCode: 4n, errorReason: 'no' } as unknown as ControlMessage);
    track.setOwnRequest({ metricSets: ['session'] });
    await vi.advanceTimersByTimeAsync(31_000);
    expect(conn.publish).toHaveBeenCalledOnce();
    await track.stop();
  });

  it.each([
    ['UNSUBSCRIBE', (track: SessionAnalytics) => track.onControlMessage({ type: 'UNSUBSCRIBE', requestId: 0n } as unknown as ControlMessage)],
    ['three reports that fail', (_track: SessionAnalytics, conn: ReturnType<typeof fakeConn>['conn']) => {
      // The open group's stream fails, then the new group of each of three reports.
      conn.sendObject.mockRejectedValueOnce(new Error('stream reset'));
      for (let i = 0; i < 3; i++) conn.openSubgroup.mockRejectedValueOnce(new Error('stream reset'));
    }],
  ])('publishes again after the server ended its track (%s), only for a changed request of the server\'s', async (_how, end) => {
    vi.useFakeTimers();
    const { conn, deliver } = fakeConn();
    const reporting: Array<number | null> = [];
    const track = new SessionAnalytics(conn, {
      collect: (now) => [{ type: 'session', id: 'session:1', timestamp: now }], nextAlias: () => 4n, onReporting: (ms) => reporting.push(ms),
    });
    await track.readServerTrack();
    deliver({ sets: [], reportRequest: { metricSets: ['session'], reportInterval: 1000 } });
    await vi.advanceTimersByTimeAsync(0);
    track.onControlMessage(publishOk);
    await vi.advanceTimersByTimeAsync(1000);
    end(track, conn);
    await vi.advanceTimersByTimeAsync(3000);
    expect(reporting.at(-1)).toBeNull();
    // Neither the same request nor the client's own publishes again.
    deliver({ sets: [], reportRequest: { metricSets: ['session'], reportInterval: 1000 } });
    track.setOwnRequest({ metricSets: ['transport'] });
    await vi.advanceTimersByTimeAsync(3000);
    expect(conn.publish).toHaveBeenCalledOnce();

    deliver({ sets: [], reportRequest: { metricSets: ['session', 'transport'], reportInterval: 1000 } });
    await vi.advanceTimersByTimeAsync(0);
    expect(conn.publish).toHaveBeenCalledTimes(2);
    track.onControlMessage(publishOk);
    const sent = conn.sendObject.mock.calls.length;
    await vi.advanceTimersByTimeAsync(1000);
    expect(conn.sendObject.mock.calls.length).toBeGreaterThan(sent);
    await track.stop();
  });

  it('does not publish again on a changed request of the server\'s after it refused the PUBLISH', async () => {
    vi.useFakeTimers();
    const { conn, deliver } = fakeConn();
    const track = new SessionAnalytics(conn, { collect: () => [], nextAlias: () => 4n });
    await track.readServerTrack();
    deliver({ sets: [], reportRequest: { metricSets: ['session'] } });
    await vi.advanceTimersByTimeAsync(0);
    track.onControlMessage({ type: 'REQUEST_ERROR', requestId: 0n, errorCode: 4n, errorReason: 'no' } as unknown as ControlMessage);
    deliver({ sets: [], reportRequest: { metricSets: ['session', 'transport'] } });
    await vi.advanceTimersByTimeAsync(3000);
    expect(conn.publish).toHaveBeenCalledOnce();
    await track.stop();
  });

  it('after a refused PUBLISH, serves the server\'s SUBSCRIBE and carries its own request there', async () => {
    vi.useFakeTimers();
    const { conn } = fakeConn();
    const track = new SessionAnalytics(conn, { collect: (now) => [{ type: 'session', id: 'session:1', timestamp: now }], nextAlias: () => 4n });
    track.setOwnRequest({ metricSets: ['transport'], intervalMs: 2000 });
    await vi.advanceTimersByTimeAsync(2000);
    track.onControlMessage({ type: 'REQUEST_ERROR', requestId: 0n, errorCode: 0x10n, errorReason: 'does not exist' } as unknown as ControlMessage);
    expect(track.onSubscribe(3n, [te.encode('.session')], te.encode('analytics'))).toBe(true);
    await vi.advanceTimersByTimeAsync(2000);
    expect(conn.acceptSubscribe).toHaveBeenCalledWith(3n, 4n);
    expect(conn.publish).toHaveBeenCalledOnce();
    expect(sentReports(conn).at(-1)).toEqual(expect.objectContaining({ reportRequest: { metricSets: ['transport'], reportInterval: 2000 } }));
    expect(sentReports(conn).at(-1).sets).toHaveLength(1);
    await track.stop();
  });

  it('on a new session, carries its own request on the server\'s SUBSCRIBE when it comes in time, without a PUBLISH', async () => {
    vi.useFakeTimers();
    const { conn } = fakeConn();
    const track = new SessionAnalytics(conn, { collect: (now) => [{ type: 'session', id: 'session:1', timestamp: now }], nextAlias: () => 4n });
    track.setOwnRequest({ metricSets: ['transport'], intervalMs: 2000 });
    await vi.advanceTimersByTimeAsync(300);
    expect(track.onSubscribe(1n, [te.encode('.session')], te.encode('analytics'))).toBe(true);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(conn.publish).not.toHaveBeenCalled();
    expect(sentReports(conn).at(-1)).toEqual(expect.objectContaining({ reportRequest: { metricSets: ['transport'], reportInterval: 2000 } }));
    await track.stop();
  });

  it('does not publish for its request while a SUBSCRIBE that came in time is still being accepted', async () => {
    vi.useFakeTimers();
    const { conn } = fakeConn();
    let accept!: () => void;
    conn.acceptSubscribe.mockImplementation(() => new Promise<void>((r) => { accept = r; }));
    const track = new SessionAnalytics(conn, { collect: (now) => [{ type: 'session', id: 'session:1', timestamp: now }], nextAlias: () => 4n });
    track.setOwnRequest({ metricSets: ['transport'], intervalMs: 2000 });
    await vi.advanceTimersByTimeAsync(1_900);
    track.onSubscribe(1n, [te.encode('.session')], te.encode('analytics'));
    await vi.advanceTimersByTimeAsync(500);
    expect(conn.publish).not.toHaveBeenCalled();
    accept();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(conn.publish).not.toHaveBeenCalled();
    expect(sentReports(conn).at(-1)).toEqual(expect.objectContaining({ reportRequest: { metricSets: ['transport'], reportInterval: 2000 } }));
    await track.stop();
  });

  const streamIds = (conn: { openSubgroup: { mockImplementation(f: () => Promise<bigint>): unknown } }) => {
    let next = 100n;
    conn.openSubgroup.mockImplementation(async () => next++);
  };

  it('sends its reports as the objects of one group on one stream; the latest group names the object', async () => {
    vi.useFakeTimers();
    const { conn } = fakeConn();
    streamIds(conn);
    const track = new SessionAnalytics(conn, { collect: (now) => [{ type: 'session', id: 'session:1', timestamp: now }], nextAlias: () => 9n });
    track.onSubscribe(3n, [te.encode('.session')], te.encode('analytics'));
    await vi.advanceTimersByTimeAsync(6000);
    expect(conn.openSubgroup).toHaveBeenCalledOnce();
    expect(conn.sendObject.mock.calls.map((c) => (c as unknown[]).slice(0, 2))).toEqual([[100n, 0n], [100n, 1n], [100n, 2n]]);
    const group = (conn.openSubgroup.mock.calls[0] as unknown as [bigint, bigint])[1];
    expect(track.latestGroups.sent).toMatchObject({ groupId: group, objectId: 2n });
    expect(conn.closeSubgroup).not.toHaveBeenCalled();
    await track.stop();
    expect(conn.closeSubgroup).toHaveBeenCalledWith(100n);
    expect(conn.closeSubgroup.mock.invocationCallOrder[0]).toBeLessThan(conn.publishDone.mock.invocationCallOrder[0]!);
  });

  it('keeps its PUBLISH when the server\'s SUBSCRIBE crosses it, and serves the SUBSCRIBE in its own group once the PUBLISH ends', async () => {
    vi.useFakeTimers();
    const { conn, deliver } = fakeConn();
    streamIds(conn);
    let alias = 3n;
    const track = new SessionAnalytics(conn, { collect: (now) => [{ type: 'session', id: 'session:1', timestamp: now }], nextAlias: () => ++alias });
    await track.readServerTrack();
    deliver({ sets: [], reportRequest: { metricSets: ['session'], reportInterval: 1000 } });
    await vi.advanceTimersByTimeAsync(0);
    track.onControlMessage(publishOk);
    await vi.advanceTimersByTimeAsync(0);
    expect(conn.openSubgroup).toHaveBeenLastCalledWith(4n, expect.any(BigInt), 0n, expect.anything());

    // Crossed: the PUBLISH stays and carries the reports; the SUBSCRIBE is accepted, idle.
    expect(track.onSubscribe(3n, [te.encode('.session')], te.encode('analytics'))).toBe(true);
    await vi.advanceTimersByTimeAsync(2000);
    expect(conn.acceptSubscribe).toHaveBeenCalledWith(3n, 5n);
    expect(conn.publishDone).not.toHaveBeenCalled();
    expect(conn.openSubgroup).toHaveBeenCalledOnce();
    expect(conn.sendObject.mock.calls.every((c) => (c as unknown[])[0] === 100n)).toBe(true);
    expect(track.onControlMessage({ type: 'REQUEST_UPDATE', requestId: 3n } as unknown as ControlMessage)).toBe(true);

    // The server ends the PUBLISH instead: the SUBSCRIBE takes over, sequence going on.
    const before = sentReports(conn).length;
    track.onControlMessage({ type: 'UNSUBSCRIBE', requestId: 0n } as unknown as ControlMessage);
    await vi.advanceTimersByTimeAsync(1000);
    expect(conn.openSubgroup).toHaveBeenCalledTimes(2);
    expect(conn.openSubgroup).toHaveBeenLastCalledWith(5n, expect.any(BigInt), 0n, expect.anything());
    const reports = sentReports(conn);
    expect(reports.length).toBeGreaterThan(before);
    expect(reports[before].sequence).toBe(before);
    await track.stop();
    expect(conn.publishDone).toHaveBeenCalledWith(3n, expect.anything(), 'analytics stopped');
  });

  it('a crossed SUBSCRIBE the server ends leaves the PUBLISH alone, and stop() ends one still open', async () => {
    vi.useFakeTimers();
    const { conn, deliver } = fakeConn();
    let alias = 3n;
    const track = new SessionAnalytics(conn, { collect: (now) => [{ type: 'session', id: 'session:1', timestamp: now }], nextAlias: () => ++alias });
    await track.readServerTrack();
    deliver({ sets: [], reportRequest: { metricSets: ['session'], reportInterval: 1000 } });
    await vi.advanceTimersByTimeAsync(0);
    track.onControlMessage(publishOk);
    track.onSubscribe(3n, [te.encode('.session')], te.encode('analytics'));
    await vi.advanceTimersByTimeAsync(0);
    track.onSubscribeClosed(3n);
    const before = conn.sendObject.mock.calls.length;
    await vi.advanceTimersByTimeAsync(2000);
    expect(conn.sendObject.mock.calls.length).toBeGreaterThan(before);
    await track.stop();
    expect(conn.publishDone.mock.calls.map((c) => (c as unknown[])[0])).toEqual([0n]);

    const second = fakeConn();
    const other = new SessionAnalytics(second.conn, { collect: () => [], nextAlias: () => ++alias });
    await other.readServerTrack();
    second.deliver({ sets: [], reportRequest: { metricSets: ['session'] } });
    await vi.advanceTimersByTimeAsync(0);
    other.onControlMessage(publishOk);
    other.onSubscribe(3n, [te.encode('.session')], te.encode('analytics'));
    await vi.advanceTimersByTimeAsync(0);
    await other.stop();
    expect(second.conn.publishDone.mock.calls.map((c) => (c as unknown[])[0]).sort()).toEqual([0n, 3n]);
  });

  it('tells onPublish when its PUBLISH is sent, its request ID, and the answer, an early one too', async () => {
    vi.useFakeTimers();
    const { conn, deliver } = fakeConn();
    const calls: unknown[][] = [];
    const onPublish = {
      sent: () => calls.push(['sent']),
      named: (id: bigint) => calls.push(['named', id]),
      answered: (id: bigint, code?: bigint) => calls.push(['answered', id, code]),
    };
    // The answer comes before publish() returns.
    let answer: (() => void) | null = null;
    conn.publish.mockImplementation(async () => { answer?.(); return 0n; });
    const track = new SessionAnalytics(conn, { collect: () => [], nextAlias: () => 1n, onPublish });
    answer = () => { track.onControlMessage(publishOk); };
    await track.readServerTrack();
    deliver({ sets: [], reportRequest: { metricSets: ['session'] } });
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toEqual([['sent'], ['answered', 0n, undefined], ['named', 0n]]);
    await track.stop();

    const refused = fakeConn();
    const seen: unknown[][] = [];
    const t2 = new SessionAnalytics(refused.conn, {
      collect: () => [], nextAlias: () => 1n,
      onPublish: { sent: () => seen.push(['sent']), answered: (id, code) => seen.push(['answered', id, code]) },
    });
    await t2.readServerTrack();
    refused.deliver({ sets: [], reportRequest: { metricSets: ['session'] } });
    await vi.advanceTimersByTimeAsync(0);
    t2.onControlMessage({ type: 'REQUEST_ERROR', requestId: 0n, errorCode: 4n } as unknown as ControlMessage);
    expect(seen).toEqual([['sent'], ['answered', 0n, 4n]]);
    await t2.stop();
  });

  const endAll = (sets: readonly { type: string; id: string; timestamp: number }[]) => sets.map((s) => ({ ...s, ended: true }));

  it('finish sends one final report on the published track, sequence going on, then PUBLISH_DONE and nothing after', async () => {
    vi.useFakeTimers();
    const { conn, deliver } = fakeConn();
    const track = new SessionAnalytics(conn, {
      collect: (now) => [{ type: 'session', id: 'session:1', timestamp: now }], nextAlias: () => 4n,
    });
    await track.readServerTrack();
    deliver({ sets: [], reportRequest: { metricSets: ['session'], reportInterval: 1000 } });
    await vi.advanceTimersByTimeAsync(0);
    track.onControlMessage(publishOk);
    await vi.advanceTimersByTimeAsync(1000);
    const before = sentReports(conn).length;
    await track.finish(endAll);
    await track.finish(endAll);
    await vi.advanceTimersByTimeAsync(5000);
    const reports = sentReports(conn);
    expect(reports).toHaveLength(before + 1);
    expect(reports.at(-1).sequence).toBe(before);
    expect(reports.at(-1).sets).toEqual([expect.objectContaining({ id: 'session:1', ended: true })]);
    const lastSend = conn.sendObject.mock.invocationCallOrder.at(-1)!;
    expect(conn.publishDone.mock.invocationCallOrder[0]).toBeGreaterThan(lastSend);
    expect(conn.publishDone).toHaveBeenCalledOnce();
    deliver({ sets: [], reportRequest: { metricSets: ['session', 'transport'] } });
    await vi.advanceTimersByTimeAsync(3000);
    expect(conn.publish).toHaveBeenCalledOnce();
  });

  it('finish lets a report being made go first without sending it, and collects the final at once', async () => {
    const { conn } = fakeConn();
    let release = (): void => {};
    const gate = new Promise<void>((r) => { release = r; });
    let calls = 0;
    const track = new SessionAnalytics(conn, {
      collect: async (now) => {
        if (calls++ === 0) await gate;
        return [{ type: 'session', id: 'session:1', timestamp: now }];
      },
      nextAlias: () => 1n,
    });
    track.onSubscribe(3n, [te.encode('.session')], te.encode('analytics'));
    await Promise.resolve();
    await Promise.resolve();
    const tick = track.tick();
    const finished = track.finish(endAll);
    expect(calls).toBe(2);
    release();
    expect(await tick).toBe(false);
    await finished;
    const reports = sentReports(conn);
    expect(reports).toHaveLength(1);
    expect(reports[0].sets[0]).toMatchObject({ ended: true });
    expect(conn.publishDone).toHaveBeenCalledWith(3n, expect.anything(), 'analytics stopped');
  });

  it('finish drops a report that waits on its reporter info', async () => {
    const { conn } = fakeConn();
    let release = (): void => {};
    const reporter = new Promise<Record<string, never>>((r) => { release = () => r({}); });
    const track = new SessionAnalytics(conn, {
      collect: (now) => [{ type: 'session', id: 'session:1', timestamp: now }], nextAlias: () => 1n, reporter,
    });
    track.onSubscribe(3n, [te.encode('.session')], te.encode('analytics'));
    await Promise.resolve();
    await Promise.resolve();
    const tick = track.tick();
    await Promise.resolve();
    const finished = track.finish(endAll);
    release();
    expect(await tick).toBe(false);
    await finished;
    expect(sentReports(conn).map((r) => r.sets[0].ended)).toEqual([true]);
  });

  it('finish without a track that carries sets only ends: no report, and no SUBSCRIBE served after', async () => {
    const { conn } = fakeConn();
    const collect = vi.fn(() => []);
    const track = new SessionAnalytics(conn, { collect, nextAlias: () => 1n });
    await track.readServerTrack();
    await track.finish(endAll);
    expect(collect).not.toHaveBeenCalled();
    expect(conn.sendObject).not.toHaveBeenCalled();
    expect(track.onSubscribe(3n, [te.encode('.session')], te.encode('analytics'))).toBe(false);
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
