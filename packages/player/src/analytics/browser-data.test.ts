import { describe, it, expect } from 'vitest';
import { EnvironmentMonitor, Histogram, LostPackets, RenderIntervals, inboundMediaSet, transportSet } from './index.js';
import type { EnvironmentScope } from './index.js';

describe('transport set from WebTransport stats', () => {
  it('reports bytesSent with its overhead, and not at all from one of the two', () => {
    const set = (stats: Record<string, number>) => transportSet('transport:1', 'session:1', 9, stats, new LostPackets());
    expect(set({ bytesSent: 1000, bytesSentOverhead: 50 })).toMatchObject({ bytesSent: 1050 });
    expect(set({ bytesSent: 1000 })).not.toHaveProperty('bytesSent');
    expect(set({ bytesSentOverhead: 50 })).not.toHaveProperty('bytesSent');
  });

  it('reports packetsLost as a count that never goes down', () => {
    const lost = new LostPackets();
    const report = (packetsLost: number) => transportSet('transport:1', 'session:1', 9, { packetsLost }, lost)['packetsLost'];
    expect([3, 5, 4, 4, 6].map(report)).toEqual([3, 5, 5, 5, 7]);
    expect(transportSet('transport:1', 'session:1', 9, {}, lost)).not.toHaveProperty('packetsLost');
    expect(report(7)).toBe(8);
  });

  it('without stats, reports only the streams and datagrams the endpoint counted', () => {
    const counts = { streamsOpened: 12, datagramsSent: 0, datagramsReceived: 40 };
    expect(transportSet('transport:1', 'session:1', 9, null, new LostPackets(), counts)).toEqual({
      type: 'transport', id: 'transport:1', timestamp: 9, sessionId: 'session:1', ...counts,
    });
    expect(transportSet('transport:1', 'session:1', 9, { smoothedRtt: 20 }, new LostPackets(), counts))
      .toMatchObject({ smoothedRtt: 0.02, streamsOpened: 12, datagramsReceived: 40 });
  });
});

describe('Histogram', () => {
  it('counts each observation in the first bucket whose bound it does not pass', () => {
    const h = new Histogram([1, 2]);
    expect(h.snapshot()).toBeUndefined();
    for (const v of [0.5, 1, 1.5, 4]) h.observe(v);
    expect(h.snapshot()).toEqual({ count: 4, sum: 7, min: 0.5, max: 4, bounds: [1, 2], counts: [2, 1, 1] });
  });
});

describe('RenderIntervals', () => {
  function fakeDocument() {
    const listeners = new Set<() => void>();
    return {
      listeners,
      addEventListener: (_: string, l: () => void) => { listeners.add(l); },
      removeEventListener: (_: string, l: () => void) => { listeners.delete(l); },
    };
  }

  it('measures between consecutive frames in seconds, per track', () => {
    const r = new RenderIntervals(undefined);
    for (const ms of [0, 33, 66]) r.frame('hd', ms * 1000);
    r.frame('sd', 166_000);
    expect(r.snapshot('hd')).toMatchObject({ count: 2, min: 0.033, max: 0.033 });
    expect(r.snapshot('sd')).toMatchObject({ count: 1, max: 0.1 });
    expect(r.snapshot('other')).toBeUndefined();
  });

  it('leaves out time paused and time in a hidden page', () => {
    const doc = fakeDocument();
    const r = new RenderIntervals(doc);
    r.frame('v', 0);
    r.interrupt();
    r.frame('v', 5_000_000);
    r.frame('v', 5_040_000);
    doc.listeners.forEach((l) => l());
    r.frame('v', 9_000_000);
    expect(r.snapshot('v')).toMatchObject({ count: 1, max: 0.04 });
    r.stop();
    expect(doc.listeners.size).toBe(0);
  });
});

describe('inbound-media decoder and render members', () => {
  const renderInterval = { count: 1, sum: 0.04, min: 0.04, max: 0.04, bounds: [], counts: [1] };
  const input = { name: 'v', kind: 'video' as const, mse: false, objectsReceived: 1, decodeQueue: 0, renderInterval };

  it('are reported on the LOC path, an empty queue included', () => {
    expect(inboundMediaSet(input, 9)).toMatchObject({ decodeQueue: 0, renderInterval });
    const audio = inboundMediaSet({ ...input, kind: 'audio', decodeQueue: 2 }, 9);
    expect(audio).toMatchObject({ decodeQueue: 2 });
    expect(audio).not.toHaveProperty('renderInterval');
  });

  it('are left out when unmeasured and through MSE', () => {
    for (const set of [
      inboundMediaSet({ ...input, mse: true }, 9),
      inboundMediaSet({ ...input, decodeQueue: undefined, renderInterval: undefined }, 9),
    ]) {
      expect(set).not.toHaveProperty('decodeQueue');
      expect(set).not.toHaveProperty('renderInterval');
    }
  });
});

