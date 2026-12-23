import { describe, it, expect, vi } from 'vitest';
import { countStreams, TransportCounter } from './transport-counts.js';
import type { WebTransportLike } from './types.js';

function fakeTransport() {
  const incoming = new ReadableStream<ReadableStream<Uint8Array>>({
    start(c) { c.enqueue(new ReadableStream()); c.enqueue(new ReadableStream()); c.close(); },
  });
  let failNext = false;
  const t = {
    incomingUnidirectionalStreams: incoming,
    datagrams: { readable: new ReadableStream<Uint8Array>() },
    closed: new Promise<never>(() => {}),
    createBidirectionalStream: vi.fn(function (this: unknown) {
      if (this !== t) throw new Error('called on the wrong object');
      return Promise.resolve({ readable: new ReadableStream(), writable: new WritableStream() });
    }),
    createUnidirectionalStream: vi.fn(() => (failNext ? Promise.reject(new Error('refused')) : Promise.resolve(new WritableStream()))),
    close: vi.fn(function (this: unknown) { if (this !== t) throw new Error('called on the wrong object'); }),
    failNext: () => { failNext = true; },
  };
  return t;
}

describe('countStreams', () => {
  it('counts the streams it opens once they open, on the original object and promise', async () => {
    const t = fakeTransport();
    const counter = new TransportCounter();
    const wrapped = countStreams(t as unknown as WebTransportLike, counter);
    await wrapped.createBidirectionalStream();
    await wrapped.createUnidirectionalStream!();
    expect(counter.snapshot()).toEqual({ streamsOpened: 2, datagramsSent: 0, datagramsReceived: 0 });
    t.failNext();
    await expect(wrapped.createUnidirectionalStream!()).rejects.toThrow('refused');
    expect(counter.streamsOpened).toBe(2);
    wrapped.close();
    expect(t.close).toHaveBeenCalledTimes(1);
    expect(wrapped.closed).toBe(t.closed);
  });

  it('counts each stream read from an incoming queue, which stays the same object', async () => {
    const t = fakeTransport();
    const counter = new TransportCounter();
    const wrapped = countStreams(t as unknown as WebTransportLike, counter);
    expect(wrapped.incomingUnidirectionalStreams).toBe(t.incomingUnidirectionalStreams);
    const reader = wrapped.incomingUnidirectionalStreams.getReader();
    await reader.read();
    reader.releaseLock();
    const again = wrapped.incomingUnidirectionalStreams.getReader();
    await again.read();
    expect((await again.read()).done).toBe(true);
    await Promise.resolve();
    expect(counter.streamsOpened).toBe(2);
  });
});
