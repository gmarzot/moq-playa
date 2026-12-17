/**
 * What the player does when the relay ends a media subscription, and how it asks
 * for a delivery timeout.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { MoqtPlayer } from './player.js';
import type { MoqtPlayerConfig } from './config.js';
import type { PlayerRecoveryAction } from './events.js';
import type { MoqtConnection } from '@openmoq/webtransport';
import type { ControlMessage, MoqtObject } from '@openmoq/transport';
import { varint, PublishDoneCode18 } from '@openmoq/transport';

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
  return { player, adapter, actions, subs, ok, done, updates };
}

const TOO_FAR = BigInt(PublishDoneCode18.TOO_FAR_BEHIND);

beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'performance', 'Date'] }); });
afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

describe('which ended subscriptions are made again', () => {
  it.each([
    ['a code of the relay\'s own', 0xffffffffn, 18, true],
    ['a grease value', 0x9dn, 22, true],
    ['an unknown code on draft 16', 0x55n, 16, true],
    ['track ended', 0x2n, 18, false],
    ['subscription ended, a code up to draft 21', 0x3n, 18, false],
    ['subscription ended, gone in draft 22', 0x3n, 22, true],
    ['going away: the new session resumes it', 0x4n, 18, false],
    ['unauthorized', 0x1n, 18, false],
    ['malformed track', 0x12n, 18, false],
  ])('%s', async (_name, code, draft, again) => {
    vi.spyOn(Math, 'random').mockReturnValue(0);
    const t = await boot(LADDER, { followNamespace: true }, draft);
    await t.ok('hi');
    const before = t.subs().length;
    await t.done('hi', code, 'why');
    expect(t.subs().slice(before).map((s) => s.name)).toEqual(again ? ['hi'] : []);
    expect(t.actions).toEqual(again ? [{
      type: 'track_resubscribe', trigger: 'internal_error', reason: 'why', trackName: 'hi', mediaType: 'video',
    }] : []);
    await t.player.destroy();
  });
});

describe('the relay ends video as too far behind', () => {
  it.each([['Auto', false], ['a quality picked by hand', true]])('rejoins the same track at the next live group: %s', async (_name, manual) => {
    vi.spyOn(Math, 'random').mockReturnValue(0);
    const t = await boot(LADDER);
    await t.ok('hi');
    if (manual) await t.player.selectVideoTrack('hi');
    const before = t.subs().length;
    await t.done('hi', TOO_FAR, '5.0 s behind');
    expect(t.subs().slice(before)).toMatchObject([{ name: 'hi', options: { subscriptionFilter: { type: 'NextGroupStart' } } }]);
    expect(t.actions).toEqual([{
      type: 'track_resubscribe', trigger: 'too_far_behind', reason: '5.0 s behind', trackName: 'hi', mediaType: 'video',
    }]);
    await t.player.destroy();
  });

  it('video comes back when the relay ended the old track and a pending switch then fails', async () => {
    const t = await boot(LADDER);
    await t.ok('hi');
    await t.player.selectVideoTrack('lo', 'bandwidth', 'downshift');
    await t.ok('lo');
    await t.done('hi', TOO_FAR);
    await tick(11_000);
    const video = [...(t.player as any).activeSubscriptions.values()].filter((x: any) => x.mediaType === 'video');
    expect(video.map((x: any) => x.trackName)).toEqual(['hi']);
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

describe('a live quality change on a link that has just slowed down', () => {
  const ABSOLUTE_START = 'AbsoluteStart';
  const videoNames = (t: Awaited<ReturnType<typeof boot>>): string[] => [...(t.player as any).activeSubscriptions.values()]
    .filter((s: any) => s.mediaType === 'video').map((s: any) => s.trackName);

  async function change(to: string, action: 'downshift' | 'upshift') {
    const t = await boot(LADDER);
    const old = await t.ok('hi');
    await t.player.selectVideoTrack(to, 'bandwidth', action);
    await t.ok(to);
    return { ...t, old };
  }

  it('a step down drops the old track once a group has passed with nothing of the new one', async () => {
    const t = await change('lo', 'downshift');
    // 4 Mbps of which 1.2 arrive.
    vi.spyOn(t.player as any, 'videoEmergencyKbps').mockReturnValue(1_200);
    await tick(2_400);
    expect(videoNames(t)).toEqual(['hi', 'lo']);
    await tick(200);
    expect(videoNames(t)).toEqual(['lo']);
    expect(t.adapter.unsubscribe.mock.calls.map((c: unknown[]) => BigInt(c[0] as bigint))).toEqual([t.old]);
    const switched = vi.fn();
    t.player.on('quality_switched', switched);
    (t.player as any).completePendingVideoSwitch();
    expect(switched).toHaveBeenCalledTimes(1);
    expect(t.adapter.unsubscribe).toHaveBeenCalledTimes(1);
    await t.player.destroy();
  });

  it.each([['most of it still arrives', 3_000], ['its rate is not known yet', null]])(
    'a step down keeps the old track while %s', async (_name, kbps) => {
      const t = await change('lo', 'downshift');
      vi.spyOn(t.player as any, 'videoEmergencyKbps').mockReturnValue(kbps);
      await tick(5_000);
      expect(videoNames(t)).toEqual(['hi', 'lo']);
      await t.player.destroy();
    });

  it('keeps both while the new one is arriving, and always on a step up', async () => {
    const down = await change('lo', 'downshift');
    vi.spyOn(down.player as any, 'videoEmergencyKbps').mockReturnValue(1_200);
    (down.player as any).switchStagingBuffer.push({});
    await tick(2_600);
    expect(videoNames(down)).toEqual(['hi', 'lo']);
    (down.player as any).switchStagingBuffer = [];
    await down.player.destroy();
    const up = await change('mid', 'upshift');
    await tick(2_600);
    expect(videoNames(up)).toEqual(['hi', 'mid']);
    await up.player.destroy();
  });

  it('a stall waits afresh for the group a change has just brought', async () => {
    const t = await change('lo', 'downshift');
    const p = t.player as any;
    const recover = vi.fn();
    p.parkStall(recover);
    await tick(1_400);
    p.completePendingVideoSwitch();
    await tick(1_400);
    expect(recover).not.toHaveBeenCalled();
    await tick(200);
    expect(recover).toHaveBeenCalledTimes(1);
    await t.player.destroy();
  });

  it('a step down starts at the group after the one playing, so that none of it is missed', async () => {
    const t = await boot(LADDER);
    await t.ok('hi');
    vi.spyOn((t.player as any).videoPipeline, 'currentGroupId', 'get').mockReturnValue(40n);
    await t.player.selectVideoTrack('lo', 'bandwidth', 'downshift');
    const options = t.adapter.subscribe.mock.calls.at(-1)![2] as any;
    expect(options.subscriptionFilter).toEqual({ type: ABSOLUTE_START, startGroup: varint(41n), startObject: varint(0n) });
    await t.player.destroy();
  });

  it('a step up with nothing yet is given up when the playing quality falls behind', async () => {
    const t = await change('mid', 'upshift');
    const p = t.player as any;
    p.bufferAbrController ??= { currentTrack: undefined, evaluate: () => ({ action: 'hold' }), lowThresholdUs: 0, highThresholdUs: 0 };
    p.videoLagTrack = 'hi';
    const congested = vi.spyOn(p.videoDeliveryLag, 'isCongested').mockReturnValue(false);
    p.checkBandwidthAdaptation();
    expect(p.pendingVideoSwitch).not.toBeNull();
    congested.mockReturnValue(true);
    p.checkBandwidthAdaptation();
    expect(p.pendingVideoSwitch?.newTrackName).not.toBe('mid');
    await t.player.destroy();
  });
});
