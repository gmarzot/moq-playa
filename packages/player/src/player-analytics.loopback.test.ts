/**
 * A REAL MoqtPlayer over the in-memory draft-18 loopback publishes Metric Reports on the
 * analytics track its catalog requests (draft-marzot-moq-analytics, reverse-path delivery).
 */
import { describe, it, expect } from 'vitest';
import { connectedPair } from '../../webtransport/src/testkit/pair.js';
import { createLoopback } from '../../webtransport/src/testkit/loopback.js';
import { MoqtConnection as Connection } from '../../webtransport/src/adapter.js';
import { MoqtPlayer } from './player.js';
import type { MoqtPlayerConfig } from './config.js';
import type { MoqtConnection, IncomingPublish } from '@openmoq/webtransport';
import { ForwardState } from '@openmoq/transport';
import { SESSION_UID_BYTES_OPTION, SESSION_UID_OPTION } from '../../transport/src/control/parameters.js';
import type { MoqtObject } from '@openmoq/transport';
import type { MetricReport, MetricSet } from './analytics/index.js';

const enc = (o: unknown) => new TextEncoder().encode(JSON.stringify(o));
const td = new TextDecoder();
const flush = () => new Promise((r) => setTimeout(r, 0));
const settle = async (n = 8) => { for (let i = 0; i < n; i++) await flush(); };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const ANALYTICS_ENTRY = {
    namespace: 'live/broadcast/analytics/%reporterId%', name: 'analytics', packaging: 'moqanalytics', isLive: true,
    role: 'metrics', mimeType: 'application/moq-analytics+json',
    metricSets: ['session', 'transport', 'inbound-track', 'playback'], reportInterval: 500,
};
const catalog = (publishTracks?: unknown[]) => ({
    version: 'draft-02',
    tracks: [{ name: 'video', packaging: 'loc', renderGroup: 1, isLive: true, role: 'video',
        codec: 'av01.0.08M.10', width: 1920, height: 1080, bitrate: 1_500_000 }],
    ...(publishTracks ? { publishTracks } : {}),
});

interface Received { publishes: IncomingPublish[]; objects: MoqtObject[] }

/** The server publishes the catalog and accepts any PUBLISH, recording its objects. */
function wireServer(server: MoqtConnection, doc: unknown, opts: { pausePublish?: boolean } = {}): Received {
    const received: Received = { publishes: [], objects: [] };
    let nextAlias = 41n;
    server.onSubscribe = (requestId, _ns, trackName) => {
        void (async () => {
            if (td.decode(trackName) === 'catalog') {
                await server.acceptSubscribe(requestId, 40n, {
                    parameters: new Map([[0x09n, [{ group: 5n, object: 0n }]]]) as never,
                });
            } else {
                await server.acceptSubscribe(requestId, nextAlias++);
            }
        })();
    };
    server.onFetch = (requestId) => {
        void (async () => {
            const range = server.resolveJoiningFetch(requestId);
            await server.acceptFetch(requestId, { endLocation: range.endLocation });
            const sid = await server.openFetchStream(requestId);
            await server.sendFetchObject(sid, { groupId: 5n, subgroupId: 0n, objectId: 0n, publisherPriority: 5, payload: enc(doc) });
            await server.closeFetchStream(sid);
        })();
    };
    server.onPublish = (publish) => {
        received.publishes.push(publish);
        publish.onObject = (obj) => { received.objects.push(obj); };
        void server.acceptSubscribe(publish.requestId, publish.trackAlias,
            opts.pausePublish ? { parameters: new Map([[0x10n, [0n]]]) as never } : undefined);
    };
    return received;
}

async function startPlayer(doc: unknown, analytics?: boolean, pausePublish = false, extra: Partial<MoqtPlayerConfig> = {}) {
    const { client, server, errors } = await connectedPair(18);
    const received = wireServer(server as unknown as MoqtConnection, doc, { pausePublish });
    const player = new MoqtPlayer({
        url: 'https://unused.example/moq',
        namespace: 'live/broadcast',
        connection: client as unknown as MoqtConnection,
        createTransport: async () => ({}) as never,
        draftVersion: 18,
        ...(analytics !== undefined ? { analytics } : {}),
        ...extra,
    });
    await player.load();
    await settle();
    return { player, received, errors, server: server as unknown as MoqtConnection };
}

