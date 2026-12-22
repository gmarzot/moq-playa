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
      count: 3, succeeded: 1, failed: 1, active: 1, errorCodes: [[16, 1]],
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

  it('counts a request known only by its outcome', () => {
    const r = new RequestTally(() => 0);
    r.outcome('subscribe', 'outgoing', 'failed');
    r.outcome('subscribe', 'outgoing', 'succeeded');
    expect(r.sets(1, 0)[0]).toMatchObject({ count: 2, succeeded: 1, failed: 1, active: 0 });
    expect(r.sets(1, 0)[0]).not.toHaveProperty('errorCodes');
    expect(r.sets(1, 0)[0]).not.toHaveProperty('responseTime');
  });
});
