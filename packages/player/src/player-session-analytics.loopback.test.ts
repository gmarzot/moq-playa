/**
 * A REAL MoqtPlayer over the in-memory loopback, drafts 18 and 22: the relay reads the player's
 * `.session/analytics` and gives a report request on its own (draft-marzot-moq-client-analytics,
 * Session-Level Analytics Track), with no catalog request.
 */
import { describe, it, expect } from 'vitest';
import { connectedPair } from '../../webtransport/src/testkit/pair.js';
import { createLoopback } from '../../webtransport/src/testkit/loopback.js';
import { MoqtConnection as Connection } from '../../webtransport/src/adapter.js';
import { MoqtPlayer } from './player.js';
import type { MoqtPlayerConfig } from './config.js';
import type { SessionAnalyticsEvent } from './events.js';
import type { MoqtConnection, IncomingPublish } from '@openmoq/webtransport';
import { varint } from '@openmoq/transport';
import type { ControlMessage, MoqtObject, Parameters } from '@openmoq/transport';
import type { MetricReport } from './analytics/index.js';

const enc = (o: unknown) => new TextEncoder().encode(JSON.stringify(o));
const te = new TextEncoder();
const td = new TextDecoder();
const flush = () => new Promise((r) => setTimeout(r, 0));
const settle = async (n = 8) => { for (let i = 0; i < n; i++) await flush(); };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const ANALYTICS_ENTRY = {
  namespace: 'live/broadcast/analytics/%reporterId%', name: 'analytics', packaging: 'moqanalytics', isLive: true,
  role: 'metrics', mimeType: 'application/moq-analytics+json', reportInterval: 500,
};
const catalog = (publishTracks?: unknown[]) => ({
  version: 'draft-02',
  tracks: [{ name: 'video', packaging: 'loc', renderGroup: 1, isLive: true, role: 'video',
    codec: 'av01.0.08M.10', width: 1920, height: 1080, bitrate: 1_500_000 }],
  ...(publishTracks ? { publishTracks } : {}),
});

interface Relay {
  readonly server: MoqtConnection;
  readonly publishes: IncomingPublish[];
  readonly published: MoqtObject[];
  /** Send one report on the relay's own `.session/analytics`; resolves once its subscriber is there. */
  sendReport(report: unknown): Promise<void>;
}

const draftOf = (conn: MoqtConnection): number => conn.draftVersion;

/** A relay that serves the catalog, accepts PUBLISH, and serves `.session/analytics` when `serves`. */
function wireRelay(server: MoqtConnection, doc: unknown, serves: boolean): Relay {
  const publishes: IncomingPublish[] = [];
  const published: MoqtObject[] = [];
  let nextAlias = 41n;
  let sessionAlias: bigint | null = null;
  let group = 1n;
  if (serves) server.serveSessionTrack('analytics');
  server.onSubscribe = (requestId, ns, trackName) => {
    void (async () => {
      const name = td.decode(trackName);
      if (name === 'catalog') {
        await server.acceptSubscribe(requestId, 40n, { parameters: new Map([[0x09n, [{ group: 5n, object: 0n }]]]) as never });
      } else if (td.decode(ns[0]!) === '.session') {
        sessionAlias = nextAlias++;
        await server.acceptSubscribe(requestId, sessionAlias);
      } else {
        await server.acceptSubscribe(requestId, nextAlias++);
      }
    })();
  };
  server.onFetch = (requestId) => {
    void (async () => {
      // The catalog by joining fetch, as the d18 player asks for it.
      if (draftOf(server) !== 18) return;
      const range = server.resolveJoiningFetch(requestId);
      await server.acceptFetch(requestId, { endLocation: range.endLocation });
      const sid = await server.openFetchStream(requestId);
      await server.sendFetchObject(sid, { groupId: 5n, subgroupId: 0n, objectId: 0n, publisherPriority: 5, payload: enc(doc) });
      await server.closeFetchStream(sid);
    })();
  };
  server.onPublish = (publish) => {
    publishes.push(publish);
    publish.onObject = (obj) => { published.push(obj); };
    void server.acceptSubscribe(publish.requestId, publish.trackAlias);
  };
  return {
    server, publishes, published,
    async sendReport(report) {
      for (let i = 0; i < 100 && sessionAlias === null; i++) await sleep(10);
      const sid = await server.openSubgroup(sessionAlias!, group++, 0n, { publisherPriority: 255, endOfGroup: true, firstObject: true });
      await server.sendObject(sid, 0n, enc(report));
      await server.closeSubgroup(sid);
    },
  };
}