async function waitFor(cond: () => boolean, ms: number): Promise<void> {
    const end = Date.now() + ms;
    while (!cond() && Date.now() < end) await sleep(20);
}

const playbackSets = (objects: MoqtObject[]): MetricSet[] => objects
    .filter((o) => o.kind === 'data')
    .map((o) => JSON.parse(td.decode((o as { payload: Uint8Array }).payload)) as MetricReport)
    .flatMap((r) => r.sets.filter((s) => s.type === 'playback'));

/** WebCodecs-path factories; the renderer reports `queuedAheadMs` only when given one. */
const locPath = (queuedAheadMs?: () => number | null): Partial<MoqtPlayerConfig> => ({
    createVideoDecoder: () => ({
        configure: () => {}, decode: () => {}, flush: async () => {}, reset: () => {},
        queueDepth: 0, onFrame: null, onError: null, destroy: () => {},
    }) as never,
    createRenderer: () => {
        const renderer = {
            enqueue: () => {}, flush: () => {}, destroy: () => {},
            onFirstFrame: null, onFrameRendered: null, onStall: null,
        };
        if (queuedAheadMs) Object.defineProperty(renderer, 'queuedAheadMs', { get: queuedAheadMs });
        return renderer as never;
    },
});

const reportsOf = (objects: MoqtObject[]): MetricReport[] => objects.filter((o) => o.kind === 'data')
    .map((o) => JSON.parse(td.decode((o as { payload: Uint8Array }).payload)) as MetricReport);
const sessionUids = (objects: MoqtObject[]): unknown[] => reportsOf(objects)
    .map((r) => r.sets.find((s) => s.type === 'session')?.['sessionUid']);

/** A relay endpoint whose SETUP carries SESSION_UID with every byte `fill`: 8 as an integer, else 16 bytes. */
function relayEndpoint(fill: number, doc: unknown, integer = false) {
    const { a, b } = createLoopback({}, {});
    const server = new Connection(18, { role: 'server' });
    const gate = (server.session as unknown as { setupGate: { createSetup18(o: unknown): { setupOptions: Map<bigint, unknown[]> } } }).setupGate;
    const createSetup18 = gate.createSetup18.bind(gate);
    gate.createSetup18 = (o) => {
        const setup = createSetup18(o);
        if (integer) setup.setupOptions.set(SESSION_UID_OPTION, [BigInt(`0x${fill.toString(16).repeat(8)}`)]);
        else setup.setupOptions.set(SESSION_UID_BYTES_OPTION, [new Uint8Array(16).fill(fill)]);
        return setup;
    };
    const received = wireServer(server as unknown as MoqtConnection, doc);
    void server.connect(b, {});
    return { a, received };
}

