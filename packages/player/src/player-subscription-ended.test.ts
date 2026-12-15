/**
 * What the player does when the relay ends a media subscription or drops late
 * groups, and how it asks for a delivery timeout.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { MoqtPlayer } from './player.js';
import type { MoqtPlayerConfig } from './config.js';
import type { PlayerRecoveryAction } from './events.js';
import type { MoqtConnection } from '@openmoq/webtransport';
import type { ControlMessage, MoqtObject } from '@openmoq/transport';
import { varint, PublishDoneCode18, StreamResetCode18 } from '@openmoq/transport';

type Options = {
  subscriptionFilter?: { type: string; startGroup?: bigint };
  deliveryTimeout?: bigint; fill?: unknown; subscriberPriority?: bigint;
  onRequestId?: (id: bigint) => void;
};

function createMockAdapter(draft: number) {
  let nextRequestId = 1n;
  const adapter: any = {
    draftVersion: draft,
    session: { state: 'established', close: vi.fn(() => []) },
    connect: vi.fn(async () => {}),
    subscribe: vi.fn(async (_ns: unknown, _name: unknown, o?: Options) => {
      const id = varint(nextRequestId++);
      o?.onRequestId?.(BigInt(id));
      return id;
    }),
    joiningFetch: vi.fn(async () => varint(nextRequestId++)),
    requestUpdate: vi.fn(async () => varint(nextRequestId++)),
    unsubscribe: vi.fn(async () => {}),
    fetch: vi.fn(async () => varint(nextRequestId++)),
    fetchCancel: vi.fn(async () => {}),
    subscribeNamespace: vi.fn(async () => varint(nextRequestId++)),
    cancelNamespace: vi.fn(async () => {}),
    getTransportStats: vi.fn(async () => null),
    close: vi.fn(async () => {}),
  };
  return adapter;
}

const rung = (name: string, bitrate: number, height: number, isLive = true) => ({
  name, packaging: 'loc', isLive, role: 'video', renderGroup: 1, altGroup: 1,
  codec: 'avc1.64001f', width: Math.round(height * 16 / 9), height, bitrate,
});
const AUDIO = {
  name: 'audio', packaging: 'loc', isLive: true, role: 'audio', renderGroup: 1,
  codec: 'opus', samplerate: 48000, channelConfig: '2', bitrate: 128_000,
};
const LADDER = [rung('hi', 4_000_000, 1080), rung('mid', 2_000_000, 720), rung('lo', 600_000, 360), AUDIO];

/** One length-prefixed H.264 IDR slice. */
const IDR = Uint8Array.of(0, 0, 0, 2, 0x65, 0x88);

const tick = (ms = 0) => vi.advanceTimersByTimeAsync(ms);

