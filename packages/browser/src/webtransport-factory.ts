/**
 * Browser WebTransport factory for @openmoq/player.
 *
 * Creates a `createTransport` factory that the player calls with a URL
 * to get a ready WebTransport connection. Handles cert hash pinning
 * for local development with self-signed certificates and MOQT version
 * negotiation via WT-Available-Protocols.
 *
 * Usage:
 * ```ts
 * const player = new MoqtPlayer({
 *   url: relayUrl,
 *   namespace,
 *   createTransport: createWebTransport({ certHash, draftVersion: 14 }),
 *   createConnection: () => new MoqtConnection(14),
 *   ...
 * });
 * ```
 *
 * @see draft-ietf-moq-transport-16 §3.1 (WebTransport + WT-Available-Protocols)
 * @module
 */

import type { WebTransportLike } from '@openmoq/webtransport';

/**
 * Auto mode's offer, newest first. A server may pick any offered draft whatever
 * the order, so draft 16 is offered only after this offer is refused.
 */
const AUTO_PROTOCOLS = ['moqt-22', 'moqt-18'];
/** Auto mode's second offer, for servers without draft 18 or 22. */
const AUTO_FALLBACK_PROTOCOLS = ['moqt-16'];

/** Options for creating the WebTransport factory. */
export interface WebTransportFactoryOptions {
  /** Cancels startup only; after readiness the caller owns transport shutdown. */
  readonly signal?: AbortSignal;
  /**
   * SHA-256 certificate hash as ArrayBuffer for self-signed certs.
   * Passed to `serverCertificateHashes` in the WebTransport constructor.
   */
  readonly certHash?: ArrayBuffer;

  /**
   * MOQT draft version for protocol negotiation.
   *
   * Sets the `protocols` option on the WebTransport constructor, which
   * sends the `WT-Available-Protocols` header to the server. The server
   * selects a protocol and the result is available on `transport.protocol`.
   *
   * - 22 → `["moqt-22"]`
   * - 18 → `["moqt-18"]`
   * - 16 → `["moqt-16"]`
   * - 14 → no protocols sent (h3 ALPN fallback, in-band CLIENT_SETUP negotiation)
   * - undefined → `["moqt-22", "moqt-18"]`, the server picks; if refused, `["moqt-16"]`, then no offer
   *
   * @see draft-ietf-moq-transport-16 §3.1 (version negotiation)
   * @see W3C WebTransport §3.3 (WT-Available-Protocols)
   */
  readonly draftVersion?: 14 | 16 | 18 | 22;

  /**
   * Congestion-control preference for the WebTransport constructor. A hint the
   * browser may ignore; what it applied is reported as `congestionControl` on
   * the returned transport.
   */
  readonly congestionControl?: 'default' | 'throughput' | 'low-latency';
}

/** A hint for one connect. */
export interface TransportConnectHint {
  /** Offer only this draft, as a pin does. Ignored when the factory pins a draft. */
  readonly draftVersion?: 14 | 16 | 18 | 22;
}

/**
 * Create a `createTransport` factory for the player config.
 *
 * Returns an async function that creates and awaits a WebTransport connection.
 * The player calls this with the constructed URL.
 *
 * @param options - Optional cert hash and draft version.
 * @returns Factory function: `(url: string, hint?) => Promise<WebTransportLike>`
 */