async function start(draft: 18 | 22, opts: { serves?: boolean; doc?: unknown; extra?: Partial<MoqtPlayerConfig> } = {}) {
  const { client, server, errors } = await connectedPair(draft);
  const relay = wireRelay(server as unknown as MoqtConnection, opts.doc ?? catalog(), opts.serves ?? false);
  const warnings: string[] = [];
  const log = (msg: string, ...args: unknown[]) => { warnings.push([msg, ...args].join(' ')); };
  const player = new MoqtPlayer({
    url: 'https://unused.example/moq',
    namespace: 'live/broadcast',
    connection: client as unknown as MoqtConnection,
    createTransport: async () => ({}) as never,
    draftVersion: draft,
    sessionAnalytics: true,
    analyticsReporter: { detectClient: false },
    logger: { error: log, warn: log, info: () => {}, debug: () => {} },
    ...opts.extra,
  });
  const events: SessionAnalyticsEvent[] = [];
  player.on('session_analytics', (e) => events.push(e));
  await player.load();
  await settle();
  return { player, relay, errors, warnings, events };
}

async function waitFor(cond: () => boolean, ms: number): Promise<void> {
  const end = Date.now() + ms;
  while (!cond() && Date.now() < end) await sleep(20);
}

const endedSession = (r: MetricReport): boolean => r.sets.some((s) => s.id === 'session:1' && s['ended'] === true);

/** The relay subscribes to the player's `.session/analytics`, collecting its reports. */
async function readPlayerTrack(server: MoqtConnection) {
  const reports: MetricReport[] = [];
  const objects: MoqtObject[] = [];
  const sub = await server.subscribeTrack([te.encode('.session')], te.encode('analytics'), {
    onObject: (obj) => {
      objects.push(obj);
      if (obj.kind === 'data') reports.push(JSON.parse(td.decode(obj.payload)) as MetricReport);
    },
  });
  return { reports, objects, sub };
}

