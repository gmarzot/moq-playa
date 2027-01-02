import { describe, expect, it, vi } from 'vitest';
import { createControlCodec } from '@openmoq/transport';
import { IncomingUniRouter, type RoutedIncomingUniStream } from './incoming-uni.js';
import { flush } from '../testkit/stream-sim.js';

const setup = createControlCodec(18).encode({ type: 'SETUP', setupOptions: new Map() });

function controlledStream(options: { cancelResult?: Promise<void> } = {}): {
  stream: ReadableStream<Uint8Array>;
  push(chunk: Uint8Array): void;
  close(): void;
  error(reason: Error): void;
  cancelled(): boolean;
} {
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  let wasCancelled = false;
  const stream = new ReadableStream<Uint8Array>({
    start(value) { controller = value; },
    cancel() { wasCancelled = true; return options.cancelResult; },
  });
  return {
    stream,
    push: (chunk) => controller.enqueue(chunk),
    close: () => controller.close(),
    error: (reason) => controller.error(reason),
    cancelled: () => wasCancelled,
  };
}

function streamSource(): {
  source: ReadableStream<ReadableStream<Uint8Array>>;
  push(stream: ReadableStream<Uint8Array>): void;
  close(): void;
  cancelled(): boolean;
} {
  let controller!: ReadableStreamDefaultController<ReadableStream<Uint8Array>>;
  let wasCancelled = false;
  return {
    source: new ReadableStream({
      start(value) { controller = value; },
      cancel() { wasCancelled = true; },
    }),
    push: (stream) => controller.enqueue(stream),
    close: () => controller.close(),
    cancelled: () => wasCancelled,
  };
}

