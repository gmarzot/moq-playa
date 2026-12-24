import { describe, it, expect } from 'vitest';
import { RequestTally } from './requests.js';

describe('RequestTally', () => {
  it('counts requests per kind and direction, with outcomes, response times and error codes', () => {
    let t = 0;
    const r = new RequestTally(() => t);
    r.received('subscribe', 1n);
    r.received('subscribe', 3n);
    r.received('subscribe', 5n);
    t = 4;
    r.answered('subscribe', 1n);
    t = 30;
    r.answered('subscribe', 3n, 0x10n);
    r.sent('publish');
    t = 130;
    r.responded('publish', 9n);
    r.answered('fetch', 7n, 0x5n);
    const sets = r.sets(2, 1_000);
    expect(sets.map((s) => s.id)).toEqual(['requests:2:subscribe:incoming', 'requests:2:publish:outgoing', 'requests:2:fetch:incoming']);
    const sub = sets[0]!;
    expect(sub).toMatchObject({
      type: 'requests', timestamp: 1_000, kind: 'subscribe', direction: 'incoming', sessionId: 'session:2',
      count: 3, succeeded: 1, failed: 1, cancelled: 0, active: 1, errorCodes: [[16, 1]],
    });
    expect(sub['responseTime']).toMatchObject({ count: 2, min: 0.004, max: 0.03 });
    expect(sets[1]).toMatchObject({ kind: 'publish', direction: 'outgoing', count: 1, succeeded: 1, active: 0 });
    expect((sets[1]!['responseTime'] as { sum: number }).sum).toBeCloseTo(0.1);
    // Answered without being seen: counted, with no response time.
    expect(sets[2]).toMatchObject({ count: 1, failed: 1, succeeded: 0, active: 0, errorCodes: [[5, 1]] });
    expect(sets[2]).not.toHaveProperty('responseTime');
  });

  it('orders error codes and reports nothing before the first request', () => {
    const r = new RequestTally(() => 0);
    expect(r.sets(1, 0)).toEqual([]);
    for (const [id, code] of [[1n, 4n], [2n, 1n], [3n, 4n]] as const) {
      r.received('track-status', id);
      r.answered('track-status', id, code);
    }
    expect(r.sets(1, 0)[0]).toMatchObject({ failed: 3, errorCodes: [[1, 1], [4, 2]] });
  });


  it('closes an outgoing request by its ID alone, and ignores IDs it never sent', () => {
    let t = 0;
    const r = new RequestTally(() => t);
    r.sent('subscribe', 2n);
    r.sent('fetch', 4n);
    t = 20;
    expect(r.responseTo(4n)).toBe(true);
    expect(r.responseTo(2n, 0x10n)).toBe(true);
    expect(r.responseTo(9n)).toBe(false);
    expect(r.responseTo(4n)).toBe(false);
    const sets = r.sets(1, 0);
    expect(sets.find((s) => s.id === 'requests:1:fetch:outgoing')).toMatchObject({ count: 1, succeeded: 1, active: 0 });
    expect(sets.find((s) => s.id === 'requests:1:subscribe:outgoing')).toMatchObject({ count: 1, failed: 1, errorCodes: [[16, 1]] });
  });

  it('counts a request its sender withdrew before the answer as cancelled, once, and ignores a late answer', () => {
    const r = new RequestTally(() => 0);
    r.sent('fetch', 2n);
    r.sent('fetch', 4n);
    r.sent('subscribe', 6n);
    expect(r.responseTo(4n)).toBe(true);
    expect(r.cancelled('outgoing', 2n)).toBe(true);
    expect(r.cancelled('outgoing', 6n)).toBe(true);
    // Answered or unknown: nothing to cancel.
    expect(r.cancelled('outgoing', 4n)).toBe(false);
    expect(r.cancelled('outgoing', 8n)).toBe(false);
    expect(r.cancelled('outgoing', 2n)).toBe(false);
    // The answers cross the cancellation.
    expect(r.responseTo(2n)).toBe(true);
    r.responded('subscribe', 6n, 0x10n);
    const sets = r.sets(1, 0);
    expect(sets.find((s) => s.id === 'requests:1:fetch:outgoing')).toMatchObject({ count: 2, succeeded: 1, failed: 0, cancelled: 1, active: 0 });
    expect(sets.find((s) => s.id === 'requests:1:subscribe:outgoing')).toMatchObject({ count: 1, succeeded: 0, failed: 0, cancelled: 1, active: 0 });
    expect(sets.find((s) => s.id === 'requests:1:subscribe:outgoing')).not.toHaveProperty('errorCodes');
  });

  it('counts an incoming request the peer withdrew before it was answered, apart from outgoing IDs', () => {
    const r = new RequestTally(() => 0);
    r.received('subscribe', 1n);
    r.received('subscribe', 3n);
    r.sent('subscribe', 1n);
    expect(r.cancelled('incoming', 1n)).toBe(true);
    r.answered('subscribe', 1n, 0x10n);
    const sets = r.sets(1, 0);
    expect(sets.find((s) => s.id === 'requests:1:subscribe:incoming')).toMatchObject({ count: 2, failed: 0, cancelled: 1, active: 1 });
    expect(sets.find((s) => s.id === 'requests:1:subscribe:outgoing')).toMatchObject({ count: 1, cancelled: 0, active: 1 });
  });

  it('keeps count equal to its outcomes plus active', () => {
    const r = new RequestTally(() => 0);
    for (let id = 0n; id < 8n; id++) r.sent('fetch', id);
    r.responseTo(0n);
    r.responseTo(1n, 0x4n);
    r.cancelled('outgoing', 2n);
    r.cancelled('outgoing', 3n);
    r.responseTo(3n);
    const set = r.sets(1, 0)[0]!;
    expect(set).toMatchObject({ count: 8, succeeded: 1, failed: 1, cancelled: 2, active: 4 });
  });

  it('counts a request known only by its outcome', () => {
    const r = new RequestTally(() => 0);
    r.outcome('subscribe', 'outgoing', 'failed');
    r.outcome('subscribe', 'outgoing', 'succeeded');
    expect(r.sets(1, 0)[0]).toMatchObject({ count: 2, succeeded: 1, failed: 1, active: 0 });
    expect(r.sets(1, 0)[0]).not.toHaveProperty('errorCodes');
    expect(r.sets(1, 0)[0]).not.toHaveProperty('responseTime');
  });
});
