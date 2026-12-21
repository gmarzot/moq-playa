import { describe, it, expect } from 'vitest';
import { SessionBridge } from './session-bridge.js';

const bridge = (lastGroup: bigint | null = 10n) => new SessionBridge(new Map([
  [3n, { trackName: 'video', mediaType: 'video' as const, routeAlias: 100n, requestId: 6n, lastGroup }],
  [4n, { trackName: 'audio', mediaType: 'audio' as const, routeAlias: 101n, requestId: 8n, lastGroup: 500n }],
]));

describe('SessionBridge', () => {
  it('knows its own routing aliases only', () => {
    const b = bridge();
    expect(b.isRoute(100n)).toBe(true);
    expect(b.isRoute(101n)).toBe(true);
    expect(b.isRoute(3n)).toBe(false);
    expect(b.isRoute(1n << 61n)).toBe(false);
  });

  it('plays the old session until the new one starts, then changes over at that group', () => {
    const b = bridge();
    expect(b.fromOld(3n, 10n)).toBe(100n);
    expect(b.fromNew('video', 12n)).toBe('play');
    expect(b.fromOld(3n, 11n)).toBe(100n);
    expect(b.done).toBe(false);
    expect(b.fromOld(3n, 12n)).toBeNull();
    expect(b.fromOld(3n, 11n)).toBeNull();
    expect(b.done).toBe(false);
    b.finish('audio');
    expect(b.done).toBe(true);
  });

  it('lets the old session finish the group it is in', () => {
    const b = bridge();
    expect(b.fromNew('video', 10n)).toBe('drop');
    expect(b.fromOld(3n, 10n)).toBe(100n);
    expect(b.fromNew('video', 11n)).toBe('play');
    expect(b.fromOld(3n, 11n)).toBeNull();
  });

  it.each([[4n], [16n], [1_797_353_732_898n]])('starts over when the groups are numbered differently (10, then %s)', (group) => {
    const b = bridge();
    expect(b.fromNew('video', group)).toBe('restart');
    expect(b.fromNew('video', group)).toBe('play');
    expect(b.fromOld(3n, 10n)).toBeNull();
  });

  it('keeps its tracks apart, and leaves others alone', () => {
    const b = bridge();
    expect(b.fromNew('audio', 501n)).toBe('play');
    expect(b.started('video')).toBe(false);
    expect(b.fromOld(3n, 11n)).toBe(100n);
    expect(b.fromOld(9n, 1n)).toBeNull();
    expect(b.fromNew('captions', 1n)).toBe('play');
    expect(b.carries('captions')).toBe(false);
  });

  it('takes the new start as it is when the old session delivered nothing', () => {
    const b = bridge(null);
    expect(b.fromNew('video', 77n)).toBe('play');
  });
});
