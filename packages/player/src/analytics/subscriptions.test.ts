import { describe, it, expect } from 'vitest';
import { SubscriptionRecords } from './subscriptions.js';

describe('SubscriptionRecords', () => {
  const at = () => {
    let t = 0;
    return { clock: { set: (v: number) => { t = v; } }, records: new SubscriptionRecords(() => t) };
  };

  it('follows a subscription from its request to its first object, with pauses and repairs', () => {
    const { clock, records } = at();
    records.sent(1, 4n, 'video', ['live', 'b'], { priority: 10, groupOrder: 'ascending' });
    expect(records.sets(1, 0, () => undefined)[0]).toMatchObject({ id: 'subscription:1:4', state: 'pending', requestId: 4 });
    clock.set(40);
    records.established(1, 4n, 7n);
    expect(records.awaitingFirstObject).toBe(true);
    clock.set(65);
    records.objectArrived(7n);
    records.objectArrived(7n);
    expect(records.awaitingFirstObject).toBe(false);
    records.setPaused(1, 4n, true);
    clock.set(1065);
    records.setPaused(1, 4n, false);
    records.repair(1, 4n);
    const [set] = records.sets(1, 2_000, (name) => `inbound-track:1:${name}`);
    expect(set).toMatchObject({
      type: 'subscription', timestamp: 2_000, namespace: ['live', 'b'], trackName: 'video', sessionId: 'session:1',
      trackId: 'inbound-track:1:video', state: 'active', paused: false, priority: 10, groupOrder: 'ascending',
      firstObjectTime: 0.025, totalPauseTime: 1, repairRequestCount: 1,
    });
    expect(set!['responseTime']).toMatchObject({ count: 1, min: 0.04 });
  });

  it('reports the group order in effect: the one sent, else the publisher\'s, else ascending', () => {
    const { records } = at();
    records.sent(1, 2n, 'a', ['x'], { priority: 128, groupOrder: 'descending' });
    records.sent(1, 4n, 'b', ['x'], { priority: 128 });
    records.sent(1, 6n, 'c', ['x'], { priority: 128 });
    records.established(1, 2n, 1n, 'ascending');
    records.established(1, 4n, 2n, 'descending');
    records.established(1, 6n, 3n);
    expect(records.sets(1, 0, () => undefined).map((s) => [s['trackName'], s['groupOrder'], s['priority']]))
      .toEqual([['a', 'descending', 128], ['b', 'descending', 128], ['c', 'ascending', 128]]);
  });

  it('counts a pause still under way, and gives an ended subscription once with its error', () => {
    const { clock, records } = at();
    records.sent(2, 6n, 'audio', ['x']);
    records.established(2, 6n, 9n);
    records.setPaused(2, 6n, true);
    clock.set(500);
    expect(records.sets(2, 0, () => undefined)[0]).toMatchObject({ paused: true, totalPauseTime: 0.5 });
    const final = records.end(2, 6n, { state: 'error', errorCode: 0x5n, reason: 'too far behind' }, 9);
    expect(final).toMatchObject({ id: 'subscription:2:6', ended: true, state: 'error', errorCode: 5, reason: 'too far behind' });
    expect(records.end(2, 6n, { state: 'done' }, 10)).toBeNull();
    expect(records.sets(2, 0, () => undefined)).toEqual([]);
    expect(records.awaitingFirstObject).toBe(false);
  });

  it('ends every subscription of a session, and keeps the others', () => {
    const { records } = at();
    records.sent(1, 2n, 'catalog', ['x']);
    records.sent(1, 4n, 'video', ['x']);
    records.sent(2, 2n, 'catalog', ['x']);
    const ended = records.endSession(1, { state: 'done' }, 5);
    expect(ended.map((s) => s.id)).toEqual(['subscription:1:2', 'subscription:1:4']);
    expect(ended.every((s) => s['ended'] === true && s['state'] === 'done')).toBe(true);
    expect(records.sets(2, 5, () => undefined).map((s) => s.id)).toEqual(['subscription:2:2']);
  });
});
