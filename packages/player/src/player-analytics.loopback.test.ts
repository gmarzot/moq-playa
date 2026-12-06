/**
 * A REAL MoqtPlayer over the in-memory draft-18 loopback publishes Metric Reports on the
 * analytics track its catalog requests (draft-marzot-moq-analytics, reverse-path delivery).
 */
import { describe, it, expect } from 'vitest';
import { connectedPair } from '../../webtransport/src/testkit/pair.js';
import { createLoopback } from '../../webtransport/src/testkit/loopback.js';
import { MoqtConnection as Connection } from '../../webtransport/src/adapter.js';
import { MoqtPlayer } from './player.js';
import type { MoqtConnection, IncomingPublish } from '@openmoq/webtransport';
import { ForwardState } from '@openmoq/transport';
import type { MoqtObject } from '@openmoq/transport';
import type { MetricReport } from './analytics/index.js';

const enc = (o: unknown) => new TextEncoder().encode(JSON.stringify(o));
const td = new TextDecoder();
const flush = () => new Promise((r) => setTimeout(r, 0));
const settle = async (n = 8) => { for (let i = 0; i < n; i++) await flush(); };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const ANALYTICS_ENTRY = {
    namespace: 'live/broadcast/analytics/%reporterId%', name: 'qoe', packaging: 'moqanalytics', isLive: true,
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

async function startPlayer(doc: unknown, analytics?: boolean, pausePublish = false) {
    const { client, server, errors } = await connectedPair(18);
    const received = wireServer(server as unknown as MoqtConnection, doc, { pausePublish });
    const player = new MoqtPlayer({
        url: 'https://unused.example/moq',
        namespace: 'live/broadcast',
        connection: client as unknown as MoqtConnection,
        createTransport: async () => ({}) as never,
        draftVersion: 18,
        ...(analytics !== undefined ? { analytics } : {}),
    });
    await player.load();
    await settle();
    return { player, received, errors, server: server as unknown as MoqtConnection };
}

async function waitFor(cond: () => boolean, ms: number): Promise<void> {
    const end = Date.now() + ms;
    while (!cond() && Date.now() < end) await sleep(20);
}

describe('player analytics over the d18 loopback', () => {
    it('publishes the requested metric sets on the catalog\'s analytics track', async () => {
        const { player, received, errors } = await startPlayer(catalog([ANALYTICS_ENTRY]));
        await waitFor(() => received.objects.filter((o) => o.kind === 'data').length >= 2, 3000);

        expect(received.publishes).toHaveLength(1);
        const ns = received.publishes[0]!.trackNamespace.map((p) => td.decode(p));
        expect(ns.slice(0, 3)).toEqual(['live', 'broadcast', 'analytics']);
        expect(ns[3]).toMatch(/^[0-9a-f]{16}$/);
        expect(td.decode(received.publishes[0]!.trackName)).toBe('qoe');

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
        expect(errors).toEqual([]);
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
            expect(td.decode(collector.publishes[0]!.trackName)).toBe('qoe');
            const report = JSON.parse(td.decode((collector.objects.find((o) => o.kind === 'data') as { payload: Uint8Array }).payload)) as MetricReport;
            expect(report.reporter.role).toBe('subscriber');
            expect(media.publishes).toEqual([]);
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
