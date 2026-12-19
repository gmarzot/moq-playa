/** A GOAWAY hands playback to the next relay without a gap: the draining session plays on until the new one delivers. */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { MoqtPlayer } from './player.js';
import type { MoqtPlayerConfig } from './config.js';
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
  a.idOf = idOf;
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

/** A player loading from relay `a`, its catalog asked for and not answered. */
async function loading(cfg: Partial<MoqtPlayerConfig> = {}, play = true) {
  const relays = Array.from({ length: 9 }, relay);
  const urls: string[] = [];
  let made = 0;
  const player = new MoqtPlayer({
    url: A, namespace: 'live/x', catalogBootstrap: 'subscribe',
    createConnection: () => relays[made++]! as unknown as MoqtConnection,
    createTransport: async (url: string) => { urls.push(url); return {} as any; },
    createVideoDecoder: () => ({ configure: vi.fn(), decode: vi.fn(), flush: vi.fn(async () => {}), reset: vi.fn(), destroy: vi.fn(), queueDepth: 0 }) as never,
    createAudioDecoder: () => ({ configure: vi.fn(), decode: vi.fn(), flush: vi.fn(async () => {}), reset: vi.fn(), destroy: vi.fn(), queueDepth: 0 }) as never,
    createRenderer: () => ({ enqueue: vi.fn(), flush: vi.fn(), destroy: vi.fn() }) as never,
    ...cfg,
  });
  const got: string[] = [];
  player.on('media_object', (o) => { got.push(`${o.trackName} ${o.groupId}/${o.objectId}`); });
  const [a, b, c] = relays as [any, any, any];
  await player.load();
  if (play) player.play();
  const goaway = async (uri = B) => { a.onGoawayNotice({ scope: 'session', newSessionUri: uri }); await tick(5); };
  /** The next `n` relays refuse the session. */
  const refuse = (n = relays.length - 1) => {
    for (const r of relays.slice(1, n + 1)) r.connect.mockRejectedValue(new Error('relay draining'));
  };
  return { player, a, b, c, got, urls, goaway, refuse, last: () => relays[made - 1]! };
}

