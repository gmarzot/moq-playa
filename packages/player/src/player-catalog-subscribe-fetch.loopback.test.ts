/**
 * catalogBootstrap 'subscribe' with a publisher that does not re-send its
 * catalog: when nothing arrives shortly after a SUBSCRIBE_OK naming a Largest
 * Location, the player fetches that group once. A refused FETCH leaves the wait
 * on the subscription as it was. Real MoqtPlayer over the in-memory draft-18
 * loopback (publisher-side fetch serving is draft-18 only in the testkit).
 */

import { describe, it, expect } from 'vitest';
import { connectedPair } from '../../webtransport/src/testkit/pair.js';
import { MoqtPlayer } from './player.js';
import type { MoqtConnection } from '@openmoq/webtransport';
import { varint } from '@openmoq/transport';

const enc = (o: unknown) => new TextEncoder().encode(JSON.stringify(o));
const td = new TextDecoder();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** Past the player's wait before fetching (1.5 s). */
const PAST_WAIT_MS = 1_900;

const track = (name: string, role: 'video' | 'audio') => ({
    name, packaging: 'loc', renderGroup: 1, isLive: true, role,
    ...(role === 'video' ? { codec: 'av01.0.08M.10', width: 1280, height: 720, bitrate: 1_000_000 }
        : { codec: 'opus', samplerate: 48000, channelConfig: '2', bitrate: 32_000 }),
});
const CATALOG = { version: 'draft-02', tracks: [track('video', 'video')] };
const ADD_AUDIO = { deltaUpdate: [{ op: 'add', tracks: [track('audio', 'audio')] }] };
const ADD_CAPTIONS = { deltaUpdate: [{ op: 'add', tracks: [{ name: 'captions', packaging: 'loc', renderGroup: 1, isLive: true, role: 'caption', codec: 'wvtt' }] }] };

interface Server {
    conn: MoqtConnection;
    catalogAlias: bigint;
    fetches: Array<{ requestId: bigint; fetchType: number; startGroup?: bigint; endObject?: bigint }>;
}

function wireServer(server: MoqtConnection, opts: { largest?: boolean; refuseFetch?: boolean; sendOnSubscribe?: boolean; deltaInGroup?: boolean }): Server {
    const lastObject = opts.deltaInGroup ? 1n : 0n;
    const state: Server = { conn: server, catalogAlias: 40n, fetches: [] };
    let nextAlias = 41n;
    server.onSubscribe = (requestId, _ns, trackName) => {
        const name = td.decode(trackName);
        void (async () => {
            if (name !== 'catalog') {
                await server.acceptSubscribe(requestId, nextAlias++);
                return;
            }
            await server.acceptSubscribe(requestId, state.catalogAlias, opts.largest === false ? {} : {
                parameters: new Map([[0x09n, [{ group: 5n, object: lastObject }]]]) as never,
            });
            if (opts.sendOnSubscribe) await sendLive(state, 6n, CATALOG);
        })();
    };
    server.onFetch = (requestId, fetch) => {
        const f = fetch.fetch;
        state.fetches.push({ requestId, fetchType: f.fetchType,
            ...(f.fetchType === 0x1 ? { startGroup: f.startLocation.group, endObject: f.endLocation.object } : {}) });
        void (async () => {
            if (opts.refuseFetch) {
                await server.rejectFetch(requestId, 0x10n, 'not served');
                return;
            }
            await server.acceptFetch(requestId, { endLocation: { group: 5n, object: lastObject + 1n } });
            const sid = await server.openFetchStream(requestId);
            await server.sendFetchObject(sid, { groupId: 5n, subgroupId: 0n, objectId: 0n, publisherPriority: 5, payload: enc(CATALOG) });
            if (opts.deltaInGroup) {
                await server.sendFetchObject(sid, { groupId: 5n, subgroupId: 0n, objectId: 1n, publisherPriority: 5, payload: enc(ADD_AUDIO) });
            }
            await server.closeFetchStream(sid);
        })();
    };
    return state;
}

async function sendLive(state: Server, group: bigint, catalog: unknown): Promise<void> {
    const gid = await state.conn.openSubgroup(varint(state.catalogAlias), varint(group), varint(0n),
        { endOfGroup: true, publisherPriority: 64 });
    await state.conn.sendObject(gid, varint(0n), enc(catalog));
    await state.conn.closeSubgroup(gid);
}