describe.each([18, 22] as const)('player session analytics over the d%i loopback', (draft) => {
  it('serves its reports on .session/analytics when the relay subscribes, without a catalog request', async () => {
    const { player, relay, errors, events } = await start(draft);
    const { reports, objects } = await readPlayerTrack(relay.server);
    await waitFor(() => reports.length >= 2, 5500);

    expect(reports.length).toBeGreaterThanOrEqual(2);
    expect(Object.keys(reports[0]!.reporter)).toEqual(['id']);
    expect(reports[0]!.reporter.id).toMatch(/^[0-9a-f]{16}$/);
    expect(reports[0]!.sets.find((s) => s.type === 'session')).toMatchObject({ id: 'session:1', role: 'client' });
    expect(reports.map((r) => r.sequence)).toEqual(reports.map((_, i) => i));
    const types = reports[0]!.sets.map((s) => s.type);
    expect(types).toContain('session');
    expect(types).toContain('playback');
    expect(types).not.toContain('environment');
    const data = objects.filter((o) => o.kind === 'data');
    expect(BigInt(data[0]!.groupId)).toBe(BigInt(reports[0]!.generatedAt));
    expect(reports[1]!.generatedAt - reports[0]!.generatedAt).toBeGreaterThanOrEqual(1900);
    expect(relay.publishes).toEqual([]);
    expect(events).toContainEqual({ type: 'session_analytics', serverTrack: false });
    expect(events).toContainEqual({ type: 'session_analytics', intervalMs: 2000 });
    expect(errors).toEqual([]);
    await player.destroy();
  }, 10_000);

  it('keeps the relay\'s report about the session for the page to show', async () => {
    const { player, relay, errors } = await start(draft, { serves: true });
    expect(player.serverSessionReport).toBeNull();
    const now = Date.now();
    await relay.sendReport({
      version: 'draft-00', reporter: { id: 'r1', relay: true }, generatedAt: now, sets: [
        { type: 'session', id: 'session:1', timestamp: now, state: 'established', transportId: 'transport:1' },
        { type: 'transport', id: 'transport:1', timestamp: now, smoothedRtt: 0.031, congestionWindow: 65536 },
      ],
    });
    await waitFor(() => (player.serverSessionReport?.sets.length ?? 0) === 2, 2000);
    expect(player.serverSessionReport).toMatchObject({ reporter: { id: 'r1', relay: true }, generatedAt: now });
    expect(player.serverSessionReport!.sets.find((s) => s.type === 'transport')).toMatchObject({ smoothedRtt: 0.031, congestionWindow: 65536 });
    expect(errors).toEqual([]);
    await player.destroy();
  });

  it('follows the report request on the relay\'s own track: metric sets and interval', async () => {
    const { player, relay, errors, events } = await start(draft, { serves: true });
    await relay.sendReport({
      version: 'draft-00', reporter: { id: 'r1', relay: true }, generatedAt: Date.now(), sets: [],
      reportRequest: { metricSets: ['session', 'playback'], reportInterval: 500 },
    });
    await waitFor(() => events.some((e) => e.reportRequest), 2000);
    // A request without a collector asks for the player's reports here: the player publishes its track.
    const reports = () => relay.published.filter((o) => o.kind === 'data')
      .map((o) => JSON.parse(td.decode((o as { payload: Uint8Array }).payload)) as MetricReport);
    await waitFor(() => reports().length >= 3, 3000);
    expect(relay.publishes.map((p) => p.trackNamespace.map((f) => td.decode(f)).join('/'))).toEqual(['.session']);

    expect(events).toContainEqual({ type: 'session_analytics', serverTrack: true });
    expect(events).toContainEqual({ type: 'session_analytics', reportRequest: true, metricSets: ['session', 'playback'], intervalMs: 500 });
    expect(events).toContainEqual({ type: 'session_analytics', intervalMs: 500 });
    for (const r of reports()) expect(new Set(r.sets.map((s) => s.type))).toEqual(new Set(['session', 'playback']));
    const gaps = reports().slice(1).map((r, i) => r.generatedAt - reports()[i]!.generatedAt);
    expect(Math.max(...gaps)).toBeLessThan(900);
    expect(errors).toEqual([]);
    await player.destroy();
  });

  it('counts its PUBLISH of the track in its requests sets', async () => {
    const { player, relay } = await start(draft, { serves: true });
    await relay.sendReport({
      version: 'draft-00', reporter: { id: 'r1', relay: true }, generatedAt: Date.now(), sets: [],
      reportRequest: { metricSets: ['requests'], reportInterval: 500 },
    });
    const sets = () => relay.published.filter((o) => o.kind === 'data')
      .flatMap((o) => (JSON.parse(td.decode((o as { payload: Uint8Array }).payload)) as MetricReport).sets);
    const publish = () => sets().filter((s) => s.id === 'requests:1:publish:outgoing').at(-1);
    await waitFor(() => publish()?.['succeeded'] === 1, 3000);
    expect(publish()).toMatchObject({ count: 1, succeeded: 1, failed: 0, active: 0 });
    await player.destroy();
  });

  it('keeps reporting when the relay updates the Subscriber Priority of the player\'s track', async () => {
    const { player, relay, errors } = await start(draft, { serves: true });
    const seen: ControlMessage[] = [];
    relay.server.onMessage = (m) => seen.push(m);
    // A relay on draft 22 sets subscription parameters by REQUEST_UPDATE, as PUBLISH_OK carries none.
    relay.server.onPublish = (publish) => {
      relay.publishes.push(publish);
      publish.onObject = (obj) => { relay.published.push(obj); };
      void relay.server.acceptSubscribe(publish.requestId, publish.trackAlias)
        .then(() => relay.server.requestUpdate(publish.requestId, { subscriberPriority: varint(255n) }))
        .catch((e: Error) => errors.push(e));
    };
    await relay.sendReport({
      version: 'draft-00', reporter: { id: 'r1', relay: true }, generatedAt: Date.now(), sets: [],
      reportRequest: { metricSets: ['session'], reportInterval: 500 },
    });
    await waitFor(() => relay.published.filter((o) => o.kind === 'data').length >= 3, 3000);
    expect(relay.published.filter((o) => o.kind === 'data').length).toBeGreaterThanOrEqual(3);
    const publish = seen.find((m) => m.type === 'PUBLISH') as { parameters: Parameters } | undefined;
    expect(publish?.parameters.get(0x20n)).toEqual(draft === 22 ? [255n] : undefined);
    expect(seen.filter((m) => m.type === 'REQUEST_OK')).toHaveLength(1);
    expect(seen.some((m) => m.type === 'REQUEST_ERROR' || m.type === 'PUBLISH_DONE')).toBe(false);
    expect(errors).toEqual([]);
    await player.destroy();
  });

  it.runIf(draft === 18)('a report request leaves the catalog-requested track alone', async () => {
    const { player, relay, errors, events } = await start(draft, { serves: true, doc: catalog([ANALYTICS_ENTRY]), extra: { analytics: true } });
    await waitFor(() => relay.published.some((o) => o.kind === 'data'), 3000);
    expect(relay.publishes).toHaveLength(1);

    // A field the drafts no longer define is ignored.
    await relay.sendReport({
      version: 'draft-00', reporter: { id: 'r1', relay: true }, generatedAt: Date.now(), sets: [],
      reportRequest: { delivery: 'none', metricSets: ['session'] },
    });
    await waitFor(() => events.some((e) => e.reportRequest), 2000);
    const sent = relay.published.length;
    await waitFor(() => relay.published.length > sent, 3000);
    expect(relay.published.length).toBeGreaterThan(sent);
    expect((player as any).analytics).not.toBeNull();
    // The request asks for the player's reports here too: its own track is published beside the catalog's.
    const namespaces = relay.publishes.map((p) => p.trackNamespace.map((f) => td.decode(f)).join('/'));
    expect(namespaces.filter((ns) => ns !== '.session')).toHaveLength(1);
    expect(namespaces.filter((ns) => ns === '.session')).toHaveLength(1);
    expect(errors).toEqual([]);
    await player.destroy();
  });

  it('sends the player\'s own report request on its track, and withdraws it with an empty one', async () => {
    const { player, relay, errors } = await start(draft, { serves: true });
    player.requestServerReports({ metricSets: ['session', 'transport', 'subscription'], intervalMs: 2000 });
    await waitFor(() => relay.publishes.length === 1, 2000);
    expect(relay.publishes[0]!.trackNamespace.map((f) => td.decode(f))).toEqual(['.session']);
    const own = () => relay.published.filter((o) => o.kind === 'data').map((o) => JSON.parse(td.decode((o as { payload: Uint8Array }).payload)) as MetricReport & { reportRequest?: unknown });
    await waitFor(() => own().length >= 1, 2000);
    expect(own()[0]).toMatchObject({ sets: [], reportRequest: { metricSets: ['session', 'transport', 'subscription'], reportInterval: 2000 } });
    player.requestServerReports(null);
    await waitFor(() => own().some((r) => r.reportRequest !== undefined && Object.keys(r.reportRequest as object).length === 0), 2000);
    expect(own().at(-1)!.reportRequest).toEqual({});
    expect(errors).toEqual([]);
    await player.destroy();
  });

  it('a relay without the track: no warning, and playback goes on', async () => {
    const { player, errors, warnings, events } = await start(draft);
    await waitFor(() => events.length > 0, 2000);
    expect(events).toEqual([{ type: 'session_analytics', serverTrack: false }]);
    expect(warnings.filter((w) => /REQUEST_ERROR|session/i.test(w))).toEqual([]);
    expect(player.state).not.toBe('error');
    expect(errors).toEqual([]);
    await player.destroy();
  });

  it('ends serving when the relay unsubscribes, and on destroy', async () => {
    const { player, relay, events } = await start(draft);
    const { reports, sub } = await readPlayerTrack(relay.server);
    await waitFor(() => reports.length >= 1, 2500);
    await sub.unsubscribe();
    await waitFor(() => events.some((e) => e.intervalMs === null), 2000);
    expect(events).toContainEqual({ type: 'session_analytics', intervalMs: null });
    const n = reports.length;
    await sleep(1200);
    expect(reports.length).toBe(n);
    expect((player as any).sessionTracks.size).toBe(1);
    await player.destroy();
    expect((player as any).sessionTracks.size).toBe(0);
  });

  it('on destroy, sends one final report with every set ended before the session closes', async () => {
    const { player, relay } = await start(draft);
    const { reports } = await readPlayerTrack(relay.server);
    await waitFor(() => reports.length >= 1, 2500);
    await player.destroy();
    await waitFor(() => reports.some(endedSession), 1000);
    const finals = reports.filter(endedSession);
    expect(finals).toHaveLength(1);
    expect(reports.at(-1)).toBe(finals[0]);
    expect(finals[0]!.sets.find((s) => s.id === 'session:1')).toMatchObject({ state: 'closed' });
    expect(finals[0]!.sets.filter((s) => s.type !== 'playback' && s.type !== 'environment')
      .every((s) => s['ended'] === true)).toBe(true);
  });

  it('refuses the relay\'s SUBSCRIBE when analytics is off, and any other track', async () => {
    const off = await start(draft, { extra: { analytics: false } });
    await expect(readPlayerTrack(off.relay.server)).rejects.toThrow(/Subscribe failed/);
    expect(off.events).toEqual([]);
    await off.player.destroy();

    const on = await start(draft);
    await expect(on.relay.server.subscribeTrack([te.encode('live')], te.encode('video')))
      .rejects.toThrow(/Subscribe failed/);
    await expect(on.relay.server.subscribeTrack([te.encode('.session')], te.encode('metrics')))
      .rejects.toThrow(/Subscribe failed/);
    await on.player.destroy();
  });

  it('without sessionAnalytics the transport refuses .session/analytics as before', async () => {
    const { player, relay, events } = await start(draft, { extra: { sessionAnalytics: false } });
    await expect(readPlayerTrack(relay.server)).rejects.toThrow(/Subscribe failed/);
    expect(events).toEqual([]);
    await player.destroy();
  });
});