describe('player analytics over the d18 loopback', () => {
    it('publishes the requested metric sets on the catalog\'s analytics track', async () => {
        const { player, received, errors } = await startPlayer(catalog([ANALYTICS_ENTRY]));
        await waitFor(() => received.objects.filter((o) => o.kind === 'data').length >= 2, 3000);

        expect(received.publishes).toHaveLength(1);
        const ns = received.publishes[0]!.trackNamespace.map((p) => td.decode(p));
        expect(ns.slice(0, 3)).toEqual(['live', 'broadcast', 'analytics']);
        expect(ns[3]).toMatch(/^[0-9a-f]{16}$/);
        expect(td.decode(received.publishes[0]!.trackName)).toBe('analytics');

        const data = received.objects.filter((o) => o.kind === 'data');
        expect(data.length).toBeGreaterThanOrEqual(2);
        const reports = data.map((o) => JSON.parse(td.decode((o as { payload: Uint8Array }).payload)) as MetricReport);
        expect(reports[0]!.version).toBe('draft-00');
        expect(reports[0]!.reporter).toEqual({ id: ns[3], role: 'subscriber' });
        expect(reports.map((r) => r.sequence)).toEqual(reports.map((_, i) => i));
        const groups = data.map((o) => BigInt(o.groupId));
        expect(groups.every((g, i) => i === 0 || g > groups[i - 1]!)).toBe(true);
        expect(groups[0]).toBe(BigInt(reports[0]!.generatedAt));
        const types = reports[0]!.sets.map((s) => s.type);
        expect(types).toContain('session');
        expect(types).toContain('playback');
        expect(types.every((t) => ANALYTICS_ENTRY.metricSets.includes(t))).toBe(true);
        expect(reports[0]!.sets.find((s) => s.type === 'session')).toMatchObject({ version: 'draft-18', state: 'established' });
        expect(sessionUids(received.objects)[0]).toBeUndefined();
        // The loopback has no transport stats, so nothing to refer to.
        expect(types).not.toContain('transport');
        expect(reports[0]!.sets.find((s) => s.type === 'session')).not.toHaveProperty('transportId');
        expect(errors).toEqual([]);
        await player.destroy();
    });

    it('reports each session\'s ID from the relay, across a migration and never in the log', async () => {
        const relays = [relayEndpoint(0xa1, catalog([ANALYTICS_ENTRY]), true), relayEndpoint(0xb2, catalog([ANALYTICS_ENTRY]))];
        const dial = relays.map((r) => r.a);
        const lines: string[] = [];
        const log = (msg: string, ...args: unknown[]) => { lines.push([msg, ...args.map((v) => (v instanceof Uint8Array ? `${v}` : String(v)))].join(' ')); };
        const player = new MoqtPlayer({
            url: 'https://relay.example/moq',
            namespace: 'live/broadcast',
            createTransport: async () => dial.shift() as never,
            createConnection: () => new Connection(18) as unknown as MoqtConnection,
            draftVersion: 18,
            logLevel: 'debug',
            logger: { error: log, warn: log, info: log, debug: log },
        });
        await player.load();
        await waitFor(() => sessionUids(relays[0]!.received.objects).length >= 1, 3000);
        await player.migrate(new Connection(18) as unknown as MoqtConnection);
        await waitFor(() => sessionUids(relays[1]!.received.objects).length >= 1, 3000);
        expect(new Set(sessionUids(relays[0]!.received.objects))).toEqual(new Set(['a1'.repeat(8)]));
        expect(new Set(sessionUids(relays[1]!.received.objects))).toEqual(new Set(['b2'.repeat(16)]));
        expect(lines.length).toBeGreaterThan(0);
        const decimal = BigInt(`0x${'a1'.repeat(8)}`).toString();
        expect(lines.filter((l) => /(a1){4}|(b2){4}|(161,){4}|(178,){4}/i.test(l) || l.includes(decimal))).toEqual([]);
        await player.destroy();
    });

    it('holds reports while the track is at Forward State 0 and sends once it is resumed', async () => {
        const { player, received, errors, server } = await startPlayer(catalog([ANALYTICS_ENTRY]), undefined, true);
        await waitFor(() => received.publishes.length === 1, 2000);
        await sleep(700);
        expect(received.objects.filter((o) => o.kind === 'data')).toEqual([]);
        await server.requestUpdate(received.publishes[0]!.requestId, { forward: ForwardState.ACTIVE });
        await waitFor(() => received.objects.some((o) => o.kind === 'data'), 2000);
        expect(received.objects.filter((o) => o.kind === 'data').length).toBeGreaterThan(0);
        expect(errors).toEqual([]);
        await player.destroy();
    });

    it('reports the LOC render queue as bufferLevel and the host\'s live latency', async () => {
        let queuedMs: number | null = 250;
        let latencyMs: number | null = 1234;
        const { player, received, errors } = await startPlayer(catalog([ANALYTICS_ENTRY]), undefined, false, {
            ...locPath(() => queuedMs),
            analyticsLiveLatencyMs: () => latencyMs,
        });
        await waitFor(() => playbackSets(received.objects).length >= 1, 3000);
        expect(playbackSets(received.objects)[0]).toMatchObject({ bufferLevel: 0.25, liveLatency: 1.234 });

        queuedMs = null;
        latencyMs = null;
        const seen = playbackSets(received.objects).length;
        await waitFor(() => playbackSets(received.objects).length > seen, 3000);
        const later = playbackSets(received.objects).at(-1)!;
        expect(later.bufferLevel).toBe(0);
        expect(later).not.toHaveProperty('liveLatency');
        expect(errors).toEqual([]);
        await player.destroy();
    });

    it('leaves bufferLevel and liveLatency out when nothing measures them', async () => {
        const { player, received, errors } = await startPlayer(catalog([ANALYTICS_ENTRY]), undefined, false, {
            ...locPath(),
            analyticsLiveLatencyMs: () => { throw new Error('no clock'); },
        });
        await waitFor(() => playbackSets(received.objects).length >= 2, 3000);
        expect(playbackSets(received.objects).length).toBeGreaterThanOrEqual(2);
        for (const set of playbackSets(received.objects)) {
            expect(set).not.toHaveProperty('bufferLevel');
            expect(set).not.toHaveProperty('liveLatency');
        }
        expect(errors).toEqual([]);
        await player.destroy();
    });

    it('reports the application\'s userId, client and location, and only id and role without them', async () => {
        const reports = (objects: MoqtObject[]) => objects.filter((o) => o.kind === 'data')
            .map((o) => JSON.parse(td.decode((o as { payload: Uint8Array }).payload)) as MetricReport);
        const withInfo = await startPlayer(catalog([ANALYTICS_ENTRY]), undefined, false, {
            analyticsReporter: {
                userId: 'u-1', detectClient: false, client: { appName: 'Test App', appVersion: '1.2.3' },
                location: { country: 'US', region: 'US-AZ' },
            },
        });
        await waitFor(() => reports(withInfo.received.objects).length >= 1, 3000);
        expect(reports(withInfo.received.objects)[0]!.reporter).toMatchObject({
            role: 'subscriber', userId: 'u-1', client: { appName: 'Test App', appVersion: '1.2.3' },
            location: { country: 'US', region: 'US-AZ' },
        });
        await withInfo.player.destroy();

        const without = await startPlayer(catalog([ANALYTICS_ENTRY]), undefined, false, { analyticsReporter: { detectClient: false } });
        await waitFor(() => reports(without.received.objects).length >= 1, 3000);
        expect(Object.keys(reports(without.received.objects)[0]!.reporter).sort()).toEqual(['id', 'role']);
        await without.player.destroy();
    });

    it('leaves the pause counters out before the first frame', async () => {
        const { player, received, errors } = await startPlayer(catalog([ANALYTICS_ENTRY]), undefined, false, locPath());
        player.play();
        player.pause();
        await waitFor(() => playbackSets(received.objects).length >= 1, 3000);
        const set = playbackSets(received.objects).at(-1)!;
        expect(set.state).toBe('paused');
        expect(set).not.toHaveProperty('pauseCount');
        expect(set).not.toHaveProperty('totalPauseTime');
        expect(errors).toEqual([]);
        await player.destroy();
    });

    it.each([
        ['the catalog asks for it', [...ANALYTICS_ENTRY.metricSets, 'environment'], true],
        ['the catalog names other sets', ANALYTICS_ENTRY.metricSets, false],
        ['the catalog names no sets', undefined, false],
    ])('environment set when %s: %s -> %s', async (_name, metricSets, expected) => {
        const { metricSets: _default, ...entry } = ANALYTICS_ENTRY;
        const { player, received, errors } = await startPlayer(catalog([{ ...entry, ...(metricSets ? { metricSets } : {}) }]));
        await waitFor(() => reportsOf(received.objects).length >= 1, 3000);
        expect(reportsOf(received.objects)[0]!.sets.some((s) => s.type === 'environment')).toBe(expected);
        expect(errors).toEqual([]);
        await player.destroy();
    });

    it('publishes nothing when analytics is off', async () => {
        const { player, received } = await startPlayer(catalog([ANALYTICS_ENTRY]), false);
        await sleep(700);
        expect(received.publishes).toEqual([]);
        await player.destroy();
    });

    it('publishes nothing when the catalog requests no analytics', async () => {
        const { player, received } = await startPlayer(catalog());
        await sleep(700);
        expect(received.publishes).toEqual([]);
        await player.destroy();
    });

    describe('to a collector the catalog names', () => {
        /** A collector endpoint the player dials through createTransport. */
        function collectorEndpoint() {
            const { a, b } = createLoopback({}, {});
            const server = new Connection(18, { role: 'server' });
            const publishes: IncomingPublish[] = [];
            const objects: MoqtObject[] = [];
            server.onPublish = (publish) => {
                publishes.push(publish);
                publish.onObject = (obj) => { objects.push(obj); };
                void server.acceptSubscribe(publish.requestId, publish.trackAlias);
            };
            const serving = server.connect(b, {});
            return { a, server, serving, publishes, objects };
        }

        async function startWithCollector(uri: string) {
            const collector = collectorEndpoint();
            const dialed: string[] = [];
            const { client, server } = await connectedPair(18);
            const media = wireServer(server as unknown as MoqtConnection,
                catalog([{ ...ANALYTICS_ENTRY, connectionURI: uri, authInfo: { cat: 'hex:0102' } }]));
            const player = new MoqtPlayer({
                url: 'https://relay.example/moq',
                namespace: 'live/broadcast',
                connection: client as unknown as MoqtConnection,
                createTransport: async (u: string) => { dialed.push(u); return collector.a as never; },
                createConnection: () => new Connection(18) as unknown as MoqtConnection,
                draftVersion: 18,
            });
            await player.load();
            await settle();
            return { player, media, collector, dialed };
        }

        it('reports on its own session to a collector on the relay host, not on the media session', async () => {
            const { player, media, collector, dialed } = await startWithCollector('https://relay.example:4444/collect');
            await waitFor(() => collector.objects.some((o) => o.kind === 'data'), 3000);
            expect(dialed).toEqual(['https://relay.example:4444/collect']);
            expect(collector.publishes).toHaveLength(1);
            expect(td.decode(collector.publishes[0]!.trackName)).toBe('analytics');
            const report = JSON.parse(td.decode((collector.objects.find((o) => o.kind === 'data') as { payload: Uint8Array }).payload)) as MetricReport;
            expect(report.reporter.role).toBe('subscriber');
            expect(media.publishes).toEqual([]);
            await player.destroy();
        });

        it('reports the media session\'s ID to a collector, not the collector session\'s', async () => {
            const uri = 'https://relay.example:4444/collect';
            const media = relayEndpoint(0xa1, catalog([{ ...ANALYTICS_ENTRY, connectionURI: uri }]));
            const collector = relayEndpoint(0xcc, catalog());
            const player = new MoqtPlayer({
                url: 'https://relay.example/moq',
                namespace: 'live/broadcast',
                createTransport: async (u: string) => (u === uri ? collector.a : media.a) as never,
                createConnection: () => new Connection(18) as unknown as MoqtConnection,
                draftVersion: 18,
            });
            await player.load();
            await waitFor(() => sessionUids(collector.received.objects).length >= 1, 3000);
            expect(sessionUids(collector.received.objects)[0]).toBe('a1'.repeat(16));
            await player.destroy();
        });

        it('does not dial a collector on another host by default', async () => {
            const { player, media, collector, dialed } = await startWithCollector('https://elsewhere.example/collect');
            await sleep(700);
            expect(dialed).toEqual([]);
            expect(collector.publishes).toEqual([]);
            expect(media.publishes).toEqual([]);
            await player.destroy();
        });
    });
});