async function playing(cfg: Partial<MoqtPlayerConfig> = {}) {
  const t = await loading(cfg);
  await t.a.catalog();
  await t.a.ok('video', 10n);
  await t.a.ok('audio', 11n);
  t.a.object(10n, 7n);
  t.a.object(11n, 70n);
  return { ...t, reset: vi.spyOn((t.player as any).videoPipeline, 'reset') };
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

  it('tries again while the old relay stays open, 1, 2, 4, 8 and then 15 s apart', async () => {
    const t = await playing();
    t.refuse();
    const errors: string[] = [];
    t.player.on('error', (e) => { errors.push(e.error.message); });
    await t.goaway('');
    for (const [waitMs, dials] of [[1_000, 2], [2_000, 3], [4_000, 4], [8_000, 5], [15_000, 6], [15_000, 7]] as const) {
      t.a.object(10n, 10n + BigInt(dials));
      t.a.object(11n, 80n + BigInt(dials));
      await tick(waitMs - 100);
      expect(t.urls.length).toBe(dials);
      await tick(100);
      expect(t.urls.length).toBe(dials + 1);
    }
    expect(new Set(t.urls)).toEqual(new Set([A]));
    expect(errors).toEqual(['Automatic GOAWAY migration failed: relay draining']);
    expect(t.a.close).not.toHaveBeenCalled();
    await t.player.destroy();
    await tick(60_000);
    expect(t.urls.length).toBe(8);
  });

  it('a cancelled drain: moves on the next try, also when its tracks had ended, and plays on', async () => {
    const t = await playing({ followNamespace: true });
    t.refuse(2);
    await t.goaway('');
    const ids = await Promise.all((t.a.subscribe.mock.results as any[]).slice(1).map((r) => r.value));
    for (const requestId of ids) {
      t.a.onMessage({ type: 'PUBLISH_DONE', requestId, statusCode: varint(2), streamCount: varint(0), errorReason: 'track ended' } as unknown as ControlMessage);
    }
    await tick(3_100);
    const next = t.last();
    await next.catalog();
    await next.ok('video', 20n);
    next.object(20n, 9n);
    expect(t.got.at(-1)).toBe('video 9/0');
    await tick(60_000);
    expect(t.urls.length).toBe(4);
    await t.player.destroy();
  });

  it('goes on trying after the application\'s own migration failed', async () => {
    const t = await playing();
    t.refuse(1);
    await t.goaway('');
    let fail!: (e: Error) => void;
    const own = relay();
    own.connect.mockImplementation(() => new Promise((_r, reject) => { fail = reject; }));
    const migration = t.player.migrate(own as unknown as MoqtConnection).catch(() => {});
    await tick(1_500);
    expect(t.last()).toBe(t.b);
    fail(new Error('unreachable'));
    await migration;
    await tick(2_000);
    expect(t.last()).toBe(t.c);
    await t.player.destroy();
  });

  it('reconnects when the old relay closes during a try that then fails', async () => {
    const t = await playing();
    let fail!: (e: Error) => void;
    t.b.connect.mockImplementation(() => new Promise((_r, reject) => { fail = reject; }));
    await t.goaway('');
    t.a.onClose(0x10, 'GOAWAY_TIMEOUT');
    fail(new Error('relay draining'));
    await tick(5);
    expect(t.urls.length).toBe(3);
    await t.c.catalog();
    await t.c.ok('video', 20n);
    t.c.object(20n, 9n);
    expect(t.got.at(-1)).toBe('video 9/0');
    await tick(60_000);
    expect(t.urls.length).toBe(3);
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

describe('a player that arrives at a draining relay', () => {
  const start = async (draft = 18, play = true) => {
    const t = await loading({}, play);
    t.a.draftVersion = draft;
    const fatal: string[] = [];
    t.player.on('error', (e) => { if (e.error.severity === 'fatal') fatal.push(e.error.message); });
    const refused = async (errorCode = 6n) => {
      t.a.onMessage({
        type: 'REQUEST_ERROR', requestId: await t.a.idOf('catalog'), errorCode: varint(errorCode),
        errorReason: 'the session is shutting down', retryInterval: 0n,
      } as unknown as ControlMessage);
      await tick(5);
    };
    const playsOn = async (next: any) => {
      await next.catalog();
      await next.ok('video', 20n);
      next.object(20n, 8n);
      expect(t.got).toEqual(['video 8/0']);
      expect(fatal).toEqual([]);
      await t.player.destroy();
    };
    return { ...t, refused, playsOn, fatal };
  };
  const slow = (r: any) => { r.connect.mockImplementation(() => new Promise<void>((resolve) => { setTimeout(resolve, 100); })); };

  it.each([[18, 6n], [16, 0n]])('draft %s: goes on at the relay it names, though its catalog request is refused first', async (draft, code) => {
    const t = await start(draft);
    slow(t.b);
    await t.goaway();
    await t.refused(code);
    await tick(100);
    expect(t.urls).toEqual([A, B]);
    await t.playsOn(t.b);
  });

  it('the refusal overtakes the GOAWAY', async () => {
    const t = await start();
    slow(t.b);
    await t.refused();
    await t.goaway();
    await tick(100);
    await t.playsOn(t.b);
  });

  it('comes back to the first relay when the one it names cannot be reached', async () => {
    const t = await start();
    t.b.connect.mockRejectedValue(new Error('unreachable'));
    t.c.connect.mockRejectedValue(new Error('unreachable'));
    await t.goaway();
    await t.refused();
    t.a.onClose(0x10, 'relay draining');
    await tick(1_100);
    expect(t.urls).toEqual([A, B, B, A]);
    await t.playsOn(t.last());
  });

  it('not told to play yet, and the relay closes before its GOAWAY is in: asks again', async () => {
    const t = await start(18, false);
    await t.refused();
    expect((t.player as any).stateMachine.state).toBe('loading');
    t.a.onClose(0x10, 'relay draining');
    await tick(5);
    expect(t.urls).toEqual([A, A]);
    t.player.play();
    await t.playsOn(t.b);
  });

  it('a refusal on a session that is not draining is still final', async () => {
    const t = await start();
    await t.refused(1n);
    expect(t.fatal).toEqual(['catalog SUBSCRIBE refused: the session is shutting down (code=0x1)']);
    await t.player.destroy();
  });

  it('refused media requests are left to the next session, whose refusals count', async () => {
    const t = await start();
    await t.a.catalog();
    slow(t.b);
    await t.goaway();
    const refuse = async (r: any, track: string) => r.onMessage({
      type: 'REQUEST_ERROR', requestId: await r.idOf(track), errorCode: varint(6n), errorReason: 'the session is shutting down', retryInterval: 0n,
    } as unknown as ControlMessage);
    for (const track of ['video', 'audio']) await refuse(t.a, track);
    expect(t.fatal).toEqual([]);
    await tick(100);
    await t.b.catalog();
    for (const track of ['video', 'audio']) await refuse(t.b, track);
    expect(t.fatal).toEqual(['All media track subscriptions refused — no playable content']);
    await t.player.destroy();
  });
});

describe('a player whose first connection is refused', () => {
  async function refusedFirst(refusals: number) {
    const relays = Array.from({ length: 16 }, relay);
    for (const r of relays.slice(0, refusals)) r.connect.mockRejectedValue(new Error('relay draining'));
    let made = 0;
    const player = new MoqtPlayer({
      url: A, namespace: 'live/x', catalogBootstrap: 'subscribe',
      createConnection: () => relays[made++]! as unknown as MoqtConnection, createTransport: async () => ({}) as any,
      createVideoDecoder: () => ({ configure: vi.fn(), decode: vi.fn(), flush: vi.fn(async () => {}), reset: vi.fn(), destroy: vi.fn(), queueDepth: 0 }) as never,
      createRenderer: () => ({ enqueue: vi.fn(), flush: vi.fn(), destroy: vi.fn() }) as never,
    });
    const got: string[] = [];
    const errors: string[] = [];
    player.on('media_object', (o) => { got.push(`${o.trackName} ${o.groupId}/${o.objectId}`); });
    player.on('error', (e) => { errors.push(`${e.error.severity} ${e.error.message}`); });
    await expect(player.load()).rejects.toThrow('relay draining');
    return { player, relays, got, errors, dials: () => made };
  }

  it('goes on trying when asked to, and plays', async () => {
    const t = await refusedFirst(3);
    await tick(60_000);
    expect(t.dials()).toBe(1);
    expect(t.player.retryLoad('relay draining')).toBe(true);
    await tick(10);
    expect(t.dials()).toBe(2);
    await tick(3_000);
    expect(t.dials()).toBe(4);
    const r = t.relays[3] as any;
    await r.catalog([VIDEO]);
    t.player.play();
    await r.ok('video', 20n);
    r.object(20n, 8n);
    expect(t.got).toEqual(['video 8/0']);
    expect(t.errors).toEqual([]);
    expect(t.player.retryLoad('again')).toBe(false);
    await t.player.destroy();
  });

  it('gives up like a reconnect', async () => {
    const t = await refusedFirst(16);
    t.player.retryLoad('relay draining');
    await tick(200_000);
    expect(t.dials()).toBe(13);
    expect(t.errors).toEqual(['fatal Session closed (relay draining); reconnect gave up after 12 attempts']);
    expect(t.player.retryLoad('again')).toBe(false);
    await t.player.destroy();
  });
});
