import { describe, it, expect, vi, afterEach } from 'vitest';
import type { CatalogTrack } from '@openmoq/msf';
import type { ControlMessage, DraftVersion } from '@openmoq/transport';
import {
  AnalyticsSession, AnalyticsTrackPublisher, InboundTrackCounters, CountsSince, analyticsNamespace, findAnalyticsRequest,
  metricSet, bitrateSince, sessionSet, transportSet, LostPackets, ANALYTICS_PUBLISHER_PRIORITY, encodeReportJson,
  collectorTokens, sameHostCollector, tokenBytes, reporterInfo, framesPerSecondSince, inboundMediaSet, ArrivalJitter,
  endedSets,
} from './index.js';
import type { AnalyticsPublishConnection, MetricReport } from './index.js';

const entry: CatalogTrack = {
  name: 'analytics', namespace: 'live/x/analytics/%reporterId%', packaging: 'moqanalytics', isLive: true,
  role: 'metrics', mimeType: 'application/moq-analytics+json', metricSets: ['playback'], reportInterval: 1000,
};

function fakeConnection(draftVersion: DraftVersion = 18) {
  const calls: Array<{ op: string; args: unknown[] }> = [];
  let nextStream = 100n;
  const conn: AnalyticsPublishConnection & { calls: typeof calls; failSend?: boolean } = {
    draftVersion,
    calls,
    async publish(...args) { calls.push({ op: 'publish', args }); return 7n; },
    async openSubgroup(...args) { calls.push({ op: 'openSubgroup', args }); return nextStream++; },
    async sendObject(...args) {
      calls.push({ op: 'sendObject', args });
      if (conn.failSend) throw new Error('stream reset');
    },
    async closeSubgroup(...args) { calls.push({ op: 'closeSubgroup', args }); },
    async publishDone(...args) { calls.push({ op: 'publishDone', args }); },
  };
  return conn;
}

const ok = (requestId: bigint, type = 'REQUEST_OK'): ControlMessage => ({ type, requestId } as unknown as ControlMessage);
const report = (generatedAt: number): MetricReport => ({
  version: 'draft-00', reporter: { id: 'r', role: 'subscriber' }, generatedAt, sets: [],
});
const decode = (b: unknown): MetricReport => JSON.parse(new TextDecoder().decode(b as Uint8Array)) as MetricReport;

describe('metricSet', () => {
  it('omits unmeasured members instead of reporting zero', () => {
    expect(metricSet('playback', 'P1', 5, { a: 1, b: undefined, c: null, d: Number.NaN, e: Infinity, f: 0, g: 'x' }))
      .toEqual({ type: 'playback', id: 'P1', timestamp: 5, a: 1, f: 0, g: 'x' });
  });
});

describe('encodeReportJson', () => {
  it('sends no more precision than measured: whole bits/s and bytes, else 0.1 ms', () => {
    const report = {
      version: 'draft-00', reporter: { id: 'r' }, generatedAt: 1_700_000_000_123, sequence: 3,
      sets: [{
        type: 'inbound-media', id: 'm', timestamp: 1_700_000_000_120, jitter: 0.00046459374257610023, bitrate: 312456.78,
        framesPerSecond: 29.97002997002997, objectsReceived: 42, availableBitrate: 999.5, bytesInFlight: 10.4,
        renderInterval: { count: 2, sum: 0.0331, min: 0.010362671244308352, max: 1234.56789, bounds: [0.0125, 0.018], counts: [1, 1, 0] },
        responseTime: { sum: 0.0006999969482421875 }, liveLatency: -0.12345678,
      }],
    };
    const decoded = JSON.parse(new TextDecoder().decode(encodeReportJson(report as never)));
    expect(decoded.generatedAt).toBe(1_700_000_000_123);
    expect(decoded.sets[0]).toMatchObject({
      jitter: 0.0005, bitrate: 312457, framesPerSecond: 29.97, objectsReceived: 42, availableBitrate: 1000, bytesInFlight: 10,
      renderInterval: { count: 2, sum: 0.0331, min: 0.0104, max: 1234.5679, bounds: [0.0125, 0.018], counts: [1, 1, 0] },
      responseTime: { sum: 0.0007 }, liveLatency: -0.1235,
    });
  });
});

describe('findAnalyticsRequest', () => {
  it('reads the namespace, track, sets and interval', () => {
    expect(findAnalyticsRequest([entry])).toEqual({
      namespace: 'live/x/analytics/%reporterId%', trackName: 'analytics', metricSets: ['playback'], intervalMs: 1000,
    });
  });

  it('skips entries it cannot publish', () => {
    expect(findAnalyticsRequest([{ ...entry, packaging: 'moqmetrics' as CatalogTrack['packaging'] }])).toBeNull();
    expect(findAnalyticsRequest([{ ...entry, role: 'log' }])).toBeNull();
    expect(findAnalyticsRequest([{ ...entry, mimeType: 'application/moq-analytics+cbor' }])).toBeNull();
    expect(findAnalyticsRequest(undefined)).toBeNull();
  });

  it('carries a collector and its authorization', () => {
    expect(findAnalyticsRequest([{ ...entry, connectionURI: 'https://c.example/moq', authInfo: { cat: 't' } }]))
      .toMatchObject({ connectionURI: 'https://c.example/moq', authInfo: { cat: 't' } });
  });

  it('defaults and bounds the interval, and inherits the catalog namespace', () => {
    const { reportInterval: _r, namespace: _n, ...bare } = entry;
    expect(findAnalyticsRequest([bare], 'live/x')).toMatchObject({ namespace: 'live/x', intervalMs: 2000 });
    expect(findAnalyticsRequest([{ ...entry, reportInterval: 10 }])?.intervalMs).toBe(500);
  });

  it('fills the reporter id into the namespace tuple', () => {
    expect(analyticsNamespace('live/x/analytics/%reporterId%', 'abc')).toEqual(['live', 'x', 'analytics', 'abc']);
  });
});

