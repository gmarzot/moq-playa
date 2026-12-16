/** A GOAWAY hands playback to the next relay without a gap: the draining session plays on until the new one delivers. */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { MoqtPlayer } from './player.js';
import type { MoqtConnection } from '@openmoq/webtransport';
import type { ControlMessage, MoqtObject } from '@openmoq/transport';
import { varint } from '@openmoq/transport';

const A = 'https://a.example.com/moq';
const B = 'https://b.example.com/moq';
const VIDEO = { name: 'video', packaging: 'loc', isLive: true, role: 'video', codec: 'avc1.64001f', width: 1280, height: 720, bitrate: 2_000_000 };
const AUDIO = { name: 'audio', packaging: 'loc', isLive: true, role: 'audio', codec: 'opus', samplerate: 48000, channelConfig: '2', bitrate: 64_000 };
const name = (c: unknown[]): string => new TextDecoder().decode(c[1] as Uint8Array);
const tick = (ms = 0) => vi.advanceTimersByTimeAsync(ms);

function relay() {
  let next = 1n;
  const a: any = {
    draftVersion: 18, session: { state: 'established', close: vi.fn(() => []) },
    connect: vi.fn(async () => {}),
    subscribe: vi.fn(async (_ns: unknown, _n: unknown, o?: { onRequestId?: (id: bigint) => void }) => {
      const id = varint(next++); o?.onRequestId?.(BigInt(id)); return id;
    }),
    joiningFetch: vi.fn(async () => varint(next++)), fetch: vi.fn(async () => varint(next++)), fetchCancel: vi.fn(async () => {}),
    requestUpdate: vi.fn(async () => varint(next++)), unsubscribe: vi.fn(async () => {}),
    subscribeNamespace: vi.fn(async () => varint(next++)), cancelNamespace: vi.fn(async () => {}),
    getTransportStats: vi.fn(async () => null), close: vi.fn(async () => {}),
  };
  const idOf = async (track: string): Promise<bigint> => {
    const calls = a.subscribe.mock.calls as unknown[][];
    for (let i = calls.length - 1; i >= 0; i--) if (name(calls[i]!) === track) return BigInt(await a.subscribe.mock.results[i].value);
    throw new Error(`no SUBSCRIBE for ${track}: ${calls.map(name).join()}`);
  };
  a.ok = async (track: string, alias: bigint) => {
    a.onMessage({ type: 'SUBSCRIBE_OK', requestId: await idOf(track), trackAlias: alias, parameters: new Map(), trackExtensions: new Map() } as unknown as ControlMessage);
  };
  a.object = (alias: bigint, group: bigint, objectId = 0n, payload: Uint8Array = Uint8Array.of(0, 0, 0, 2, 0x65, 0x88)) => {
    a.onObject(1000n + group * 10n + alias, {
      kind: 'data', trackAlias: varint(alias), groupId: varint(group), subgroupId: varint(0n), objectId: varint(objectId), payload, publisherPriority: 128,
    } as unknown as MoqtObject);
  };
  a.catalog = async (tracks: object[] = [VIDEO, AUDIO]) => {
    await a.ok('catalog', 1n);
    a.object(1n, 0n, 0n, new TextEncoder().encode(JSON.stringify({ version: 1, tracks })));
    await tick(5);
  };
  a.filterOf = (track: string) => (a.subscribe.mock.calls as any[][]).findLast((c) => name(c) === track)?.[2]?.subscriptionFilter?.type;
  return a;
}

async function playing() {
  const relays = [relay(), relay(), relay()];
  const urls: string[] = [];
  let made = 0;
  const player = new MoqtPlayer({
    url: A, namespace: 'live/x', catalogBootstrap: 'subscribe',
    createConnection: () => relays[made++]! as unknown as MoqtConnection,
    createTransport: async (url: string) => { urls.push(url); return {} as any; },
    createVideoDecoder: () => ({ configure: vi.fn(), decode: vi.fn(), flush: vi.fn(async () => {}), reset: vi.fn(), destroy: vi.fn(), queueDepth: 0 }) as never,
    createAudioDecoder: () => ({ configure: vi.fn(), decode: vi.fn(), flush: vi.fn(async () => {}), reset: vi.fn(), destroy: vi.fn(), queueDepth: 0 }) as never,
    createRenderer: () => ({ enqueue: vi.fn(), flush: vi.fn(), destroy: vi.fn() }) as never,
  });
  const got: string[] = [];
  player.on('media_object', (o) => { got.push(`${o.trackName} ${o.groupId}/${o.objectId}`); });
  const [a, b, c] = relays as [any, any, any];
  await player.load();
  await a.catalog();
  player.play();
  await a.ok('video', 10n);
  await a.ok('audio', 11n);
  a.object(10n, 7n);
  a.object(11n, 70n);
  const reset = vi.spyOn((player as any).videoPipeline, 'reset');
  const goaway = async (uri = B) => { a.onGoawayNotice({ scope: 'session', newSessionUri: uri }); await tick(5); };
  return { player, a, b, c, got, urls, reset, goaway };
}

beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'performance', 'Date'] }); });
afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

describe('GOAWAY handover', () => {
  it('plays every group once across the change, then leaves the old relay', async () => {
    const t = await playing();
    await t.goaway();
    expect(t.urls).toEqual([A, B]);
    expect(t.a.unsubscribe).not.toHaveBeenCalled();
    t.a.object(10n, 7n, 1n);
    await t.b.catalog();
    expect([t.b.filterOf('video'), t.b.filterOf('audio')]).toEqual(['NextGroupStart', 'NextGroupStart']);
    t.a.object(10n, 8n);
    // The new relay reuses the old one's aliases for other tracks.
    await t.b.ok('video', 11n);
    await t.b.ok('audio', 10n);
    t.b.object(11n, 8n);
    t.a.object(10n, 8n, 1n);
    t.b.object(11n, 9n);
    t.a.object(10n, 9n);
    t.a.object(11n, 71n);
    expect(t.a.close).not.toHaveBeenCalled();
    t.b.object(10n, 72n);
    t.a.object(11n, 72n);
    await tick();
    expect(t.got).toEqual(['video 7/0', 'audio 70/0', 'video 7/1', 'video 8/0', 'video 8/1', 'video 9/0', 'audio 71/0', 'audio 72/0']);
    expect(t.reset).not.toHaveBeenCalled();
    expect(t.a.unsubscribe).toHaveBeenCalledTimes(2);
    expect(t.a.close).toHaveBeenCalledTimes(1);
    await t.player.destroy();
  });

  it('leaves the old relay 1 s after the change when it sends nothing more', async () => {
    const t = await playing();
    await t.goaway();
    await t.b.catalog();
    await t.b.ok('video', 20n);
    await t.b.ok('audio', 21n);
    t.b.object(20n, 8n);
    t.b.object(21n, 71n);
    await tick(900);
    expect(t.a.close).not.toHaveBeenCalled();
    await tick(200);
    expect(t.a.close).toHaveBeenCalledTimes(1);
    await t.player.destroy();
  });

  it('starts over when the new relay numbers groups differently', async () => {
    const t = await playing();
    await t.goaway();
    await t.b.catalog();
    await t.b.ok('video', 20n);
    t.b.object(20n, 900n);
    t.a.object(10n, 8n);
    expect(t.reset).toHaveBeenCalledTimes(1);
    expect(t.got.slice(2)).toEqual(['video 900/0']);
    await t.player.destroy();
  });

  it('goes on from the new relay when the old one closes first', async () => {
    const t = await playing();
    await t.goaway();
    await t.b.catalog();
    await t.b.ok('video', 20n);
    t.a.onClose(0x10, 'GOAWAY_TIMEOUT');
    t.b.object(20n, 8n);
    expect(t.got.at(-1)).toBe('video 8/0');
    await t.player.destroy();
  });

  it('keeps playing the old relay when the new one cannot be reached, then tries it again and the first in turn', async () => {
    const t = await playing();
    t.b.connect.mockRejectedValue(new Error('unreachable'));
    t.c.connect.mockRejectedValue(new Error('unreachable'));
    await t.goaway();
    t.a.object(10n, 8n);
    expect(t.got.at(-1)).toBe('video 8/0');
    t.a.onClose(0x10, 'GOAWAY_TIMEOUT');
    await tick(500);
    expect(t.urls).toEqual([A, B, B]);
    await t.player.destroy();
  });

  it('dials a moqt URI over https', async () => {
    const t = await playing();
    await t.goaway('moqt://b.example.com:4433/moq-relay');
    expect(t.urls).toEqual([A, 'https://b.example.com:4433/moq-relay']);
    await t.player.destroy();
  });

  it('without a URI goes to the address in use', async () => {
    const t = await playing();
    await t.goaway('');
    expect(t.urls).toEqual([A, A]);
    await t.b.catalog();
    await t.player.destroy();
  });

  it('a second GOAWAY without a URI stays at the relay the first one named', async () => {
    const t = await playing();
    await t.goaway();
    await t.b.catalog();
    t.b.onGoawayNotice({ scope: 'session', newSessionUri: '' });
    await tick(5);
    expect(t.urls).toEqual([A, B, B]);
    await t.player.destroy();
  });

  it('a pause drops the old relay at once', async () => {
    const t = await playing();
    await t.goaway();
    t.player.pause();
    await tick();
    expect(t.a.close).toHaveBeenCalledTimes(1);
    await t.player.destroy();
  });
});