export function createWebTransport(
  options?: WebTransportFactoryOptions,
): (url: string, hint?: TransportConnectHint) => Promise<WebTransportLike> {
  return async (url: string, hint?: TransportConnectHint): Promise<WebTransportLike> => {
    const draftVersion = options?.draftVersion ?? hint?.draftVersion;
    if (!/^https:\/\//i.test(url)) {
      const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(url)?.[1];
      throw new Error(
        'Relay URL must be an https:// WebTransport endpoint, got '
        + (scheme ? `${scheme}://` : `"${url}"`),
      );
    }
    // Build options as a plain object — WebTransportOptions varies by environment.
    const buildOpts = (protocols: readonly string[] | undefined): any => {
      const opts: any = {};
      if (options?.certHash) {
        opts.serverCertificateHashes = [{
          algorithm: 'sha-256',
          value: options.certHash,
        }];
      }
      if (options?.congestionControl) opts.congestionControl = options.congestionControl;
      if (protocols) opts.protocols = [...protocols];
      return opts;
    };
    // Protocol negotiation via WT-Available-Protocols (§3.1). Draft-15+ use
    // "moqt-{N}". Draft-14 offers nothing: over WebTransport servers reject
    // "moq-00", so it relies on h3 ALPN and the CLIENT_SETUP version list (§9.3).
    const firstProtocols: readonly string[] | undefined =
      draftVersion && draftVersion >= 15 ? [`moqt-${draftVersion}`]
      : !draftVersion ? AUTO_PROTOCOLS
      : undefined;

    const failureDetail = (err: unknown, protocols?: string[]): string => {
      const wte = err as { source?: string; streamErrorCode?: number; message?: string };
      return [
        wte.message ?? 'unknown',
        wte.source ? `source=${wte.source}` : '',
        wte.streamErrorCode != null ? `code=${wte.streamErrorCode}` : '',
        protocols ? `protocols=[${protocols.join(',')}]` : '',
      ].filter(Boolean).join(' | ');
    };

    const attempt = async (protocols: readonly string[] | undefined) => {
      if (options?.signal?.aborted) throw options.signal.reason;
      const opts = buildOpts(protocols);
      const transport = new WebTransport(url, opts);
      // Park `closed`: when `ready` rejects, `closed` rejects too, and an
      // unobserved rejection spams the console on strict UAs (Safari).
      (transport as any).closed?.catch?.(() => {});
      const connectStart = performance.now();
      const signal = options?.signal;
      if (signal) {
        let rejectAbort!: (error: unknown) => void;
        const cancelled = new Promise<never>((_, reject) => { rejectAbort = reject; });
        const onAbort = () => {
          try { transport.close(); } catch { /* ready may already have failed */ }
          rejectAbort(signal.reason);
        };
        signal.addEventListener('abort', onAbort, { once: true });
        try {
          if (signal.aborted) onAbort();
          await Promise.race([transport.ready, cancelled]);
          if (signal.aborted) throw signal.reason;
        } finally { signal.removeEventListener('abort', onAbort); }
      } else {
        await transport.ready;
      }
      if (draftVersion === 22 && (transport as unknown as { protocol?: string }).protocol !== 'moqt-22') {
        transport.close();
        throw new Error('WebTransport did not negotiate moqt-22 (draft-22 section 6.2.1)');
      }
      return { transport, handshakeRttMs: performance.now() - connectStart };
    };

    let connected: Awaited<ReturnType<typeof attempt>>;
    try {
      connected = await attempt(firstProtocols);
    } catch (err) {
      if (options?.signal?.aborted) throw options.signal.reason;
      const detail = failureDetail(err, firstProtocols ? [...firstProtocols] : undefined);
      if (!firstProtocols || draftVersion === 22) {
        throw new Error(`WebTransport connection failed: ${detail}`);
      }
      // Draft-16+ negotiate the version only via WT-Protocol. A session
      // without it leaves the server with no draft, and a draft-18 uni
      // control stream on such a session is a protocol violation (moqx
      // segfaults on it). So an explicit 16/18 pin never retries bare.
      if (draftVersion && draftVersion >= 15) {
        throw new Error(`WebTransport connection failed: ${detail}`);
      }
      // Auto mode offers draft 16 next. Strict UAs (Safari 26) fail the session
      // when WT-Available-Protocols negotiation does not complete, so a last
      // attempt offers nothing; it has no transport.protocol, so the adapter
      // uses its default draft.
      try {
        connected = await attempt(AUTO_FALLBACK_PROTOCOLS);
      } catch (fallbackErr) {
        if (options?.signal?.aborted) throw options.signal.reason;
        try {
          connected = await attempt(undefined);
        } catch (retryErr) {
          if (options?.signal?.aborted) throw options.signal.reason;
          throw new Error(
            `WebTransport connection failed: ${detail} ` +
            `(retry with protocols=[${AUTO_FALLBACK_PROTOCOLS.join(',')}] failed: ${failureDetail(fallbackErr)}; ` +
            `retry without protocols also failed: ${failureDetail(retryErr)})`,
          );
        }
      }
    }
    const { transport, handshakeRttMs } = connected;
    const wt = transport as unknown as WebTransportLike;

    // Return a thin wrapper that adds handshakeRttMs without mutating
    // the original WebTransport object (which may freeze properties).
    const wrappedTransport = {
      get handshakeRttMs() { return handshakeRttMs; },
      createBidirectionalStream: () => wt.createBidirectionalStream(),
      createUnidirectionalStream: () => (transport as any).createUnidirectionalStream(),
      async resetSendStream(
        writer: WritableStreamDefaultWriter<Uint8Array>,
        reason: unknown,
        pendingFin?: Promise<void>,
      ): Promise<void> {
        try {
          await writer.abort(reason);
        } catch (error) {
          if (error !== reason || !pendingFin) throw error;
          // W3C WebTransport §7.4 rejects PendingOperation with the abort
          // signal's reason only AFTER the underlying reset fulfills. When a
          // FIN is pending, Web Streams propagates that rejection to abort().
          // This is reset evidence for WebTransport, not for arbitrary sinks.
          const resetFin = await pendingFin.then(() => false, (finError) => finError === reason);
          if (!resetFin) throw error;
        }
      },
      get incomingUnidirectionalStreams() { return wt.incomingUnidirectionalStreams; },
      // draft-18 inbound request streams (e.g. a publisher's PUBLISH, §10.10)
      // arrive as peer-initiated bidi streams; surface them when present.
      get incomingBidirectionalStreams() { return (transport as any).incomingBidirectionalStreams; },
      get datagrams() { return wt.datagrams; },
      close: (info: Parameters<WebTransportLike['close']>[0]) => wt.close(info),
      get closed() { return wt.closed; },
    };

    const protocol = (transport as any).protocol as string | undefined;
    const congestionControl = (transport as any).congestionControl as string | undefined;
    // Absent when unsupported, so callers can tell that from empty stats.
    const getStats = (transport as WebTransportLike).getStats;
    return {
      ...(protocol !== undefined ? { protocol } : {}),
      ...(congestionControl !== undefined ? { congestionControl } : {}),
      ...(getStats ? { getStats: () => getStats.call(transport) } : {}),
      ...wrappedTransport,
    } satisfies WebTransportLike;
  };
}