describe('AnalyticsTrackPublisher', () => {
  it('publishes, waits for acceptance, then sends one report per group', async () => {
    const conn = fakeConnection(18);
    const pub = new AnalyticsTrackPublisher(conn, ['live', 'x', 'analytics', 'r'], 'analytics', 9n);
    await pub.start();
    const [ns, name, alias] = conn.calls[0]!.args as [Uint8Array[], Uint8Array, bigint];
    expect(ns.map((p) => new TextDecoder().decode(p))).toEqual(['live', 'x', 'analytics', 'r']);
    expect(new TextDecoder().decode(name)).toBe('analytics');
    expect(alias).toBe(9n);
    expect(await pub.send(report(1000))).toBe(false);

    expect(pub.onControlMessage(ok(3n))).toBe(false);
    expect(pub.onControlMessage(ok(7n))).toBe(true);
    expect(pub.state).toBe('active');
    expect(await pub.send(report(1000))).toBe(true);
    expect(await pub.send(report(1000))).toBe(true);
    const opens = conn.calls.filter((c) => c.op === 'openSubgroup').map((c) => c.args);
    expect(opens).toEqual([
      [9n, 1000n, 0n, { publisherPriority: ANALYTICS_PUBLISHER_PRIORITY, endOfGroup: true, firstObject: true }],
      [9n, 1001n, 0n, { publisherPriority: ANALYTICS_PUBLISHER_PRIORITY, endOfGroup: true, firstObject: true }],
    ]);
    const sent = conn.calls.find((c) => c.op === 'sendObject')!.args;
    expect(sent[1]).toBe(0n);
    expect(decode(sent[2]).generatedAt).toBe(1000);
    expect(conn.calls.filter((c) => c.op === 'closeSubgroup')).toHaveLength(2);
  });

  it('accepts a response that arrives before publish() returns', async () => {
    const conn = fakeConnection();
    const pub = new AnalyticsTrackPublisher(conn, ['a'], 'analytics', 1n);
    conn.publish = async () => { expect(pub.onControlMessage(ok(7n))).toBe(false); return 7n; };
    await pub.start();
    expect(pub.state).toBe('active');
  });

  it('accepts PUBLISH_OK and leaves FIRST_OBJECT off before draft 18', async () => {
    const conn = fakeConnection(16);
    const pub = new AnalyticsTrackPublisher(conn, ['a'], 'analytics', 1n);
    await pub.start();
    pub.onControlMessage(ok(7n, 'PUBLISH_OK'));
    await pub.send(report(5));
    expect(conn.calls.find((c) => c.op === 'openSubgroup')!.args[3]).toEqual({
      publisherPriority: ANALYTICS_PUBLISHER_PRIORITY, endOfGroup: true,
    });
  });

  it('stops on rejection, and after three failed sends in a row', async () => {
    const refused = fakeConnection();
    const a = new AnalyticsTrackPublisher(refused, ['a'], 'analytics', 1n);
    await a.start();
    expect(a.onControlMessage(ok(7n, 'REQUEST_ERROR'))).toBe(true);
    expect(a.state).toBe('stopped');
    expect(await a.send(report(1))).toBe(false);

    const broken = fakeConnection();
    broken.failSend = true;
    const b = new AnalyticsTrackPublisher(broken, ['a'], 'analytics', 1n);
    await b.start();
    b.onControlMessage(ok(7n));
    for (const at of [1, 2]) {
      expect(await b.send(report(at))).toBe(false);
      expect(b.state).toBe('active');
    }
    expect(await b.send(report(3))).toBe(false);
    expect(b.state).toBe('stopped');
    expect(broken.calls.filter((c) => c.op === 'openSubgroup').map((c) => c.args[1])).toEqual([1n, 2n, 3n]);
    expect(broken.calls.filter((c) => c.op === 'closeSubgroup')).toHaveLength(3);
    expect(b.refused).toBe(false);
  });

  it('a failed open does not end the track: the next report goes out in a new group, and a success resets the count', async () => {
    const conn = fakeConnection();
    const open = conn.openSubgroup.bind(conn);
    let failOpens = 0;
    conn.openSubgroup = async (...args) => {
      if (failOpens > 0) { failOpens--; throw new Error('subscription cancelled while opening the stream'); }
      return open(...args);
    };
    const pub = new AnalyticsTrackPublisher(conn, ['a'], 'analytics', 1n);
    await pub.start();
    pub.onControlMessage(ok(7n));
    failOpens = 2;
    expect(await pub.send(report(1000))).toBe(false);
    expect(await pub.send(report(2000))).toBe(false);
    expect(await pub.send(report(3000))).toBe(true);
    expect(pub.largestLocation(7n)).toEqual({ group: 3000n, object: 0n });
    failOpens = 2;
    expect(await pub.send(report(4000))).toBe(false);
    expect(await pub.send(report(5000))).toBe(false);
    expect(pub.state).toBe('active');
    expect(await pub.send(report(6000))).toBe(true);
    expect(conn.calls.filter((c) => c.op === 'sendObject').map((c) => decode(c.args[2]).generatedAt)).toEqual([3000, 6000]);
  });

  it('on draft 22, sets the PUBLISH\'s Subscriber Priority when asked', async () => {
    for (const draft of [18, 22] as const) {
      const conn = fakeConnection(draft);
      await new AnalyticsTrackPublisher(conn, ['.session'], 'analytics', 1n, undefined, { subscriberPriority: 255 }).start();
      await new AnalyticsTrackPublisher(conn, ['a'], 'analytics', 2n).start();
      expect(conn.calls.filter((c) => c.op === 'publish').map((c) => c.args[3])).toEqual(draft === 22
        ? [{ sessionLevel: true, parameters: new Map([[0x20n, [255n]]]) }, undefined]
        : [{ sessionLevel: true }, undefined]);
    }
  });

  it('keeps the last group only once its stream closed, and closes the stream when encoding fails', async () => {
    const conn = fakeConnection();
    const pub = new AnalyticsTrackPublisher(conn, ['a'], 'analytics', 1n);
    await pub.start();
    pub.onControlMessage(ok(7n));
    expect(pub.lastGroup).toBeNull();
    expect(await pub.send(report(1000))).toBe(true);
    expect(pub.lastGroup).toEqual({ groupId: 1000n, objectId: 0n, payload: conn.calls.find((c) => c.op === 'sendObject')!.args[2] });

    conn.closeSubgroup = async () => { throw new Error('reset'); };
    expect(await pub.send(report(2000))).toBe(false);
    expect(pub.lastGroup?.groupId).toBe(1000n);

    const unencodable = fakeConnection();
    const p2 = new AnalyticsTrackPublisher(unencodable, ['a'], 'analytics', 1n);
    await p2.start();
    p2.onControlMessage(ok(7n));
    const bad = { ...report(5), sets: [{ type: 'x', id: 'x', timestamp: 5, n: 1n }] } as unknown as MetricReport;
    expect(await p2.send(bad)).toBe(false);
    expect(unencodable.calls.map((c) => c.op)).toEqual(['publish', 'openSubgroup', 'closeSubgroup']);
    expect(p2.lastGroup).toBeNull();
  });

  it('holds reports while the peer pauses the track, and resumes', async () => {
    const conn = fakeConnection();
    let forward = false;
    conn.getPublishForwardState = () => forward;
    const pub = new AnalyticsTrackPublisher(conn, ['a'], 'analytics', 1n);
    await pub.start();
    pub.onControlMessage(ok(7n));
    expect(await pub.send(report(1))).toBe(false);
    expect(pub.state).toBe('active');
    expect(conn.calls.some((c) => c.op === 'openSubgroup')).toBe(false);
    forward = true;
    expect(await pub.send(report(2))).toBe(true);
    expect(pub.largestLocation(7n)).toEqual({ group: 2n, object: 0n });
    expect(pub.largestLocation(8n)).toBeNull();
  });

  it('stopped during a send, ends the track once the report is out', async () => {
    const conn = fakeConnection();
    const pub = new AnalyticsTrackPublisher(conn, ['a'], 'analytics', 1n);
    await pub.start();
    pub.onControlMessage(ok(7n));
    const sending = pub.send(report(1));
    await pub.stop();
    expect(conn.calls.some((c) => c.op === 'publishDone')).toBe(false);
    await sending;
    expect(conn.calls.slice(-2).map((c) => c.op)).toEqual(['closeSubgroup', 'publishDone']);
  });

  it('ends an accepted track with PUBLISH_DONE and an unaccepted one silently', async () => {
    const conn = fakeConnection();
    const pub = new AnalyticsTrackPublisher(conn, ['a'], 'analytics', 1n);
    await pub.start();
    pub.onControlMessage(ok(7n));
    await pub.stop();
    expect(conn.calls.find((c) => c.op === 'publishDone')!.args.slice(0, 1)).toEqual([7n]);

    const pending = fakeConnection();
    const p2 = new AnalyticsTrackPublisher(pending, ['a'], 'analytics', 1n);
    await p2.start();
    await p2.stop();
    expect(pending.calls.some((c) => c.op === 'publishDone')).toBe(false);
  });

  const ops = (conn: ReturnType<typeof fakeConnection>, op: string) => conn.calls.filter((c) => c.op === op).map((c) => c.args);
  async function oneStream(conn = fakeConnection()) {
    const pub = new AnalyticsTrackPublisher(conn, ['.session'], 'analytics', 4n, undefined, { oneStream: true });
    await pub.start();
    pub.onControlMessage(ok(7n));
    return pub;
  }

  it('with oneStream, sends reports as the objects of one group on one stream, closed before PUBLISH_DONE', async () => {
    const conn = fakeConnection();
    const pub = await oneStream(conn);
    for (const t of [1000, 3000, 5000]) expect(await pub.send(report(t))).toBe(true);
    expect(ops(conn, 'openSubgroup')).toEqual([
      [4n, 1000n, 0n, { publisherPriority: ANALYTICS_PUBLISHER_PRIORITY, endOfGroup: true, firstObject: true }],
    ]);
    expect(ops(conn, 'sendObject').map((a) => [a[0], a[1], decode(a[2]).generatedAt])).toEqual([
      [100n, 0n, 1000], [100n, 1n, 3000], [100n, 2n, 5000],
    ]);
    expect(ops(conn, 'closeSubgroup')).toHaveLength(0);
    expect(pub.lastGroup).toMatchObject({ groupId: 1000n, objectId: 2n });
    expect(pub.largestLocation(7n)).toEqual({ group: 1000n, object: 2n });
    await pub.stop();
    expect(conn.calls.slice(-2).map((c) => [c.op, c.args[0]])).toEqual([['closeSubgroup', 100n], ['publishDone', 7n]]);
  });

  it('with oneStream, ends the group when the peer pauses the track and starts a new one on resume', async () => {
    const conn = fakeConnection();
    let forward = true;
    conn.getPublishForwardState = () => forward;
    const pub = await oneStream(conn);
    await pub.send(report(1000));
    await pub.send(report(2000));
    forward = false;
    expect(await pub.send(report(3000))).toBe(false);
    expect(ops(conn, 'closeSubgroup')).toEqual([[100n]]);
    forward = true;
    expect(await pub.send(report(4000))).toBe(true);
    expect(ops(conn, 'openSubgroup').map((a) => a[1])).toEqual([1000n, 4000n]);
    expect(ops(conn, 'sendObject').at(-1)!.slice(0, 2)).toEqual([101n, 0n]);
    expect(pub.lastGroup).toMatchObject({ groupId: 4000n, objectId: 0n });
  });

  it('with oneStream, a paused write ends the group and the track stays up', async () => {
    const conn = fakeConnection();
    let forward = true;
    conn.getPublishForwardState = () => forward;
    const pub = await oneStream(conn);
    await pub.send(report(1000));
    const send = conn.sendObject.bind(conn);
    conn.sendObject = async (...args) => { forward = false; await send(...args); throw new Error('Forward State 0'); };
    expect(await pub.send(report(2000))).toBe(false);
    expect(pub.state).toBe('active');
    expect(ops(conn, 'closeSubgroup')).toEqual([[100n]]);
    expect(ops(conn, 'openSubgroup')).toHaveLength(1);
  });

  it('with oneStream, carries the report in a new group when the stream was reset, and stops after three failed reports', async () => {
    const conn = fakeConnection();
    const pub = await oneStream(conn);
    await pub.send(report(1000));
    const send = conn.sendObject.bind(conn);
    conn.sendObject = async (sid, ...rest) => {
      await send(sid, ...rest);
      if (sid === 100n) throw new Error('stream reset');
    };
    expect(await pub.send(report(1500))).toBe(true);
    expect(ops(conn, 'closeSubgroup')).toEqual([[100n]]);
    expect(ops(conn, 'openSubgroup').map((a) => a[1])).toEqual([1000n, 1500n]);
    expect(ops(conn, 'sendObject').slice(1).map((a) => a.slice(0, 2))).toEqual([[100n, 1n], [101n, 0n]]);
    expect(pub.lastGroup).toMatchObject({ groupId: 1500n, objectId: 0n });
    expect(pub.state).toBe('active');

    conn.failSend = true;
    for (const at of [2000, 2500]) {
      expect(await pub.send(report(at))).toBe(false);
      expect(pub.state).toBe('active');
    }
    expect(await pub.send(report(3000))).toBe(false);
    expect(pub.state).toBe('stopped');
    expect(ops(conn, 'closeSubgroup').map((a) => a[0])).toEqual([100n, 101n, 102n, 103n, 104n]);
    expect(ops(conn, 'openSubgroup').map((a) => a[1])).toEqual([1000n, 1500n, 2000n, 2500n, 3000n]);
  });

  it('with oneStream, reports as Largest Location only an object whose write completed', async () => {
    const conn = fakeConnection();
    const pub = await oneStream(conn);
    await pub.send(report(1000));
    const send = conn.sendObject.bind(conn);
    let release!: () => void;
    conn.sendObject = async (sid, ...rest) => {
      if (sid === 100n) throw new Error('stream reset');
      await new Promise<void>((r) => { release = r; });
      await send(sid, ...rest);
    };
    const sending = pub.send(report(2000));
    await vi.waitFor(() => expect(ops(conn, 'openSubgroup')).toHaveLength(2));
    expect(pub.largestLocation(7n)).toEqual({ group: 1000n, object: 0n });
    release();
    expect(await sending).toBe(true);
    expect(pub.largestLocation(7n)).toEqual({ group: 2000n, object: 0n });
  });

  it('with oneStream, stop() does not wait forever for a FIN the peer never takes', async () => {
    vi.useFakeTimers();
    try {
      const conn = fakeConnection();
      const pub = await oneStream(conn);
      await pub.send(report(1000));
      conn.closeSubgroup = () => new Promise<void>(() => {});
      let stopped = false;
      void pub.stop().then(() => { stopped = true; });
      await vi.advanceTimersByTimeAsync(1_999);
      expect(stopped).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(stopped).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('with oneStream, closes the group when the peer ends the track', async () => {
    const conn = fakeConnection();
    const pub = await oneStream(conn);
    await pub.send(report(1000));
    expect(pub.onControlMessage(ok(7n, 'UNSUBSCRIBE'))).toBe(true);
    expect(ops(conn, 'closeSubgroup')).toEqual([[100n]]);
    expect(await pub.send(report(2000))).toBe(false);
  });
});

describe('AnalyticsSession', () => {
  afterEach(() => { vi.useRealTimers(); });

  it('reports the requested sets every interval with an increasing sequence', async () => {
    vi.useFakeTimers();
    const conn = fakeConnection();
    let now = 1_700_000_000_000;
    const request = findAnalyticsRequest([entry])!;
    const session = new AnalyticsSession(conn, request, {
      trackAlias: 3n, reporterId: 'abc', now: () => now,
      collect: (t) => [metricSet('playback', 'playback:1', t, { bufferLevel: 1.5 }), metricSet('transport', 'transport:1', t, {})],
    });
    expect(session.namespace).toEqual(['live', 'x', 'analytics', 'abc']);
    await session.start();
    session.onControlMessage(ok(7n));
    now += 1000;
    await vi.advanceTimersByTimeAsync(1000);
    now += 1000;
    await vi.advanceTimersByTimeAsync(1000);
    const reports = conn.calls.filter((c) => c.op === 'sendObject').map((c) => decode(c.args[2]));
    expect(reports.map((r) => r.sequence)).toEqual([0, 1]);
    expect(reports[0]!.reporter).toEqual({ id: 'abc' });
    expect(reports[0]!.sets.map((s) => s.type)).toEqual(['playback']);
    await session.stop();
    await vi.advanceTimersByTimeAsync(5000);
    expect(conn.calls.filter((c) => c.op === 'sendObject')).toHaveLength(2);
  });

  it('sends each report as a group of its own', async () => {
    vi.useFakeTimers();
    const conn = fakeConnection();
    let now = 1_700_000_000_000;
    const session = new AnalyticsSession(conn, findAnalyticsRequest([entry])!, { trackAlias: 3n, now: () => now, collect: () => [] });
    await session.start();
    session.onControlMessage(ok(7n));
    for (let i = 0; i < 3; i++) { now += 1000; await vi.advanceTimersByTimeAsync(1000); }
    await session.stop();
    const groups = conn.calls.filter((c) => c.op === 'openSubgroup').map((c) => c.args[1] as bigint);
    expect(new Set(groups).size).toBe(3);
    expect(conn.calls.filter((c) => c.op === 'sendObject').map((c) => [c.args[0], c.args[1]])).toEqual([[100n, 0n], [101n, 0n], [102n, 0n]]);
    expect(conn.calls.filter((c) => c.op === 'closeSubgroup').map((c) => c.args[0])).toEqual([100n, 101n, 102n]);
  });

  it('continues a shared sequence in the reporter that replaces it', async () => {
    vi.useFakeTimers();
    const sequence = { next: 0 };
    const sent: number[] = [];
    for (let i = 0; i < 2; i++) {
      const conn = fakeConnection();
      const session = new AnalyticsSession(conn, findAnalyticsRequest([entry])!, {
        trackAlias: 3n, reporterId: 'abc', sequence, collect: () => [],
      });
      await session.start();
      session.onControlMessage(ok(7n));
      await vi.advanceTimersByTimeAsync(2000);
      await session.stop();
      sent.push(...conn.calls.filter((c) => c.op === 'sendObject').map((c) => decode(c.args[2]).sequence!));
    }
    expect(sent).toEqual([0, 1, 2, 3]);
  });

  it('never repeats a sequence when the reporter that replaces it reports during its send', async () => {
    vi.useFakeTimers();
    const sequence = { next: 0 };
    let release = (): void => {};
    const gate = new Promise<void>((r) => { release = r; });
    const slow = fakeConnection();
    const send = slow.sendObject.bind(slow);
    slow.sendObject = async (...args) => { await send(...args); await gate; };
    const fast = fakeConnection();
    const sessions = [slow, fast].map((conn) => new AnalyticsSession(conn, findAnalyticsRequest([entry])!, {
      trackAlias: 3n, reporterId: 'abc', sequence, collect: () => [],
    }));
    for (const s of sessions) { await s.start(); s.onControlMessage(ok(7n)); }
    const first = sessions[0]!.tick();
    await sessions[1]!.tick();
    release();
    await first;
    const seqs = [slow, fast].flatMap((c) => c.calls.filter((x) => x.op === 'sendObject').map((x) => decode(x.args[2]).sequence));
    expect(seqs.sort()).toEqual([0, 1]);
    expect(sequence.next).toBe(2);
    for (const s of sessions) await s.stop();
  });
});

describe('AnalyticsSession finish', () => {
  afterEach(() => { vi.useRealTimers(); });
  const ended = (sets: readonly { type: string; id: string; timestamp: number }[]) => sets.map((s) => ({ ...s, ended: true }));

  it('sends one final report, its sets ended, then PUBLISH_DONE, and nothing after', async () => {
    vi.useFakeTimers();
    const conn = fakeConnection();
    const session = new AnalyticsSession(conn, findAnalyticsRequest([entry])!, {
      trackAlias: 3n, collect: (t) => [metricSet('playback', 'playback:1', t, {})],
    });
    await session.start();
    session.onControlMessage(ok(7n));
    await vi.advanceTimersByTimeAsync(1000);
    await session.finish(ended);
    await session.finish(ended);
    await vi.advanceTimersByTimeAsync(5000);
    const ops = conn.calls.map((c) => c.op).filter((op) => op === 'sendObject' || op === 'publishDone');
    expect(ops).toEqual(['sendObject', 'sendObject', 'publishDone']);
    const reports = conn.calls.filter((c) => c.op === 'sendObject').map((c) => decode(c.args[2]));
    expect(reports.map((r) => r.sequence)).toEqual([0, 1]);
    expect(reports[1]!.sets).toEqual([expect.objectContaining({ id: 'playback:1', ended: true })]);
  });

  it('lets a report being made go first, without a second one, and collects the final at once', async () => {
    const conn = fakeConnection();
    let release = (): void => {};
    const gate = new Promise<void>((r) => { release = r; });
    let calls = 0;
    const session = new AnalyticsSession(conn, findAnalyticsRequest([entry])!, {
      trackAlias: 3n,
      collect: async (t) => {
        if (calls++ === 0) await gate;
        return [metricSet('playback', 'playback:1', t, {})];
      },
    });
    await session.start();
    session.onControlMessage(ok(7n));
    const tick = session.tick();
    const finished = session.finish(ended);
    expect(calls).toBe(2);
    release();
    expect(await tick).toBe(false);
    await finished;
    const reports = conn.calls.filter((c) => c.op === 'sendObject').map((c) => decode(c.args[2]));
    expect(reports).toHaveLength(1);
    expect(reports[0]!.sets[0]).toMatchObject({ ended: true });
  });

  it('only ends a track the peer has not accepted', async () => {
    const conn = fakeConnection();
    const collect = vi.fn(() => []);
    const session = new AnalyticsSession(conn, findAnalyticsRequest([entry])!, { trackAlias: 3n, collect });
    await session.start();
    await session.finish(ended);
    expect(collect).not.toHaveBeenCalled();
    expect(conn.calls.filter((c) => c.op === 'sendObject')).toHaveLength(0);
  });
});

describe('endedSets', () => {
  it('ends each set but the run\'s playback and environment, and puts final sets in place of their IDs', () => {
    const t = 1_000;
    const sets = endedSets([
      metricSet('session', 'session:1', t, { state: 'established' }),
      metricSet('transport', 'transport:1', t, { bytesSent: 5 }),
      metricSet('playback', 'playback:1', t, {}),
      metricSet('environment', 'environment:1', t, {}),
      { ...metricSet('subscription', 'subscription:1:2', t, {}), ended: true },
    ], [{ ...metricSet('session', 'session:1', t, { state: 'closed' }), ended: true }]);
    expect(sets.map((s) => [s.id, s['ended'] ?? false, s['state']])).toEqual([
      ['transport:1', true, undefined], ['playback:1', false, undefined], ['environment:1', false, undefined],
      ['subscription:1:2', true, undefined], ['session:1', true, 'closed'],
    ]);
  });
});

describe('AnalyticsSession reporter info', () => {
  afterEach(() => { vi.useRealTimers(); });

  async function firstReport(reporter?: Parameters<typeof reporterInfo>[0] | Promise<Parameters<typeof reporterInfo>[0]>) {
    vi.useFakeTimers();
    const conn = fakeConnection();
    const session = new AnalyticsSession(conn, findAnalyticsRequest([entry])!, {
      trackAlias: 3n, reporterId: 'abc', collect: () => [],
      ...(reporter !== undefined ? { reporter: reporter as never } : {}),
    });
    await session.start();
    session.onControlMessage(ok(7n));
    await vi.advanceTimersByTimeAsync(1000);
    await session.stop();
    return decode(conn.calls.find((c) => c.op === 'sendObject')!.args[2]);
  }

  it('carries userId, client and location when supplied, awaiting a promise', async () => {
    const r = await firstReport(Promise.resolve({
      userId: 'u-1', client: { appName: 'G5 Player', browserName: 'Google Chrome', deviceType: 'desktop' },
      location: { country: 'US', region: 'US-AZ' },
    }));
    expect(r.reporter).toEqual({
      id: 'abc', userId: 'u-1',
      client: { appName: 'G5 Player', browserName: 'Google Chrome', deviceType: 'desktop' },
      location: { country: 'US', region: 'US-AZ' },
    });
  });

  it('carries only the id without them, or when the promise fails', async () => {
    expect((await firstReport()).reporter).toEqual({ id: 'abc' });
    expect((await firstReport(Promise.reject(new Error('no hints')))).reporter).toEqual({ id: 'abc' });
  });
});

describe('reporterInfo', () => {
  it('leaves out blank and placeholder strings, unknown device types and empty maps', () => {
    expect(reporterInfo({
      userId: ' ', client: { appName: 'unknown', browserName: 'Firefox', osName: '', deviceType: 'laptop' as never },
    })).toEqual({ client: { browserName: 'Firefox' } });
    expect(reporterInfo({ client: { osVersion: 'Unknown' } })).toEqual({});
    expect(reporterInfo(undefined)).toEqual({});
  });

  it('keeps a valid country, upper-cases it, and drops a region that is malformed or foreign', () => {
    expect(reporterInfo({ location: { country: 'us', region: 'us-az' } })).toEqual({ location: { country: 'US', region: 'US-AZ' } });
    expect(reporterInfo({ location: { country: 'US', region: 'CA-ON' } })).toEqual({ location: { country: 'US' } });
    expect(reporterInfo({ location: { country: 'US', region: 'Arizona' } })).toEqual({ location: { country: 'US' } });
    expect(reporterInfo({ location: { country: 'USA', region: 'US-AZ' } })).toEqual({});
  });
});

describe('inbound-media members', () => {
  const base = { session: 2, name: 'video', kind: 'video' as const, objectsReceived: 120, framesDecoded: 118, framesDropped: 2,
    keyFramesDecoded: 2, framesPerSecond: 29.5, jitter: 0.004, width: 1280, height: 720, codec: 'avc1.42001f', bitrate: 900_000 };

  it('LOC video reports every frame member', () => {
    expect(inboundMediaSet({ ...base, mse: false }, 1)).toEqual({
      type: 'inbound-media', id: 'inbound-media:2:video', timestamp: 1, trackId: 'inbound-track:2:video', kind: 'video',
      codec: 'avc1.42001f', bitrate: 900_000, framesReceived: 120, framesDecoded: 118, keyFramesDecoded: 2, framesDropped: 2,
      framesPerSecond: 29.5, jitter: 0.004, frameWidth: 1280, frameHeight: 720,
    });
  });

  it('MSE video leaves out framesReceived, keyFramesDecoded and jitter', () => {
    const set = inboundMediaSet({ ...base, mse: true }, 1);
    for (const key of ['framesReceived', 'keyFramesDecoded', 'jitter']) expect(set).not.toHaveProperty(key);
    expect(set).toMatchObject({ framesDecoded: 118, framesPerSecond: 29.5 });
  });

  it('audio reports frames received and jitter on LOC, and no video counters', () => {
    const loc = inboundMediaSet({ ...base, name: 'audio', kind: 'audio', mse: false }, 1);
    expect(loc).toMatchObject({ framesReceived: 120, jitter: 0.004 });
    for (const key of ['framesDecoded', 'keyFramesDecoded', 'framesDropped', 'framesPerSecond', 'frameWidth', 'frameHeight']) {
      expect(loc).not.toHaveProperty(key);
    }
  });

  it('leaves out jitter and frames per second until measured', () => {
    const set = inboundMediaSet({ ...base, mse: false, jitter: undefined, framesPerSecond: undefined }, 1);
    expect(set).not.toHaveProperty('jitter');
    expect(set).not.toHaveProperty('framesPerSecond');
  });

  it('jitter follows RFC 3550 with gain 1/16, one frame per sample', () => {
    const j = new ArrivalJitter();
    j.frame('video', 1_000_000, 0);
    expect(j.seconds('video')).toBeUndefined();
    // Captured 33.333 ms apart, arriving 40 ms apart: |D| = 6.667 ms.
    j.frame('video', 1_040_000, 33_333);
    expect(j.seconds('video')).toBeCloseTo(0.006667 / 16, 7);
    // On time again: D is the same 6.667 ms back.
    j.frame('video', 1_066_666, 66_666);
    expect(j.seconds('video')).toBeCloseTo(0.006667 / 16 + (0.006667 - 0.006667 / 16) / 16, 7);
    expect(j.seconds('audio')).toBeUndefined();
  });

  it('derives frames per second between reports', () => {
    expect(framesPerSecondSince(undefined, 30, 1000)).toBeUndefined();
    expect(framesPerSecondSince({ frames: 30, atMs: 1000 }, 90, 3000)).toBe(30);
    expect(framesPerSecondSince({ frames: 30, atMs: 1000 }, null, 3000)).toBeUndefined();
    expect(framesPerSecondSince({ frames: 90, atMs: 1000 }, 30, 3000)).toBeUndefined();
  });
});

describe('InboundTrackCounters', () => {
  it('counts objects, bytes and distinct groups, and keeps the largest location', () => {
    const c = new InboundTrackCounters();
    c.record('video', 5n, 0n, 100);
    c.record('video', 5n, 1n, 50);
    c.record('video', 6n, 0n, 10);
    c.record('video', 5n, 2n, 5);
    expect(c.snapshot('video')).toEqual({
      objectsReceived: 4, bytesReceived: 165, groupsReceived: 2, largestLocation: { group: 6, object: 0 },
    });
    expect(c.snapshot('audio')).toBeUndefined();
  });

  it('counts the current session apart, from zero at each new session', () => {
    const c = new InboundTrackCounters();
    c.record('video', 5n, 0n, 100);
    c.newSession();
    expect(c.sessionTrackNames()).toEqual([]);
    c.record('video', 7n, 0n, 10);
    expect(c.sessionSnapshot('video')).toEqual({
      objectsReceived: 1, bytesReceived: 10, groupsReceived: 1, largestLocation: { group: 7, object: 0 },
    });
    expect(c.snapshot('video')).toMatchObject({ objectsReceived: 2, bytesReceived: 110, groupsReceived: 2 });
  });

  it('keeps an object of a draining session out of the current session\'s counts', () => {
    const c = new InboundTrackCounters();
    c.newSession();
    c.record('video', 7n, 0n, 10, false);
    expect(c.sessionSnapshot('video')).toBeUndefined();
    c.record('video', 8n, 0n, 20);
    expect(c.sessionSnapshot('video')).toMatchObject({ objectsReceived: 1, bytesReceived: 20, groupsReceived: 1 });
    expect(c.snapshot('video')).toMatchObject({ objectsReceived: 2, bytesReceived: 30, groupsReceived: 2 });
  });

  it('counts from the marked base, and from zero on once a count goes back', () => {
    const c = new CountsSince<'frames'>();
    c.mark({ frames: 1000 });
    expect(c.since('frames', 1030)).toBe(30);
    expect(c.since('frames', 999)).toBe(999);
    expect(c.since('frames', 1000)).toBe(1000);
    expect(c.since('frames', undefined)).toBeUndefined();
    c.mark({ frames: null });
    expect(c.since('frames', 5)).toBe(5);
  });

  it('derives a received bitrate between snapshots', () => {
    expect(bitrateSince(undefined, 1000, 1000)).toBeUndefined();
    expect(bitrateSince({ bytes: 0, atMs: 0 }, 1000, 2000)).toBe(4000);
  });
});

describe('transport and session sets', () => {
  it('reports RTTs in seconds and leaves out what the stats lack', () => {
    const t = transportSet('transport:1', 'session:1', 9, { smoothedRtt: 31, minRtt: 20, rttVariation: 4, bytesReceived: 10, estimatedSendRate: 5e6 }, new LostPackets());
    expect(t).toEqual({
      type: 'transport', id: 'transport:1', timestamp: 9, sessionId: 'session:1',
      bytesReceived: 10, minRtt: 0.02, smoothedRtt: 0.031, rttVar: 0.004, availableBitrate: 5e6,
    });
    expect(sessionSet('session:1', 9, { role: 'client', draftVersion: 18, binding: 'webtransport', state: 'established', setupTimeMs: 250 }))
      .toEqual({
        type: 'session', id: 'session:1', timestamp: 9, role: 'client', version: 'draft-18', binding: 'webtransport',
        state: 'established', setupTime: 0.25,
      });
  });

  it('reports the relay\'s 64-bit session ID as 16 lowercase hex digits, and no other length', () => {
    const sessionUid = Uint8Array.from({ length: 16 }, (_, i) => i * 17);
    expect(sessionSet('session:1', 9, { sessionUid: sessionUid.subarray(8) })).toEqual({
      type: 'session', id: 'session:1', timestamp: 9, sessionUid: '8899aabbccddeeff',
    });
    expect(sessionSet('session:1', 9, { sessionUid })).not.toHaveProperty('sessionUid');
    expect(sessionSet('session:1', 9, { sessionUid: undefined })).not.toHaveProperty('sessionUid');
  });
});

describe('collector helpers', () => {
  it('allows only the relay host by default', () => {
    expect(sameHostCollector('https://relay.example:4444/collect', 'https://relay.example/moq')).toBe(true);
    expect(sameHostCollector('https://other.example/moq', 'https://relay.example/moq')).toBe(false);
    expect(sameHostCollector('not a url', 'https://relay.example/moq')).toBe(false);
  });

  it('decodes token text: base64: and hex: prefixes, else UTF-8', () => {
    expect([...tokenBytes('hex:00ff10')]).toEqual([0, 255, 16]);
    expect([...tokenBytes('base64:AP8Q')]).toEqual([0, 255, 16]);
    expect(new TextDecoder().decode(tokenBytes('eyJ.a.b'))).toBe('eyJ.a.b');
    expect(() => tokenBytes('hex:0g')).toThrow(/bad hex/);
  });

  it('makes CAT tokens from authInfo.cat', () => {
    expect(collectorTokens(undefined)).toEqual([]);
    expect(collectorTokens({ 'privacy-pass': {} })).toEqual([]);
    const [t] = collectorTokens({ cat: 'hex:01' });
    expect(t!.tokenType).toBe(1n);
    expect([...t!.value]).toEqual([1]);
    expect(collectorTokens({ cat: ['a', 'b', 3] })).toHaveLength(2);
  });
});