async function boot(tracks: object[], cfg: Partial<MoqtPlayerConfig> = {}, draft = 18) {
  const adapter = createMockAdapter(draft);
  const player = new MoqtPlayer({
    url: 'https://relay.example.com/moq', namespace: 'live/broadcast', catalogBootstrap: 'subscribe', startLevel: 0,
    createTransport: vi.fn(async () => ({}) as any),
    createConnection: () => adapter as unknown as MoqtConnection,
    createVideoDecoder: () => ({
      configure: vi.fn(), decode: vi.fn(), flush: vi.fn(async () => {}), reset: vi.fn(), destroy: vi.fn(),
      queueDepth: 0, onFrame: null, onError: null,
    }) as never,
    createRenderer: () => ({
      enqueue: vi.fn(), flush: vi.fn(), destroy: vi.fn(), onFirstFrame: null, onFrameRendered: null, onStall: null,
    }) as never,
    ...cfg,
  });
  const actions: PlayerRecoveryAction[] = [];
  player.on('recovery_action', ({ action }) => { actions.push(action); });
  await player.load();
  const name = (c: unknown[]) => new TextDecoder().decode(c[1] as Uint8Array);
  /** Media SUBSCRIBEs sent so far, oldest first. */
  const subs = () => adapter.subscribe.mock.calls
    .map((c: unknown[], i: number) => ({ name: name(c), options: (c[2] ?? {}) as Options, id: BigInt(i) }))
    .slice(1) as Array<{ name: string; options: Options }>;
  const idOf = async (trackName: string): Promise<bigint> => {
    const calls = adapter.subscribe.mock.calls as unknown[][];
    for (let i = calls.length - 1; i > 0; i--) {
      if (name(calls[i]!) === trackName) return BigInt(await adapter.subscribe.mock.results[i].value);
    }
    throw new Error(`no SUBSCRIBE for ${trackName}: ${calls.map(name).join()}`);
  };
  const ok = async (trackName: string): Promise<bigint> => {
    const id = await idOf(trackName);
    adapter.onMessage({ type: 'SUBSCRIBE_OK', requestId: id, trackAlias: id + 100n, parameters: new Map(), trackExtensions: new Map() } as unknown as ControlMessage);
    return id;
  };
  const done = async (trackName: string, statusCode: bigint, errorReason = ''): Promise<void> => {
    adapter.onMessage({ type: 'PUBLISH_DONE', requestId: await idOf(trackName), statusCode: varint(statusCode), streamCount: varint(0), errorReason } as unknown as ControlMessage);
    await tick();
  };
  const object = (alias: bigint, group: bigint, objectId = 0n): void => {
    adapter.onObject(1000n + group, {
      kind: 'data', trackAlias: varint(alias), groupId: varint(group), subgroupId: varint(0n), objectId: varint(objectId),
      payload: IDR, publisherPriority: 128,
    } as unknown as MoqtObject);
  };
  const cut = (alias: bigint, group: bigint, code: bigint, stream: bigint): void => {
    adapter.onDataStream(stream, { type: 'subgroup', header: { trackAlias: alias, groupId: group, subgroupId: 0n, typeByte: 0x10, isEndOfGroup: false } });
    adapter.onStreamClosed(stream, Number(code), 'reset');
  };
  const updates = () => adapter.requestUpdate.mock.calls
    .filter((c: any[]) => c[1].objectDeliveryTimeout !== undefined)
    .map((c: any[]) => [BigInt(c[0]), Number(c[1].objectDeliveryTimeout)]);
  const catalogId = BigInt(await adapter.subscribe.mock.results[0].value);
  adapter.onMessage({ type: 'SUBSCRIBE_OK', requestId: catalogId, trackAlias: catalogId, parameters: new Map(), trackExtensions: new Map() } as unknown as ControlMessage);
  adapter.onObject(0n, {
    kind: 'data', trackAlias: varint(catalogId), groupId: varint(0n), subgroupId: varint(0n), objectId: varint(0n),
    payload: new TextEncoder().encode(JSON.stringify({ version: 1, tracks })),
  } as unknown as MoqtObject);
  await tick(5);
  return { player, adapter, actions, subs, ok, done, object, cut, updates, idOf };
}

const TOO_FAR = BigInt(PublishDoneCode18.TOO_FAR_BEHIND);

beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'performance', 'Date'] }); });
afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

describe('the relay ends video as too far behind', () => {
  it.each([
    ['one rung down without a rate', 0, 'mid'],
    ['the rung the received rate carries', 1_000, 'lo'],
  ])('Auto rejoins live at a lower quality: %s', async (_name, kbps, lower) => {
    const t = await boot(LADDER);
    await t.ok('hi');
    await t.ok('audio');
    vi.spyOn((t.player as any).bandwidthEstimator, 'getEstimateKbps').mockReturnValue(kbps);
    const before = t.subs().length;
    await t.done('hi', TOO_FAR, '5.0 s behind');
    await tick(5);
    expect(t.subs().slice(before).map((s) => s.name)).toEqual([lower]);
    expect(t.subs().at(-1)!.options.subscriptionFilter).toEqual({ type: 'NextGroupStart' });
    expect(t.actions).toContainEqual({
      type: 'track_resubscribe', trigger: 'too_far_behind', reason: '5.0 s behind', trackName: lower, mediaType: 'video', fromTrackName: 'hi',
    });
    await t.player.destroy();
  });

  it('commits the lower quality on its first keyframe', async () => {
    const t = await boot(LADDER);
    await t.ok('hi');
    const switched = vi.fn();
    t.player.on('quality_switched', switched);
    await t.done('hi', TOO_FAR);
    await tick(5);
    const id = await t.ok('mid');
    t.object(id + 100n, 50n);
    await tick(20);
    expect(switched.mock.calls.map((c) => [c[0].fromTrackName, c[0].toTrackName])).toEqual([['hi', 'mid']]);
    await t.player.destroy();
  });

  it('goes back to the ended track when the lower one is refused', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0);
    const t = await boot(LADDER);
    await t.ok('hi');
    await t.done('hi', TOO_FAR);
    await tick(5);
    t.adapter.onMessage({ type: 'REQUEST_ERROR', requestId: await t.idOf('mid'), errorCode: varint(0x10n), retryInterval: 0n, errorReason: 'no such track' } as unknown as ControlMessage);
    await tick(50);
    expect(t.subs().at(-1)!.name).toBe('hi');
    await t.player.destroy();
  });

  it('keeps a quality picked by hand, at the next live group', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0);
    const t = await boot(LADDER);
    await t.ok('hi');
    await t.player.selectVideoTrack('hi').catch(() => {});
    await t.done('hi', TOO_FAR);
    await tick(5);
    expect(t.subs().at(-1)).toMatchObject({ name: 'hi', options: { subscriptionFilter: { type: 'NextGroupStart' } } });
    expect(t.actions.at(-1)).toMatchObject({ type: 'track_resubscribe', trigger: 'too_far_behind', trackName: 'hi' });
    await t.player.destroy();
  });

  it('a manual pick during the rejoin wins', async () => {
    const t = await boot(LADDER);
    await t.ok('hi');
    await t.done('hi', TOO_FAR);
    await tick(5);
    await t.ok('mid');
    await t.player.selectVideoTrack('lo');
    await tick(5);
    expect(t.subs().at(-1)!.name).toBe('lo');
    await tick(2_000);
    expect(t.subs().filter((s) => s.name === 'hi')).toHaveLength(1);
    await t.player.destroy();
  });

  it('a recording resumes at the group that was playing, not at its start', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0);
    const t = await boot([rung('hi', 4_000_000, 1080, false)]);
    expect(t.subs().at(-1)!.options.subscriptionFilter).toMatchObject({ type: 'AbsoluteStart', startGroup: 0n });
    await t.ok('hi');
    vi.spyOn((t.player as any).videoPipeline, 'currentGroupId', 'get').mockReturnValue(7n);
    await t.done('hi', TOO_FAR);
    await tick(5);
    expect(t.subs().at(-1)!.options.subscriptionFilter).toMatchObject({ type: 'AbsoluteStart', startGroup: 7n });
    await t.player.destroy();
  });
});

