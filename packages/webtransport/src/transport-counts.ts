/**
 * Streams and datagrams of one connection as the endpoint counts them itself, for
 * browsers without WebTransport getStats().
 *
 * @see draft-marzot-moq-client-analytics, WebTransport Statistics
 * @module
 */
import type { WebTransportLike } from './types.js';

/** Streams and datagrams of one connection, counted by this endpoint. */
export interface TransportCounts {
  /** Streams this endpoint opened or accepted. */
  readonly streamsOpened: number;
  readonly datagramsSent: number;
  readonly datagramsReceived: number;
}

/** The mutable counts behind {@link TransportCounts}. */
export class TransportCounter implements TransportCounts {
  streamsOpened = 0;
  datagramsSent = 0;
  datagramsReceived = 0;

  snapshot(): TransportCounts {
    return { streamsOpened: this.streamsOpened, datagramsSent: this.datagramsSent, datagramsReceived: this.datagramsReceived };
  }
}

type Reader = { read: () => Promise<{ done: boolean }> };

/**
 * `transport` with each stream it opens, and each stream read from its incoming queues,
 * counted in `counter`. Datagrams are counted by the caller. Other members pass through.
 */
export function countStreams<T extends WebTransportLike>(transport: T, counter: TransportCounter): T {
  const patched = new WeakSet<object>();
  const countReads = (queue: unknown): void => {
    if (typeof queue !== 'object' || queue === null || patched.has(queue)) return;
    const q = queue as { getReader?: (...args: unknown[]) => Reader };
    if (typeof q.getReader !== 'function') return;
    patched.add(queue);
    const getReader = q.getReader.bind(queue);
    q.getReader = (...args: unknown[]) => {
      const reader = getReader(...args);
      const read = reader.read.bind(reader);
      // The caller gets the same promise: counting adds no step to its reads.
      reader.read = () => {
        const result = read();
        result.then((r) => { if (!r.done) counter.streamsOpened++; }, () => {});
        return result;
      };
      return reader;
    };
  };
  return new Proxy(transport, {
    get(target, prop) {
      const value: unknown = Reflect.get(target, prop);
      if (prop === 'createUnidirectionalStream' || prop === 'createBidirectionalStream') {
        if (typeof value !== 'function') return value;
        return (...args: unknown[]) => {
          const opened = (value as (...a: unknown[]) => Promise<unknown>).apply(target, args);
          opened.then(() => { counter.streamsOpened++; }, () => {});
          return opened;
        };
      }
      if (prop === 'incomingUnidirectionalStreams' || prop === 'incomingBidirectionalStreams') {
        countReads(value);
        return value;
      }
      return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(target) : value;
    },
  });
}