describe('player session analytics across a migration (d18)', () => {
  it('each relay gets the reports of its own session under one reporter ID; the old one\'s track ends', async () => {
    const relays = [0, 1].map(() => {
      const { a, b } = createLoopback({}, {});
      const server = new Connection(18, { role: 'server' });
      const relay = wireRelay(server as unknown as MoqtConnection, catalog(), false);
      void server.connect(b, {});
      return { a, relay };
    });
    const dial = relays.map((r) => r.a);
    const player = new MoqtPlayer({
      url: 'https://relay.example/moq',
      namespace: 'live/broadcast',
      createTransport: async () => dial.shift() as never,
      createConnection: () => new Connection(18) as unknown as MoqtConnection,
      draftVersion: 18,
      sessionAnalytics: true,
      analyticsReporter: { detectClient: false },
      logLevel: 'none',
    });
    await player.load();
    await settle();
    const first = await readPlayerTrack(relays[0]!.relay.server);
    await waitFor(() => first.reports.length >= 1, 3500);

    await player.migrate(new Connection(18) as unknown as MoqtConnection);
    const second = await readPlayerTrack(relays[1]!.relay.server);
    await waitFor(() => second.reports.length >= 1, 3500);
    // The old session's final report goes on its own track, not the new session's.
    await waitFor(() => first.reports.some(endedSession), 3000);
    expect(first.reports.filter(endedSession)).toHaveLength(1);
    expect(first.reports.at(-1)!.sets.find((s) => s.id === 'session:1')).toMatchObject({ state: 'closed', ended: true });
    const n = first.reports.length;
    await sleep(2200);
    expect(first.reports.length).toBe(n);
    expect(second.reports.length).toBeGreaterThanOrEqual(2);
    expect(second.reports[0]!.reporter.id).toBe(first.reports[0]!.reporter.id);
    const sessionId = (r: MetricReport) => r.sets.find((s) => s.type === 'session')?.id;
    expect(new Set(first.reports.map(sessionId))).toEqual(new Set(['session:1']));
    expect(new Set(second.reports.map(sessionId))).toEqual(new Set(['session:2']));
    expect(second.reports.flatMap((r) => r.sets).some((s) => s.id === 'session:1')).toBe(false);
    expect((player as any).sessionTracks.size).toBe(1);
    await player.destroy();
  }, 12_000);
});