describe('EnvironmentMonitor', () => {
  type Task = { duration: number };
  /** A browser with every interface, and the handles to drive it. */
  function fullScope() {
    const h = {
      tasks: undefined as unknown as (tasks: Task[]) => void,
      pending: [] as Task[],
      pressure: undefined as unknown as (state: string) => void,
      sampleInterval: 0,
      disconnected: 0,
    };
    const scope = {
      document: { visibilityState: 'visible' },
      navigator: { connection: { type: 'wifi', downlink: 9.75, rtt: 50, saveData: false } },
      PerformanceObserver: class {
        static supportedEntryTypes = ['longtask'];
        constructor(cb: (list: { getEntries(): Task[] }) => void) { h.tasks = (t) => cb({ getEntries: () => t }); }
        observe() {}
        takeRecords() { return h.pending.splice(0); }
        disconnect() { h.disconnected++; }
      },
      PressureObserver: class {
        constructor(cb: (records: { state: string }[]) => void) { h.pressure = (state) => cb([{ state: 'nominal' }, { state }]); }
        async observe(_: string, o: { sampleInterval: number }) { h.sampleInterval = o.sampleInterval; }
        disconnect() { h.disconnected++; }
      },
    };
    return { h, scope };
  }
  const asScope = (s: unknown) => s as EnvironmentScope;

  it('reports every member in the units of the draft', () => {
    const { h, scope } = fullScope();
    const m = new EnvironmentMonitor(2000, asScope(scope));
    expect(h.sampleInterval).toBe(2000);
    h.tasks([{ duration: 60 }, { duration: 90 }]);
    h.pending.push({ duration: 50 });
    h.pressure('serious');
    expect(m.sample('environment:1', 9)).toEqual({
      type: 'environment', id: 'environment:1', timestamp: 9, visible: true, networkType: 'wifi', downlinkEstimate: 9_750_000,
      networkRttEstimate: 0.05, saveData: false, cpuPressure: 'serious', totalBlockedTime: 0.2,
    });
    expect(m.sample('environment:1', 10)).toMatchObject({ totalBlockedTime: 0.2 });
    m.stop();
    expect(h.disconnected).toBe(2);
  });

  it('reports a hidden page', () => {
    const { scope } = fullScope();
    const m = new EnvironmentMonitor(2000, asScope(scope));
    scope.document.visibilityState = 'hidden';
    expect(m.sample('environment:1', 9)).toMatchObject({ visible: false });
  });

  it('leaves out a CPU pressure whose records stopped, and reports it again when they resume', () => {
    const { h, scope } = fullScope();
    let now = 0;
    const m = new EnvironmentMonitor(2000, asScope(scope), () => now);
    h.pressure('fair');
    now = 4000;
    expect(m.sample('environment:1', now)).toMatchObject({ visible: true, cpuPressure: 'fair' });
    now = 4001;
    expect(m.sample('environment:1', now)).not.toHaveProperty('cpuPressure');
    h.pressure('fair');
    expect(m.sample('environment:1', now)).toMatchObject({ cpuPressure: 'fair' });
  });

  it.each([['none', undefined], ['unknown', undefined], ['bluetooth', 'other'], ['ethernet', 'ethernet'], ['future', undefined]])(
    'reports network type %s as %s', (type, expected) => {
      const m = new EnvironmentMonitor(2000, asScope({ navigator: { connection: { type } } }));
      expect(m.sample('environment:1', 9)['networkType']).toBe(expected);
    });

  it('leaves out what the browser lacks, refuses or gets wrong', async () => {
    expect(new EnvironmentMonitor(2000, {}).sample('environment:1', 9)).toEqual({ type: 'environment', id: 'environment:1', timestamp: 9 });
    const { h, scope } = fullScope();
    const refusing = {
      ...scope,
      navigator: {},
      PerformanceObserver: class { static supportedEntryTypes = ['mark']; },
      PressureObserver: class extends scope.PressureObserver { override async observe() { throw new Error('NotAllowedError'); } },
    };
    const m = new EnvironmentMonitor(2000, asScope(refusing));
    await Promise.resolve();
    expect(m.sample('environment:1', 9)).toEqual({ type: 'environment', id: 'environment:1', timestamp: 9, visible: true });
    h.pressure('melting');
    expect(m.sample('environment:1', 9)).not.toHaveProperty('cpuPressure');
    m.stop();
  });
});