describe('a step-down the link cannot carry beside the old track', () => {
  async function steppingDown() {
    const t = await boot(LADDER);
    const old = await t.ok('hi');
    await t.player.selectVideoTrack('lo', 'bandwidth', 'downshift');
    const id = await t.ok('lo');
    const names = (): string[] => [...(t.player as any).activeSubscriptions.values()]
      .filter((s: any) => s.mediaType === 'video').map((s: any) => s.trackName);
    return { ...t, old, id, names };
  }

  it('drops the old track after 2 s, then plays the new one', async () => {
    const t = await steppingDown();
    const switched = vi.fn();
    t.player.on('quality_switched', switched);
    await tick(1_900);
    expect(t.names()).toEqual(['hi', 'lo']);
    await tick(200);
    expect(t.names()).toEqual(['lo']);
    expect(t.adapter.unsubscribe.mock.calls.map((c: unknown[]) => BigInt(c[0] as bigint))).toEqual([t.old]);
    t.object(t.id + 100n, 50n);
    await tick(20);
    expect(switched).toHaveBeenCalledTimes(1);
    await t.player.destroy();
  });

  it('keeps both while the new one is arriving', async () => {
    const t = await steppingDown();
    (t.player as any).switchStagingBuffer.push({});
    await tick(2_100);
    expect(t.names()).toEqual(['hi', 'lo']);
    (t.player as any).switchStagingBuffer = [];
    await t.player.destroy();
  });

  it('an upshift keeps the old track', async () => {
    const t = await boot(LADDER, { startLevel: 2 });
    await t.ok('lo');
    await t.player.selectVideoTrack('mid', 'bandwidth', 'upshift');
    await t.ok('mid');
    await tick(5_000);
    expect(t.adapter.unsubscribe).not.toHaveBeenCalled();
    await t.player.destroy();
  });

  it('video comes back when the relay ended the old track and the switch then fails', async () => {
    const t = await steppingDown();
    await t.done('hi', TOO_FAR);
    expect(t.names()).toEqual(['lo']);
    await tick(10_000);
    await tick(1_000);
    expect(t.names()).toEqual(['hi']);
    expect(t.subs().at(-1)!.name).toBe('hi');
    await t.player.destroy();
  });
});

describe('where a live quality switch starts', () => {
  it.each([
    ['a downshift at the next live group', 'downshift', undefined, { type: 'NextGroupStart' }],
    ['an upshift after the group playing', 'upshift', undefined, { type: 'AbsoluteStart', startGroup: 8n }],
    ['an upshift under a delivery timeout at the next live group', 'upshift', 1300, { type: 'NextGroupStart' }],
  ] as const)('%s', async (_name, action, deliveryTimeoutMs, start) => {
    const t = await boot(LADDER, deliveryTimeoutMs ? { deliveryTimeoutMs } : {});
    await t.ok('hi');
    vi.spyOn((t.player as any).videoPipeline, 'currentGroupId', 'get').mockReturnValue(7n);
    await t.player.selectVideoTrack('mid', 'bandwidth', action);
    expect(t.subs().at(-1)!.options.subscriptionFilter).toMatchObject(start);
    await t.player.destroy();
  });
});