async function readAll(stream: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  for await (const chunk of stream) chunks.push(chunk);
  const out = new Uint8Array(chunks.reduce((length, chunk) => length + chunk.length, 0));
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

function handlers() {
  const data: RoutedIncomingUniStream[] = [];
  const setups: Uint8Array[] = [];
  const violations: string[] = [];
  const transportErrors: Error[] = [];
  return {
    data,
    setups,
    violations,
    transportErrors,
    callbacks: {
      onSetup: async (stream: ReadableStream<Uint8Array>) => { setups.push(await readAll(stream)); },
      onData: (stream: RoutedIncomingUniStream) => { data.push(stream); },
      onViolation: (reason: string) => { violations.push(reason); },
      onTransportError: (error: Error) => { transportErrors.push(error); },
    },
  };
}

describe('IncomingUniRouter', () => {
  it('holds early Object streams until a fragmented SETUP is accepted', async () => {
    const input = streamSource();
    const h = handlers();
    const router = new IncomingUniRouter(h.callbacks);
    const ready = router.start(input.source);

    const object = controlledStream();
    object.push(new Uint8Array([0x10, 0x01]));
    input.push(object.stream);
    await flush();
    expect(h.data).toEqual([]);

    const control = controlledStream();
    input.push(control.stream);
    control.push(setup.subarray(0, 1));
    await flush();
    expect(h.setups).toEqual([]);
    control.push(setup.subarray(1));
    control.close();

    await ready;
    expect(h.setups).toEqual([setup]);
    expect(h.data).toEqual([]);

    router.releaseData();
    expect(h.data).toHaveLength(1);
    expect(h.data[0]!.prefix).toEqual(new Uint8Array([0x10, 0x01]));
    expect(h.data[0]!.source).toBe(object.stream);
    expect(h.violations).toEqual([]);
  });

  it('aborts locally without reporting a peer protocol violation', async () => {
    const input = streamSource();
    const h = handlers();
    const router = new IncomingUniRouter(h.callbacks);
    const ready = router.start(input.source);
    const object = controlledStream();
    input.push(object.stream);
    object.push(new Uint8Array([0x10, 0x01]));
    await flush();

    const failure = new Error('local SETUP write failed');
    router.abort(failure);

    await expect(ready).rejects.toBe(failure);
    await flush();
    expect(object.cancelled()).toBe(true);
    expect(input.cancelled()).toBe(true);
    expect(h.violations).toEqual([]);
    expect(h.transportErrors).toEqual([]);
  });

  it('retires child work without cancelling the transport-owned source', async () => {
    const input = streamSource();
    const h = handlers();
    const router = new IncomingUniRouter(h.callbacks);
    const ready = router.start(input.source);
    const pending = controlledStream();
    input.push(pending.stream);
    await flush();

    const failure = new Error('session terminated');
    router.retire(failure);

    await expect(ready).rejects.toBe(failure);
    await flush();
    expect(pending.cancelled()).toBe(true);
    expect(input.cancelled()).toBe(false);
    input.close();
  });

  it('cancels a stream whose type is still pending when aborted', async () => {
    const input = streamSource();
    const h = handlers();
    const router = new IncomingUniRouter(h.callbacks);
    const ready = router.start(input.source);
    const pending = controlledStream();
    input.push(pending.stream);
    await flush();

    const failure = new Error('session terminated');
    router.abort(failure);

    await expect(ready).rejects.toBe(failure);
    await flush();
    expect(pending.cancelled()).toBe(true);
    expect(h.data).toEqual([]);
    expect(h.violations).toEqual([]);
  });

  it('rejects a second SETUP stream', async () => {
    const input = streamSource();
    const h = handlers();
    const router = new IncomingUniRouter(h.callbacks);
    const ready = router.start(input.source);

    for (let i = 0; i < 2; i++) {
      const control = controlledStream();
      input.push(control.stream);
      control.push(setup);
      control.close();
      if (i === 0) await ready;
    }
    await flush();

    expect(h.violations).toEqual([expect.stringMatching(/more than one SETUP/)]);
  });

  it('reports a second SETUP before its cancellation settles', async () => {
    const input = streamSource();
    const h = handlers();
    const router = new IncomingUniRouter(h.callbacks);
    const ready = router.start(input.source);
    const control = controlledStream();
    input.push(control.stream);
    control.push(setup);
    control.close();
    await ready;

    const duplicate = controlledStream({ cancelResult: new Promise<void>(() => {}) });
    input.push(duplicate.stream);
    duplicate.push(setup);
    await flush();

    expect(duplicate.cancelled()).toBe(true);
    expect(h.violations).toEqual([expect.stringMatching(/more than one SETUP/)]);
  });

  it('rejects unknown stream types instead of treating them as data', async () => {
    const input = streamSource();
    const h = handlers();
    const router = new IncomingUniRouter(h.callbacks);
    const ready = router.start(input.source);
    const unknown = controlledStream();
    input.push(unknown.stream);
    unknown.push(new Uint8Array([0x08]));

    await expect(ready).rejects.toThrow(/unknown draft-18/);
    expect(h.violations).toEqual([expect.stringMatching(/unknown draft-18/)]);
    expect(h.data).toEqual([]);
    expect(input.cancelled()).toBe(false);
    input.close();
  });

  it('reports an unknown stream type before its cancellation settles', async () => {
    const input = streamSource();
    const h = handlers();
    const router = new IncomingUniRouter(h.callbacks);
    void router.start(input.source).catch(() => {});
    const unknown = controlledStream({ cancelResult: new Promise<void>(() => {}) });
    input.push(unknown.stream);
    unknown.push(new Uint8Array([0x08]));
    await flush();

    expect(unknown.cancelled()).toBe(true);
    expect(h.violations).toEqual([expect.stringMatching(/unknown draft-18/)]);
  });

  it('rejects a clean FIN before the required stream type', async () => {
    const input = streamSource();
    const h = handlers();
    const router = new IncomingUniRouter(h.callbacks);
    const ready = router.start(input.source);
    const empty = controlledStream();
    input.push(empty.stream);
    empty.close();

    await expect(ready).rejects.toThrow(/FIN received before stream type/);
    expect(h.data).toEqual([]);
    expect(h.violations).toEqual([expect.stringMatching(/FIN received before stream type/)]);
  });

  it('routes RESET_STREAM before the type through the data lifecycle', async () => {
    const input = streamSource();
    const h = handlers();
    const router = new IncomingUniRouter(h.callbacks);
    const ready = router.start(input.source);
    const reset = controlledStream();
    const resetError = Object.assign(new Error('cancelled'), { streamErrorCode: 1 });
    input.push(reset.stream);
    reset.error(resetError);
    await flush();

    const control = controlledStream();
    input.push(control.stream);
    control.push(setup);
    control.close();
    await ready;
    router.releaseData();

    expect(h.data).toHaveLength(1);
    await expect(h.data[0]!.reader.read()).rejects.toBe(resetError);
    expect(h.violations).toEqual([]);
  });

  it('rejects a clean FIN in the middle of a multi-byte stream type', async () => {
    const input = streamSource();
    const h = handlers();
    const router = new IncomingUniRouter(h.callbacks);
    const ready = router.start(input.source);
    const partial = controlledStream();
    input.push(partial.stream);
    partial.push(setup.subarray(0, 1));
    partial.close();

    await expect(ready).rejects.toThrow(/FIN received mid-type/);
    expect(h.violations).toEqual([expect.stringMatching(/FIN received mid-type/)]);
  });

  it('with no bound, holds and routes 100 streams on either side of SETUP', async () => {
    const input = streamSource();
    const h = handlers();
    const router = new IncomingUniRouter(h.callbacks);
    const ready = router.start(input.source);
    for (let i = 0; i < 50; i++) {
      const early = controlledStream();
      input.push(early.stream);
      early.push(new Uint8Array([0x10, 0x01]));
    }
    const control = controlledStream();
    input.push(control.stream);
    control.push(setup);
    control.close();
    await ready;
    router.releaseData();

    // A stall's backlog: streams surfaced before their first bytes are readable.
    const late = Array.from({ length: 50 }, () => controlledStream());
    for (const s of late) input.push(s.stream);
    await flush();
    for (const s of late) s.push(new Uint8Array([0x10, 0x01]));

    await vi.waitFor(() => expect(h.data).toHaveLength(100));
    expect(h.violations).toEqual([]);
  });

  it('at the bound after SETUP, intake waits for a classification, then routes every stream', async () => {
    const input = streamSource();
    const h = handlers();
    const router = new IncomingUniRouter(h.callbacks, { maxPendingStreams: 2 });
    const ready = router.start(input.source);
    const control = controlledStream();
    input.push(control.stream);
    control.push(setup);
    control.close();
    await ready;
    router.releaseData();

    const [a, b, c] = [controlledStream(), controlledStream(), controlledStream()];
    input.push(a.stream);
    input.push(b.stream);
    input.push(c.stream);
    await flush();
    expect([a.stream.locked, b.stream.locked, c.stream.locked]).toEqual([true, true, false]);

    a.push(new Uint8Array([0x10]));
    await vi.waitFor(() => expect(c.stream.locked).toBe(true));
    b.push(new Uint8Array([0x10]));
    c.push(new Uint8Array([0x10]));

    await vi.waitFor(() => expect(h.data).toHaveLength(3));
    expect(h.violations).toEqual([]);
    expect([a, b, c].some((s) => s.cancelled())).toBe(false);
  });

  it('data held at the bound after SETUP waits for releaseData()', async () => {
    const input = streamSource();
    const h = handlers();
    const router = new IncomingUniRouter(h.callbacks, { maxPendingStreams: 1 });
    const ready = router.start(input.source);
    const control = controlledStream();
    input.push(control.stream);
    control.push(setup);
    control.close();
    await ready;

    const held = controlledStream();
    input.push(held.stream);
    held.push(new Uint8Array([0x10]));
    await flush();
    const next = controlledStream();
    input.push(next.stream);
    next.push(new Uint8Array([0x10]));
    await flush();
    expect(next.stream.locked).toBe(false);

    router.releaseData();
    await vi.waitFor(() => expect(h.data).toHaveLength(2));
    expect(h.violations).toEqual([]);
    expect(next.cancelled()).toBe(false);
  });

  it('at the bound before SETUP, cancels an extra data stream and still completes SETUP', async () => {
    const input = streamSource();
    const h = handlers();
    const abandoned: string[] = [];
    const router = new IncomingUniRouter(
      { ...h.callbacks, onAbandoned: (reason) => { abandoned.push(reason); } },
      { maxPendingStreams: 1 },
    );
    const ready = router.start(input.source);
    const first = controlledStream();
    input.push(first.stream);
    first.push(new Uint8Array([0x10]));
    await flush();
    const second = controlledStream();
    input.push(second.stream);
    second.push(new Uint8Array([0x10]));
    await flush();
    expect(second.cancelled()).toBe(true);
    expect(abandoned).toEqual([expect.stringMatching(/before SETUP cancelled/)]);

    const control = controlledStream();
    input.push(control.stream);
    control.push(setup);
    control.close();
    await ready;
    router.releaseData();
    expect(h.data).toHaveLength(1);
    expect(h.violations).toEqual([]);
  });

  it('surfaces stream-source failures separately from protocol violations', async () => {
    const failure = new Error('accept failed');
    const h = handlers();
    const source = new ReadableStream<ReadableStream<Uint8Array>>({
      start(controller) { controller.error(failure); },
    });
    const router = new IncomingUniRouter(h.callbacks);

    await expect(router.start(source)).rejects.toBe(failure);
    expect(h.transportErrors).toEqual([failure]);
    expect(h.violations).toEqual([]);
  });

  it('validates its bound before owning a stream source', () => {
    expect(() => new IncomingUniRouter(handlers().callbacks, { maxPendingStreams: 0 })).toThrow(RangeError);
    expect(() => new IncomingUniRouter(handlers().callbacks, { maxPendingStreams: 1.5 })).toThrow(RangeError);
  });

  it('can only start once', () => {
    const input = streamSource();
    const router = new IncomingUniRouter(handlers().callbacks);
    void router.start(input.source);
    expect(() => router.start(input.source)).toThrow(/only be called once/);
  });
});