async function startPlayer(client: unknown) {
    const player = new MoqtPlayer({
        url: 'https://unused.example/moq',
        namespace: 'live/broadcast',
        connection: client as MoqtConnection,
        createTransport: async () => ({}) as never,
        draftVersion: 18,
        catalogBootstrap: 'subscribe',
    });
    const received: string[][] = [];
    const updated: string[][] = [];
    const fatal: unknown[] = [];
    player.on('catalog_received', (e) => received.push(e.catalog.tracks.map((t) => t.name)));
    player.on('catalog_updated', (e) => updated.push(e.catalog.tracks.map((t) => t.name)));
    player.on('error', (e) => { if (e.error.severity === 'fatal') fatal.push(e.error); });
    await player.load();
    return { player, received, updated, fatal };
}

describe("catalogBootstrap 'subscribe': fetch when the catalog is not re-sent", () => {
    it('fetches the Largest group once, and later objects on the subscription apply on top', async () => {
        const { client, server, errors } = await connectedPair(18);
        const state = wireServer(server as unknown as MoqtConnection, {});
        const { player, received, updated, fatal } = await startPlayer(client);

        await sleep(300);
        expect(state.fetches).toEqual([]);
        expect(received).toEqual([]);

        await sleep(PAST_WAIT_MS);
        expect(state.fetches).toEqual([{ requestId: state.fetches[0]!.requestId, fetchType: 0x1, startGroup: 5n, endObject: 0n }]);
        expect(received).toEqual([['video']]);

        // A delta needs the fetched catalog as its base.
        await sendLive(state, 6n, ADD_AUDIO);
        await sleep(50);
        expect(updated).toEqual([['video', 'audio']]);
        expect(fatal).toEqual([]);
        expect(errors).toEqual([]);
        await player.destroy();
    });

    it('applies every object of the fetched group up to the Largest Location', async () => {
        const { client, server, errors } = await connectedPair(18);
        const state = wireServer(server as unknown as MoqtConnection, { deltaInGroup: true });
        const { player, received, updated, fatal } = await startPlayer(client);

        await sleep(PAST_WAIT_MS);
        expect(state.fetches.map((f) => f.endObject)).toEqual([1n]);
        expect(received).toEqual([['video', 'audio']]);

        await sendLive(state, 6n, ADD_CAPTIONS);
        await sleep(50);
        expect(updated).toEqual([['video', 'audio', 'captions']]);
        expect(fatal).toEqual([]);
        expect(errors).toEqual([]);
        await player.destroy();
    });

    it('a refused FETCH keeps waiting, and the catalog that arrives on the subscription applies', async () => {
        const { client, server, errors } = await connectedPair(18);
        const state = wireServer(server as unknown as MoqtConnection, { refuseFetch: true });
        const { player, received, fatal } = await startPlayer(client);

        await sleep(PAST_WAIT_MS);
        expect(state.fetches).toHaveLength(1);
        expect(received).toEqual([]);

        await sendLive(state, 6n, CATALOG);
        await sleep(50);
        expect(received).toEqual([['video']]);
        expect(fatal).toEqual([]);
        expect(errors).toEqual([]);
        await player.destroy();
    });

    it('sends no FETCH when the catalog arrives on the subscription first', async () => {
        const { client, server, errors } = await connectedPair(18);
        const state = wireServer(server as unknown as MoqtConnection, { sendOnSubscribe: true });
        const { player, received, fatal } = await startPlayer(client);

        await sleep(PAST_WAIT_MS);
        expect(received).toEqual([['video']]);
        expect(state.fetches).toEqual([]);
        expect(fatal).toEqual([]);
        expect(errors).toEqual([]);
        await player.destroy();
    });

    it('sends no FETCH when SUBSCRIBE_OK names no Largest Location', async () => {
        const { client, server, errors } = await connectedPair(18);
        const state = wireServer(server as unknown as MoqtConnection, { largest: false });
        const { player, received } = await startPlayer(client);

        await sleep(PAST_WAIT_MS);
        expect(state.fetches).toEqual([]);
        expect(received).toEqual([]);
        expect(errors).toEqual([]);
        await player.destroy();
    });
});