describe('groups the relay dropped as too late', () => {
  const shortReason = (t: Awaited<ReturnType<typeof boot>>): string | null =>
    (t.player as any).linkShortReason((t.player as any).clock.now(), 0);

  it('two within 10 s count as a slow link, once', async () => {
    const t = await boot(LADDER);
    const alias = (await t.ok('hi')) + 100n;
    t.cut(alias, 5n, BigInt(StreamResetCode18.DELIVERY_TIMEOUT), 21n);
    t.cut(alias, 5n, BigInt(StreamResetCode18.DELIVERY_TIMEOUT), 22n);
    expect(shortReason(t)).toBeNull();
    t.cut(alias, 6n, BigInt(StreamResetCode18.DELIVERY_TIMEOUT), 23n);
    expect(shortReason(t)).toBe('relay dropped 2 video groups as too late');
    expect(shortReason(t)).toBeNull();
    await t.player.destroy();
  });

  it('a cancelled stream does not count', async () => {
    const t = await boot(LADDER);
    const alias = (await t.ok('hi')) + 100n;
    t.cut(alias, 5n, BigInt(StreamResetCode18.CANCELLED), 21n);
    t.cut(alias, 6n, BigInt(StreamResetCode18.CANCELLED), 22n);
    expect(shortReason(t)).toBeNull();
    await t.player.destroy();
  });
});

describe('delivery timeout', () => {
  it('keeps the default start point and goes with every media SUBSCRIBE', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0);
    const t = await boot([LADDER[0]!, AUDIO], { deliveryTimeoutMs: 1300 });
    await t.ok('hi');
    await t.done('hi', TOO_FAR);
    await tick(5);
    expect(t.subs().map((s) => s.name)).toEqual(['hi', 'audio', 'hi']);
    for (const s of t.subs()) {
      expect(s.options.subscriptionFilter?.type).toBe('NextGroupStart');
      expect(Number(s.options.deliveryTimeout)).toBe(1300);
    }
    await t.player.destroy();
  });

  it('a change reaches running tracks by REQUEST_UPDATE, after SUBSCRIBE_OK; none is 0', async () => {
    const t = await boot([LADDER[0]!, AUDIO]);
    const video = await t.ok('hi');
    t.player.updatePlayback({ deliveryTimeoutMs: 1300 });
    expect(t.updates()).toEqual([[video, 1300]]);
    const audio = await t.ok('audio');
    expect(t.updates()).toEqual([[video, 1300], [audio, 1300]]);
    t.player.updatePlayback({ deliveryTimeoutMs: undefined });
    expect(t.updates().slice(2)).toEqual([[video, 0], [audio, 0]]);
    await t.player.destroy();
  });

  it('draft 22: is left out of a SUBSCRIBE with a fill and sent once the fill is in', async () => {
    const t = await boot([LADDER[0]!], { warmStartCurrentGroup: true, deliveryTimeoutMs: 1300 }, 22);
    const { options } = t.subs()[0]!;
    expect(options.fill).toBeDefined();
    expect(options.deliveryTimeout).toBeUndefined();
    const id = await t.ok('hi');
    await tick(5);
    expect(t.updates()).toEqual([]);
    t.adapter.onDataStream(40n, { type: 'fetch', header: { requestId: id } });
    t.adapter.onStreamClosed(40n, undefined, 'fin');
    expect(t.updates()).toEqual([[id, 1300]]);
    await t.player.destroy();
  });

  it('draft 22: a fill that never ends holds it back 5 s at most', async () => {
    const t = await boot([LADDER[0]!], { warmStartCurrentGroup: true, deliveryTimeoutMs: 1300 }, 22);
    const id = await t.ok('hi');
    await tick(4_900);
    expect(t.updates()).toEqual([]);
    await tick(200);
    expect(t.updates()).toEqual([[id, 1300]]);
    await t.player.destroy();
  });

  it('a relay that refuses the update is asked only in SUBSCRIBE from then on', async () => {
    const t = await boot([LADDER[0]!]);
    await t.ok('hi');
    t.adapter.requestUpdate.mockRejectedValueOnce(new Error('NOT_SUPPORTED'));
    t.player.updatePlayback({ deliveryTimeoutMs: 1300 });
    await tick();
    t.player.updatePlayback({ deliveryTimeoutMs: 1500 });
    expect(t.updates()).toHaveLength(1);
    await t.done('hi', BigInt(PublishDoneCode18.UPDATE_FAILED));
    await tick(1_000);
    expect(Number(t.subs().at(-1)!.options.deliveryTimeout)).toBe(1500);
    expect(t.actions.at(-1)).toMatchObject({ trigger: 'update_failed', trackName: 'hi' });
    await t.player.destroy();
  });
});
