/**
 * One broadcast generation, session-local and DOM-free.
 *
 * Everything a broadcast touches — the connection, the media publisher, and
 * the alias allocator — is captured HERE at construction, never read from a
 * mutable global. Lifecycle callbacks are identity-guarded: once a
 * generation is retired (stop, or replacement by a new broadcast), a
 * delayed `onSubscribe` from its session can no longer accept
 * subscriptions or consume aliases, and a delayed `onClose` can no longer
 * stop or mutate the replacement generation.
 */
import { RequestError, RequestError18 } from '@openmoq/transport';
import { RequestError22, isDraft22, isRequestStreamDraft } from '@openmoq/transport';
import { writeLocation, locationEncodingLength } from '@openmoq/transport';
import type { Fetch, TrackStatus as TrackStatusMessage } from '@openmoq/transport';
import { acceptCatalogSubscribe, buildCatalogPayload, publishCatalogGroup } from './catalog-publisher.js';
import type { BroadcastCatalogParams } from './catalog-publisher.js';
import { MediaPublisher } from './media-publisher.js';
import type { MediaPublishConnection, MediaPublisherOptions } from './media-publisher.js';

/** The subset of MoqtConnection a broadcast generation uses. */
/**
 * The wait a refusal's Retry Interval asks for, in ms: its minimum delay plus
 * one on the wire, at least a second. Null when it may not be retried.
 */
export function refusalRetryDelayMs(retryInterval: bigint | number | undefined): number | null {
  if (retryInterval === undefined || BigInt(retryInterval) === 0n) return null;
  return Math.max(Number(BigInt(retryInterval) - 1n), 1_000);
}

export interface BroadcastSessionConnection extends MediaPublishConnection {
  acceptSubscribe(requestId: unknown, alias: unknown, options?: {
    parameters?: Map<bigint, unknown[]>; trackProperties?: Map<bigint, bigint[]>;
  }): Promise<void>;
  rejectSubscribe(requestId: unknown, errorCode: unknown, reason: string): Promise<void>;
  /** Terminal for a subscription accepted but not servable (catalog transaction). */
  publishDone(requestId: unknown, statusCode: unknown, reason: string): Promise<void>;
  close(): Promise<void>;
  acceptFetch(requestId: bigint, options?: { endLocation?: { group: bigint; object: bigint } }): Promise<void>;
  rejectFetch(requestId: bigint, errorCode: bigint, reason: string): Promise<void>;
  acceptTrackStatus(requestId: bigint, options: { parameters: Map<bigint, unknown[]> }): Promise<void>;
  rejectTrackStatus(requestId: bigint, errorCode: bigint, reason: string): Promise<void>;
  openFetchStream(requestId: bigint): Promise<bigint>;
  /** Draft-22: the fill stream for a SUBSCRIBE that carried FILL_PARAMETERS (§3.4). */
  openFillStream(requestId: bigint): Promise<bigint>;
  sendFetchObject(streamId: bigint, fields: {
    groupId: bigint; subgroupId: bigint; objectId: bigint; publisherPriority: number; payload: Uint8Array;
  }): Promise<void>;
  sendFetchEndOfRange(streamId: bigint, nonExistent: boolean, groupId: bigint, objectId: bigint): Promise<void>;
  closeFetchStream(streamId: bigint): Promise<void>;
  /** The standalone range of a Joining FETCH, from the Joining Location; throws without one. */
  resolveJoiningFetch(requestId: bigint): {
    startLocation: { group: bigint; object: bigint }; endLocation: { group: bigint; object: bigint };
  };
}

/** Catalog publisher priority on every path (live, FETCH, fill): level with audio (64), ahead of video (128). */
const CATALOG_PRIORITY = 64;
/** FETCH parameter carrying the requested Group Order; 2 is Descending. */
const GROUP_ORDER_PARAM = 0x22n;
/** SUBSCRIBE_OK / REQUEST_UPDATE_OK parameter carrying the Largest Location (§10.2.11). */
const LARGEST_OBJECT_PARAM = 0x09n;
/** Draft-22 SUBSCRIBE parameter asking for a fill of the current range (§3.4). */
const FILL_PARAMETERS = 0x23n;
/** Track Property: subscribers may send NEW_GROUP_REQUEST (§12.6). */
const DYNAMIC_GROUPS_PROPERTY = 0x30n;
/** PUBLISH_DONE TRACK_ENDED, "the track is no longer being published" (§10.11);
 *  0x2 in the draft-18 and the draft-14/16 tables alike. */
const TRACK_ENDED = 0x2n;
const END_SUBSCRIPTIONS_MS = 500;

/** Requests the session receives and how it answers them, for the `requests` metric sets. */
export interface RequestLog {
  received(kind: IncomingRequestKind, requestId: bigint): void;
  /** `errorCode` for a REQUEST_ERROR; absent for a success. */
  answered(kind: IncomingRequestKind, requestId: bigint, errorCode?: bigint): void;
}

export type IncomingRequestKind = 'subscribe' | 'fetch' | 'track-status';

export interface BroadcastSessionOptions {
  catalog: BroadcastCatalogParams;
  /** Counts the requests this session receives and answers. */
  requests?: RequestLog;
  /** The namespace this broadcast publishes, one element per field. A SUBSCRIBE
   *  for any other namespace is refused; without it, none is checked. */
  namespace?: readonly Uint8Array[];
  /** MediaPublisher options; `draft` (the negotiated draft) also selects the
   *  catalog subgroup's wire flags. */
  publisher: MediaPublisherOptions;
  log: (message: string) => void;
  /** Grace window for a normal shutdown drain before the connection is
   *  hard-closed (which unblocks any permanently stalled write). */
  shutdownGraceMs?: number;
  /** The catalog went out — the broadcast is live (UI hook). */
  onCatalogPublished?: (bytes: number) => void;
  /** Catalog re-emission period, a cache refresh only (MSF-01 §5): late
   *  viewers get the latest catalog by FETCH. Default 0, disabled. */
  catalogIntervalMs?: number;
  /**
   * How viewers get the catalog. `both` (default): the current catalog goes
   * out on each catalog subscription, and FETCH is served too. `fetch`: the
   * subscription carries nothing; FETCH only (draft-16/18). `subscribe`: on
   * the subscription only; catalog FETCH is refused.
   */
  catalogDelivery?: 'both' | 'fetch' | 'subscribe';
  /** Each successful re-emission, for a verbose UI. Not called for the first
   *  catalog, which reports through onCatalogPublished. */
  onCatalogReemitted?: (bytes: number) => void;
  /**
   * Resolves once the catalog can be built (CMAF: its init segments exist).
   * A catalog SUBSCRIBE waits for it; a rejection answers the request with
   * REQUEST_ERROR. Absent: always ready.
   */
  catalogReady?: () => Promise<void>;
  /**
   * Draft-18: the catalog group an earlier session of this broadcast published,
   * with its bytes. A catalog that builds to the same bytes keeps that group,
   * so a relay's cached copy stays the current catalog.
   */
  carriedCatalog?: CarriedCatalog;
  /** Draft-18: the current catalog group and its bytes, whenever they change. */
  onCatalogGroup?: (catalog: CarriedCatalog) => void;
  /** Draft-18: video advertises DYNAMIC_GROUPS and honours NEW_GROUP_REQUEST. */
  dynamicGroups?: boolean;
  /** THIS generation's session closed while it was still current (UI hook).
   *  Never invoked for a retired generation — a superseded session must not
   *  stop its replacement. */
  onSessionClosed?: (error?: number, reason?: string) => void;
}

const DEFAULT_SHUTDOWN_GRACE_MS = 2000;
/** Bound on the connection close itself — a close() that never settles must
 *  not wedge the shutdown either. */
const CLOSE_DEADLINE_MS = 1000;
/** Final window granted to publication work after the close, which SHOULD
 *  have rejected any held write. If it did not, the work is ABANDONED
 *  (it never rejects, so abandoning it surfaces nothing). */
const POST_CLOSE_DEADLINE_MS = 250;

/** A published catalog group and the bytes of its Object 0. */
export interface CarriedCatalog {
  readonly group: bigint;
  readonly payload: Uint8Array;
}

/** A track's MoQT subscription as the broadcaster serves it. */
export type TrackStatus =
  | {
    readonly state: 'none';
    /** Why the last subscription for the track ended, if one did. */
    readonly ended?: string;
  }
  | {
    readonly state: 'live';
    readonly requestId: bigint;
    readonly alias: bigint;
    /** Forward State (§5.1). */
    readonly forward: boolean;
    /** Accepted, but the publisher has retired the track: nothing is produced. */
    readonly fault: boolean;
  };

export class BroadcastSession {
  readonly publisher: MediaPublisher;
  private readonly connection: BroadcastSessionConnection;
  private readonly opts: BroadcastSessionOptions;
  private readonly wrapInt: (n: bigint) => unknown;
  /** Per-generation alias space — a restart starts a fresh allocator. */
  private nextAlias = 1n;
  private retired = false;
  /** endSubscriptions() has begun: new SUBSCRIBEs are ignored. */
  private ending = false;
  /** Re-emission timer for the catalog track. */
  private catalogTimer: ReturnType<typeof setInterval> | null = null;
  /** Last catalog group ID issued, and the current one: its Object 0 is the catalog. */
  private catalogGroupIssued: bigint | null = null;
  private catalogGroup: bigint | null = null;
  /** Draft-18: the current group's bytes, once built. */
  private catalogPayload: Uint8Array | null = null;
  /** The track each SUBSCRIBE serves, by request ID. A track may have several (§3.1). */
  private readonly subscribedTrack = new Map<bigint, string>();
  /** Per accepted request: its alias and Forward State. */
  private readonly aliasOf = new Map<bigint, bigint>();
  private readonly forwardOf = new Map<bigint, boolean>();
  /** Per track: why its last subscription ended. */
  private readonly endedReason = new Map<string, string>();
  /** Session-owned in-flight work (catalog publication) that shutdown()
   *  must account for. */
  private readonly pendingWork = new Set<Promise<void>>();
  /** Single-flight shutdown. */
  private shutdownPromise: Promise<void> | null = null;

  constructor(connection: BroadcastSessionConnection, opts: BroadcastSessionOptions) {
    // Validate before anything is constructed or any wire work can start.
    if (opts.shutdownGraceMs !== undefined) {
      assertPositiveFinite(opts.shutdownGraceMs, 'shutdownGraceMs');
    }
    this.connection = connection;
    this.opts = opts;
    this.wrapInt = opts.publisher.wrapInt;
    this.publisher = new MediaPublisher(connection, opts.publisher);
    // Group IDs keep increasing across this broadcast's sessions.
    if (opts.carriedCatalog) this.catalogGroupIssued = opts.carriedCatalog.group;
    // Draft-16/18: the catalog exists from the start, so FETCH and TRACK_STATUS find it
    // without a subscription; on draft-18 SUBSCRIBE_OK reports it too.
    if (opts.publisher.draft !== 14) this.catalogGroup = this.nextCatalogGroup();
  }

  /** The track's subscriptions, by request ID. */
  private requestsFor(track: string): bigint[] {
    return [...this.subscribedTrack].filter(([, t]) => t === track).map(([requestId]) => requestId);
  }

  /** Aliases of the accepted catalog subscriptions that are forwarding. */
  private catalogAliases(): bigint[] {
    const aliases: bigint[] = [];
    for (const [requestId, track] of this.subscribedTrack) {
      const alias = this.aliasOf.get(requestId);
      if (track === 'catalog' && alias !== undefined && this.forwardOf.get(requestId) !== false) aliases.push(alias);
    }
    return aliases;
  }

  /** Publish one catalog group on every forwarding catalog subscription. Rejects only
   *  when it reached none, so a group some subscriber holds is always recorded. */
  private async publishCatalogEverywhere(payload: Uint8Array, groupId: bigint): Promise<void> {
    const opts = { draft: this.opts.publisher.draft, groupId, publisherPriority: CATALOG_PRIORITY };
    const aliases = this.catalogAliases();
    const results = await Promise.allSettled(aliases.map((alias) =>
      publishCatalogGroup(this.connection as never, alias, payload, opts)));
    const failed = results.flatMap((r, i) => (r.status === 'rejected' ? [[aliases[i]!, r.reason] as const] : []));
    if (failed.length > 0 && failed.length === aliases.length) throw failed[0]![1];
    for (const [alias, reason] of failed) {
      this.safeLog(`Catalog group ${groupId} not sent on alias ${alias}: ${(reason as Error)?.message ?? reason}`);
    }
  }

  /** Wall-clock group IDs, kept strictly increasing. */
  private nextCatalogGroup(): bigint {
    const now = BigInt(Date.now());
    const last = this.catalogGroupIssued;
    this.catalogGroupIssued = last !== null && now <= last ? last + 1n : now;
    return this.catalogGroupIssued;
  }

  private noteCatalogGroup(group: bigint): void {
    if (this.catalogGroup === null || group > this.catalogGroup) this.catalogGroup = group;
  }

  /** Draft-18 catalog bytes. The first build keeps the carried group when the bytes match. */
  private currentCatalogPayload(): Uint8Array {
    const payload = buildCatalogPayload(this.opts.catalog);
    if (this.catalogPayload === null) {
      const carried = this.opts.carriedCatalog;
      if (carried && bytesEqual(carried.payload, payload)) {
        this.catalogGroup = carried.group;
        this.safeLog(`catalog: unchanged, keeping group ${carried.group}`);
      }
      this.noteCatalogPayload(payload);
    }
    return payload;
  }

  private noteCatalogPayload(payload: Uint8Array): void {
    this.catalogPayload = payload;
    if (!this.retired) this.opts.onCatalogGroup?.({ group: this.catalogGroup!, payload });
  }

  /**
   * Re-publish the catalog on an interval, as a cache refresh, on every
   * catalog subscription. Late viewers reach the latest group by FETCH
   * ({@link handleFetch}). Best-effort: a failed re-emission is reported once
   * and the interval continues.
   */
  private startCatalogReemission(): void {
    this.stopCatalogReemission();
    const periodMs = this.opts.catalogIntervalMs ?? 0;
    if (periodMs <= 0) return;
    let reportedFailure = false;
    this.catalogTimer = setInterval(() => {
      if (this.retired || this.catalogAliases().length === 0) return;
      let payload: Uint8Array;
      try {
        payload = buildCatalogPayload(this.opts.catalog);
      } catch {
        return; // the first publish already proved the params build
      }
      const groupId = this.nextCatalogGroup();
      this.trackWork(this.publishCatalogEverywhere(payload, groupId).then(() => {
        this.noteCatalogGroup(groupId);
        if (isRequestStreamDraft(this.opts.publisher.draft) && this.catalogGroup === groupId) this.noteCatalogPayload(payload);
        if (!this.retired) this.opts.onCatalogReemitted?.(payload.byteLength);
      }).catch((err: unknown) => {
        if (reportedFailure) return;
        reportedFailure = true;
        this.safeLog(`Catalog re-emission failed: ${(err as Error)?.message ?? err}`);
      }));
    }, periodMs);
  }

  /** Stop before the connection goes away. */
  private stopCatalogReemission(): void {
    if (this.catalogTimer === null) return;
    clearInterval(this.catalogTimer);
    this.catalogTimer = null;
  }

  /** Active subscriptions to `track`. */
  subscriptionCount(track: string): number {
    return this.requestsFor(track).length;
  }

  private acceptSubscribe(
    requestId: bigint, alias: bigint, options?: Parameters<BroadcastSessionConnection['acceptSubscribe']>[2],
  ): Promise<void> {
    this.opts.requests?.answered('subscribe', requestId);
    return this.connection.acceptSubscribe(this.wrapInt(requestId), this.wrapInt(alias), options);
  }

  private rejectSubscribe(requestId: bigint, code: bigint, reason: string): Promise<void> {
    this.opts.requests?.answered('subscribe', requestId, code);
    return this.connection.rejectSubscribe(this.wrapInt(requestId), this.wrapInt(code), reason);
  }

  private acceptFetch(requestId: bigint, options: Parameters<BroadcastSessionConnection['acceptFetch']>[1]): Promise<void> {
    this.opts.requests?.answered('fetch', requestId);
    return this.connection.acceptFetch(requestId, options);
  }

  private rejectFetch(requestId: bigint, code: bigint, reason: string): Promise<void> {
    this.opts.requests?.answered('fetch', requestId, code);
    return this.connection.rejectFetch(requestId, code, reason);
  }

  private acceptTrackStatus(requestId: bigint, options: { parameters: Map<bigint, unknown[]> }): Promise<void> {
    this.opts.requests?.answered('track-status', requestId);
    return this.connection.acceptTrackStatus(requestId, options);
  }

  private rejectTrackStatus(requestId: bigint, code: bigint, reason: string): Promise<void> {
    this.opts.requests?.answered('track-status', requestId, code);
    return this.connection.rejectTrackStatus(requestId, code, reason);
  }

  /**
   * Serve an incoming SUBSCRIBE on THIS generation's connection. Synchronous
   * and void (the connection does not await its onSubscribe callback); every
   * async operation contains its own failure. Inert once retired.
   */
  handleSubscribe(
    requestId: bigint, trackName: string, parameters?: ReadonlyMap<bigint, unknown>, namespace?: readonly Uint8Array[],
  ): void {
    this.opts.requests?.received('subscribe', requestId);
    if (this.retired || this.ending) {
      this.safeLog(`Ignoring SUBSCRIBE for "${trackName}" on ${this.retired ? 'a retired' : 'an ending'} broadcast session`);
      return;
    }
    // A relay forwards a SUBSCRIBE to every publisher whose namespace is a prefix
    // of the track's (§7): a track under a longer namespace is not ours.
    if (namespace !== undefined && this.opts.namespace !== undefined && !sameNamespace(namespace, this.opts.namespace)) {
      this.safeLog(`${trackName}: SUBSCRIBE for ${describeNamespace(namespace)} refused (reqId=${requestId}): not published here`);
      this.rejectSubscribe(requestId, this.requestErrors.DOES_NOT_EXIST,
        'Track does not exist').catch((err: unknown) =>
        this.safeLog(`SUBSCRIBE reqId=${requestId}: refusal not sent: ${(err as Error)?.message ?? err}`));
      return;
    }
    const alias = this.nextAlias++;
    this.safeLog(`${trackName}: SUBSCRIBE (reqId=${requestId}, alias=${alias})`);
    const served = trackName === 'catalog' || trackName === 'video'
      || (trackName === 'audio' && !!this.opts.catalog.audio);
    const report = (err: unknown) => {
      // The relay cancelled it (logged by handleSubscribeClosed); the failure follows from that.
      if (served && !this.subscribedTrack.has(requestId)) return;
      this.safeLog(`Failed to serve "${trackName}" subscription: ${(err as Error)?.message ?? err}`);
    };
    if (served) this.subscribedTrack.set(requestId, trackName);
    const fill = isDraft22(this.opts.publisher.draft) && parameters?.has(FILL_PARAMETERS) === true;

    if (trackName === 'catalog') {
      this.whenCatalogReady(requestId, report, () => {
        const draft = this.opts.publisher.draft;
        if (isRequestStreamDraft(draft) || (draft === 16 && this.catalogDelivery === 'fetch')) {
          this.acceptCatalogAtLargest(requestId, alias, report, fill);
        } else {
          this.acceptCatalogWithObject(requestId, alias, report);
        }
      });
    } else if (trackName === 'video') {
      this.acceptSubscribe(
        requestId, alias,
        this.subscribeOkOptions(this.publisher.largestLocation('video'), this.dynamicGroups))
        .then(() => {
          if (this.retired) return; // never arm a retired generation's publisher
          if (!this.noteAccepted(requestId, alias)) return;
          this.publisher.addVideoAlias(alias);
          this.safeLog('video: SUBSCRIBE_OK');
          if (fill) this.serveUnknownFill(requestId, 'video', report);
        })
        .catch(report);
    } else if (trackName === 'audio') {
      if (!this.opts.catalog.audio) {
        // The capture has no audio track — the catalog does not advertise
        // one, and a subscription for it cannot ever be served.
        this.rejectSubscribe(requestId, 0n, 'No audio in this broadcast')
          .catch(report);
        return;
      }
      this.acceptSubscribe(
        requestId, alias,
        this.subscribeOkOptions(this.publisher.largestLocation('audio')))
        .then(() => {
          if (this.retired) return;
          if (!this.noteAccepted(requestId, alias)) return;
          this.publisher.addAudioAlias(alias);
          this.safeLog('audio: SUBSCRIBE_OK');
          if (fill) this.serveUnknownFill(requestId, 'audio', report);
        })
        .catch(report);
    } else {
      this.rejectSubscribe(requestId, 0n, `Unknown track: ${trackName}`)
        .catch(report);
    }
  }

  /** Run `serve` once the catalog can be built; if it cannot, answer with REQUEST_ERROR. */
  private whenCatalogReady(requestId: bigint, report: (err: unknown) => void, serve: () => void): void {
    const ready = this.opts.catalogReady;
    if (!ready) {
      serve();
      return;
    }
    const work = ready().then(
      () => {
        // Still ours and still wanted: the relay may have cancelled meanwhile.
        if (!this.retired && this.subscribedTrack.has(requestId)) serve();
      },
      (err: unknown) => {
        report(err);
        if (this.retired) return;
        this.rejectSubscribe(requestId, 0n,
          `catalog unavailable: ${(err as Error)?.message ?? err}`).catch(report);
      },
    );
    this.trackWork(work);
  }

  /**
   * Draft-14/16 catalog SUBSCRIBE: accept and publish the catalog on the
   * subscription. Session-owned work, tracked so shutdown() accounts for it;
   * the retired-guard keeps a stale completion from touching a replacement
   * generation's UI.
   */
  private acceptCatalogWithObject(requestId: bigint, alias: bigint, report: (err: unknown) => void): void {
    const groupId = this.nextCatalogGroup();
    this.opts.requests?.answered('subscribe', requestId);
    const work = acceptCatalogSubscribe(
      this.connection as never, requestId, alias, this.opts.catalog,
      { draft: this.opts.publisher.draft, groupId, publisherPriority: CATALOG_PRIORITY })
      .then((bytes) => {
        this.noteCatalogGroup(groupId);
        this.safeLog(`Catalog published (${bytes} bytes)`);
        this.noteAccepted(requestId, alias);
        if (!this.retired) {
          this.opts.onCatalogPublished?.(bytes);
          this.startCatalogReemission();
        }
      })
      .catch(report);
    this.trackWork(work);
  }

  private get catalogDelivery(): 'both' | 'fetch' | 'subscribe' {
    return this.opts.catalogDelivery ?? 'both';
  }

  /**
   * Draft-18/22 (or FETCH-only draft-16) catalog SUBSCRIBE: accept with the current
   * catalog as the Largest Location (§10.2.11), then, unless FETCH-only, publish
   * it on the subscription so relays that serve later viewers from their own
   * subscription hold it. FETCH retrieves the same group (MSF-01 §5).
   */
  private acceptCatalogAtLargest(
    requestId: bigint, alias: bigint, report: (err: unknown) => void, fill = false,
  ): void {
    let bytes: number;
    try {
      bytes = this.currentCatalogPayload().byteLength;
    } catch (err) {
      report(err);
      this.rejectSubscribe(requestId, 0n, 'catalog build failed')
        .catch(report);
      return;
    }
    const largest = { group: this.catalogGroup!, object: 0n };
    const work = this.acceptSubscribe(
      requestId, alias, this.subscribeOkOptions(largest))
      .then(() => {
        const fetchOnly = this.catalogDelivery === 'fetch';
        this.safeLog(`catalog: SUBSCRIBE_OK (Largest ${largest.group}/0, `
          + `${fetchOnly ? 'served by FETCH' : 'sent on the subscription'})`);
        this.noteAccepted(requestId, alias);
        if (!this.retired) {
          this.opts.onCatalogPublished?.(bytes);
          this.startCatalogReemission();
          if (!fetchOnly) this.resendCatalog();
          if (fill) this.serveCatalogFill(requestId, largest.group, report);
        }
      })
      .catch(report);
    this.trackWork(work);
  }

  /** Draft-22 catalog fill (§3.4): the current catalog group on its fill stream. */
  private serveCatalogFill(requestId: bigint, groupId: bigint, report: (err: unknown) => void): void {
    const work = (async () => {
      const payload = this.currentCatalogPayload();
      const stream = await this.connection.openFillStream(requestId);
      await this.connection.sendFetchObject(stream, {
        groupId, subgroupId: 0n, objectId: 0n, publisherPriority: CATALOG_PRIORITY, payload,
      });
      await this.connection.closeFetchStream(stream);
      this.safeLog(`catalog: fill served (reqId=${requestId}, group ${groupId})`);
    })().catch(report);
    this.trackWork(work);
  }

  /**
   * Draft-22 media fill: no history is kept, so the range up to the Largest
   * Location is answered as unknown (End of Unknown Range) and the media
   * arrives live. No Largest Location means no fill stream (§3.4).
   */
  private serveUnknownFill(requestId: bigint, track: 'video' | 'audio', report: (err: unknown) => void): void {
    const largest = this.publisher.largestLocation(track);
    if (largest === null) return;
    const work = (async () => {
      const stream = await this.connection.openFillStream(requestId);
      await this.connection.sendFetchEndOfRange(stream, false, largest.group, largest.object);
      await this.connection.closeFetchStream(stream);
      this.safeLog(`${track}: fill answered as unknown up to ${largest.group}/${largest.object} (no history kept)`);
    })().catch(report);
    this.trackWork(work);
  }

  /** From draft 18, SUBSCRIBE_OK carries LARGEST_OBJECT once the track has objects (§10.2.11),
   *  and DYNAMIC_GROUPS when the track honours NEW_GROUP_REQUEST. */
  private subscribeOkOptions(
    largest: { group: bigint; object: bigint } | null,
    dynamicGroups = false,
  ): { parameters?: Map<bigint, unknown[]>; trackProperties?: Map<bigint, bigint[]> } | undefined {
    if (!isRequestStreamDraft(this.opts.publisher.draft) || (largest === null && !dynamicGroups)) return undefined;
    return {
      ...(largest !== null ? { parameters: new Map([[LARGEST_OBJECT_PARAM, [largest]]]) } : {}),
      ...(dynamicGroups ? { trackProperties: new Map([[DYNAMIC_GROUPS_PROPERTY, [1n]]]) } : {}),
    };
  }

  private get dynamicGroups(): boolean {
    return this.opts.dynamicGroups === true && isRequestStreamDraft(this.opts.publisher.draft);
  }

  /**
   * NEW_GROUP_REQUEST on the current video subscription (§10.2.13): 0, or a
   * value past the largest group, asks the publisher for a new group.
   */
  handleNewGroupRequest(requestId: bigint, value: bigint): void {
    if (this.retired || !this.dynamicGroups || this.subscribedTrack.get(requestId) !== 'video') return;
    const largest = this.publisher.largestLocation('video');
    if (value !== 0n && largest !== null && value <= largest.group) return;
    this.safeLog(`video: NEW_GROUP_REQUEST ${value} (reqId=${requestId})`);
    this.publisher.requestNewGroup();
  }

  /**
   * Answer an inbound FETCH with exactly one FETCH_OK or REQUEST_ERROR (§5.2).
   * Only the catalog is served, from its current group: MSF-01 §5 viewers join
   * with a Joining FETCH, which a relay serves from cache or forwards. A
   * superseded group is not retained (MSF-01 §5 has viewers ignore it).
   */
  handleFetch(requestId: bigint, fetch: Fetch): void {
    this.opts.requests?.received('fetch', requestId);
    if (this.retired) {
      this.safeLog(`Ignoring FETCH reqId=${requestId} on a retired broadcast session`);
      return;
    }
    const reject = (code: bigint, reason: string): void => {
      this.safeLog(`FETCH reqId=${requestId}: REQUEST_ERROR (${reason})`);
      this.rejectFetch(requestId, code, reason).catch((err: unknown) => {
        this.safeLog(`FETCH reqId=${requestId}: REQUEST_ERROR not sent: ${(err as Error)?.message ?? err}`);
      });
    };
    // FETCH response streams are draft-16/18 only in this adapter.
    if (this.opts.publisher.draft === 14) {
      reject(RequestError.NOT_SUPPORTED, 'FETCH is served on draft-16/18 only');
      return;
    }
    const E = this.requestErrors;
    const f = fetch.fetch;
    const trackName = f.fetchType === 0x1
      ? new TextDecoder().decode(f.trackName)
      : this.subscribedTrack.get(f.joiningRequestId as bigint) ?? 'catalog';
    if (trackName !== 'catalog') {
      const known = trackName === 'video' || (trackName === 'audio' && !!this.opts.catalog.audio);
      reject(known ? E.NOT_SUPPORTED : E.DOES_NOT_EXIST, `FETCH of "${trackName}" is not served`);
      return;
    }
    if (this.catalogDelivery === 'subscribe') {
      reject(E.NOT_SUPPORTED, 'catalog FETCH is off (catalog delivery: subscribe only)');
      return;
    }
    let range: { startLocation: { group: bigint; object: bigint }; endLocation: { group: bigint; object: bigint } };
    if (f.fetchType === 0x1) {
      range = { startLocation: f.startLocation, endLocation: f.endLocation };
    } else {
      try {
        range = this.connection.resolveJoiningFetch(requestId);
      } catch (err) {
        reject(E.INVALID_RANGE, `no Joining Location: ${(err as Error)?.message ?? err}`);
        return;
      }
    }
    let payload: Uint8Array;
    try {
      payload = this.currentCatalogPayload();
    } catch (err) {
      reject(E.INTERNAL_ERROR, `catalog build failed: ${(err as Error)?.message ?? err}`);
      return;
    }
    const g = this.catalogGroup!;
    const start = range.startLocation;
    if (start.group > g || (start.group === g && start.object > 0n)) {
      reject(E.INVALID_RANGE, 'start is past the current catalog');
      return;
    }
    // End is exclusive, and Object 0 means the whole End group: {g,0} is inside iff g <= end.group.
    if (range.endLocation.group < g) {
      reject(E.INVALID_RANGE, 'only the current catalog group is retained');
      return;
    }
    const descending = fetch.parameters.get(GROUP_ORDER_PARAM)?.[0] === 2n;
    // Earlier groups are not retained: their range is marked unknown (§11.4.4.2).
    // Our catalog groups hold Object 0 alone, so a start inside group g-1 needs no marker.
    const earlier = start.group < g - 1n || (start.group === g - 1n && start.object === 0n);
    const work = (async () => {
      await this.acceptFetch(requestId, { endLocation: { group: g, object: 1n } });
      const streamId = await this.connection.openFetchStream(requestId);
      if (earlier && !descending) await this.connection.sendFetchEndOfRange(streamId, false, g - 1n, 0n);
      await this.connection.sendFetchObject(streamId, {
        groupId: g, subgroupId: 0n, objectId: 0n, publisherPriority: CATALOG_PRIORITY, payload,
      });
      if (earlier && descending) {
        await this.connection.sendFetchEndOfRange(streamId, false, start.group, start.object);
      }
      await this.connection.closeFetchStream(streamId);
      this.safeLog(`catalog: FETCH served (reqId=${requestId}, group ${g})`);
    })().catch((err: unknown) => {
      this.safeLog(`catalog: FETCH reqId=${requestId} failed: ${(err as Error)?.message ?? err}`);
    });
    this.trackWork(work);
  }

  /** The REQUEST_ERROR code table of the negotiated draft. */
  private get requestErrors(): typeof RequestError | typeof RequestError18 | typeof RequestError22 {
    const draft = this.opts.publisher.draft;
    return isDraft22(draft) ? RequestError22 : isRequestStreamDraft(draft) ? RequestError18 : RequestError;
  }

  /**
   * Answer a TRACK_STATUS with the track's Largest Location, so a viewer that
   * only FETCHes the catalog can find its current group (§9.18 / §10.14).
   */
  handleTrackStatus(requestId: bigint, msg: TrackStatusMessage): void {
    this.opts.requests?.received('track-status', requestId);
    if (this.retired) return;
    const trackName = new TextDecoder().decode(msg.trackName);
    const report = (err: unknown) => this.safeLog(
      `TRACK_STATUS reqId=${requestId}: reply not sent: ${(err as Error)?.message ?? err}`);
    const largest = trackName === 'catalog' ? (this.catalogGroup !== null ? { group: this.catalogGroup, object: 0n } : null)
      : trackName === 'video' || (trackName === 'audio' && !!this.opts.catalog.audio)
        ? this.publisher.largestLocation(trackName) : undefined;
    if (largest === undefined) {
      this.rejectTrackStatus(requestId, this.requestErrors.DOES_NOT_EXIST, `Unknown track: ${trackName}`)
        .catch(report);
      return;
    }
    const parameters = new Map<bigint, unknown[]>();
    if (largest !== null) parameters.set(LARGEST_OBJECT_PARAM, [this.largestParam(largest)]);
    this.safeLog(`${trackName}: TRACK_STATUS (reqId=${requestId}) · largest ${largest ? `${largest.group}/${largest.object}` : 'none'}`);
    this.acceptTrackStatus(requestId, { parameters }).catch(report);
  }

  /** LARGEST_OBJECT's value: a Location from draft 18, its raw encoding on draft-14/16. */
  private largestParam(loc: { group: bigint; object: bigint }): unknown {
    if (isRequestStreamDraft(this.opts.publisher.draft)) return loc;
    const bytes = new Uint8Array(locationEncodingLength(loc));
    writeLocation(loc, bytes, 0);
    return bytes;
  }

  /**
   * End every accepted subscription with PUBLISH_DONE TRACK_ENDED (§10.11).
   * Later SUBSCRIBEs are ignored; production stops and its open subgroups FIN
   * (PUBLISH_DONE is refused while one is open), then the terminals go out,
   * each stage bounded by `timeoutMs`. A relay passes them on to its viewers
   * and drops its upstream state, so a later broadcast under the same
   * namespace starts clean.
   */
  async endSubscriptions(timeoutMs = END_SUBSCRIPTIONS_MS): Promise<void> {
    if (this.retired || this.ending) return;
    this.ending = true;
    this.stopCatalogReemission();
    if (this.subscribedTrack.size === 0) return;
    this.publisher.retire();
    const drained = this.drainPublication();
    this.trackWork(drained);
    await this.settledWithin(drained, timeoutMs);
    const ends: Array<Promise<unknown>> = [];
    for (const [requestId, track] of [...this.subscribedTrack]) {
      this.subscribedTrack.delete(requestId);
      const accepted = this.aliasOf.delete(requestId);
      this.forwardOf.delete(requestId);
      if (track === 'video' || track === 'audio') this.publisher.endTrack(track);
      if (!accepted) continue;
      this.endedReason.set(track, `PUBLISH_DONE TRACK_ENDED reqId=${requestId}`);
      ends.push(this.connection.publishDone(
        this.wrapInt(requestId), this.wrapInt(TRACK_ENDED), 'broadcast stopped',
      ).catch(() => {}));
    }
    if (ends.length === 0) return;
    this.safeLog(`PUBLISH_DONE TRACK_ENDED on ${ends.length} subscription(s)`);
    await this.settledWithin(Promise.all(ends).then(() => {}), timeoutMs);
  }

  /**
   * The relay ended a subscription, as it does upstream once its last viewer
   * leaves. The track's other subscriptions are still served; with none left,
   * the track idles until a new SUBSCRIBE, and the namespace stays published.
   */
  handleSubscribeClosed(requestId: bigint): void {
    if (this.retired) return;
    const track = this.subscribedTrack.get(requestId);
    if (track === undefined) return;
    const alias = this.aliasOf.get(requestId);
    this.subscribedTrack.delete(requestId);
    this.aliasOf.delete(requestId);
    this.forwardOf.delete(requestId);
    this.safeLog(`${track}: SUBSCRIBE cancelled by the relay (reqId=${requestId})`);
    if (track === 'video' || track === 'audio') {
      if (alias !== undefined) this.publisher.removeAlias(track, alias);
    }
    if (this.requestsFor(track).length > 0) return;
    this.endedReason.set(track, `relay cancelled SUBSCRIBE reqId=${requestId}`);
    if (track === 'catalog') this.stopCatalogReemission();
    else if (track === 'video' || track === 'audio') this.publisher.endTrack(track);
  }

  /**
   * The relay changed a subscription's Forward State (§5.1), as it does when
   * its viewers pause or return. Media pauses and resumes in the publisher;
   * the catalog holds re-emission. On a draft-18 resume the REQUEST_UPDATE_OK
   * reports the current catalog; earlier drafts send it again.
   */
  handleForwardChange(requestId: bigint, forward: boolean): void {
    if (this.retired) return;
    const track = this.subscribedTrack.get(requestId);
    const alias = this.aliasOf.get(requestId);
    if (track === undefined || alias === undefined) return;
    this.forwardOf.set(requestId, forward);
    this.safeLog(`${track}: Forward State ${forward ? 1 : 0} (REQUEST_UPDATE, reqId=${requestId})`);
    if (track === 'video' || track === 'audio') {
      this.publisher.setForward(track, alias, forward);
    } else if (!forward) {
      if (this.catalogAliases().length === 0) this.stopCatalogReemission();
    } else if (isRequestStreamDraft(this.opts.publisher.draft) && this.catalogDelivery === 'fetch') {
      this.startCatalogReemission();
    } else {
      this.resendCatalog();
    }
  }

  /** Largest Location for a subscription, which a draft-18 resume must report. */
  largestLocation(requestId: bigint): { group: bigint; object: bigint } | null {
    const track = this.subscribedTrack.get(requestId);
    if (track === 'video' || track === 'audio') return this.publisher.largestLocation(track);
    return track === 'catalog' && isRequestStreamDraft(this.opts.publisher.draft)
      ? { group: this.catalogGroup!, object: 0n } : null;
  }

  /** Send the catalog now on every catalog subscription, then resume re-emitting it. */
  private resendCatalog(): void {
    if (this.catalogAliases().length === 0) return;
    let payload: Uint8Array;
    try {
      payload = buildCatalogPayload(this.opts.catalog);
    } catch {
      return; // the first publish already proved the params build
    }
    const groupId = this.nextCatalogGroup();
    const work = this.publishCatalogEverywhere(payload, groupId).then(() => {
      this.noteCatalogGroup(groupId);
      if (isRequestStreamDraft(this.opts.publisher.draft) && this.catalogGroup === groupId) this.noteCatalogPayload(payload);
      if (!this.retired && this.catalogAliases().length > 0) this.startCatalogReemission();
    }).catch((err: unknown) => {
      this.safeLog(`Catalog resend failed: ${(err as Error)?.message ?? err}`);
    });
    this.trackWork(work);
  }

  /** The track's newest accepted subscription, or why there is none. A closed
   *  session serves nothing. */
  trackStatus(track: 'catalog' | 'video' | 'audio'): TrackStatus {
    const accepted = this.retired ? [] : this.requestsFor(track).filter((id) => this.aliasOf.has(id));
    const requestId = accepted.length === 0 ? undefined : accepted.reduce((a, b) => (b > a ? b : a));
    const alias = requestId === undefined ? undefined : this.aliasOf.get(requestId);
    if (requestId === undefined || alias === undefined) {
      const ended = this.retired ? 'session closed' : this.endedReason.get(track);
      return ended === undefined ? { state: 'none' } : { state: 'none', ended };
    }
    return {
      state: 'live',
      requestId,
      alias,
      forward: this.forwardOf.get(requestId) ?? true,
      fault: track !== 'catalog' && this.publisher.endedTracks.includes(track),
    };
  }

  /** The subscription is accepted and served from now on; false if it closed meanwhile. */
  private noteAccepted(requestId: bigint, alias: bigint): boolean {
    const track = this.subscribedTrack.get(requestId);
    if (track === undefined) return false;
    this.aliasOf.set(requestId, alias);
    this.forwardOf.set(requestId, true);
    this.endedReason.delete(track);
    return true;
  }

  /**
   * THIS generation's session closed. One-shot and identity-guarded: a
   * retired (stopped or superseded) generation's close is inert.
   */
  handleClose(error?: number, reason?: string): void {
    if (this.retired) return;
    this.retired = true;
    this.stopCatalogReemission();
    this.publisher.retire();
    this.opts.onSessionClosed?.(error, reason);
  }

  /**
   * Tear this generation down: single-flight, graceful with a deadline.
   *
   * 1. Retire synchronously — callbacks and enqueues become inert.
   * 2. GRACEFUL: attempt to drain in-flight publication (including the
   *    session-owned catalog work) and FIN the active subgroup, bounded by
   *    the grace window.
   * 3. Close the connection. On the graceful path this happens AFTER the
   *    final subgroup FIN; on deadline expiry the close is what unblocks a
   *    permanently stalled write.
   * 4. Await the (now unblocked) cleanup. Never rejects.
   */
  shutdown(): Promise<void> {
    this.shutdownPromise ??= this.runShutdown();
    return this.shutdownPromise;
  }

  /** A throwing application logger must never break a protocol path. */
  private safeLog(message: string): void {
    try { this.opts.log(message); } catch { /* contained */ }
  }

  private trackWork(work: Promise<void>): void {
    // Store a CONTAINED view: a rejecting work item must not reject the
    // shutdown drain, and must not surface as an unhandled rejection.
    const contained = work.then(() => {}, () => {});
    this.pendingWork.add(contained);
    void contained.then(() => this.pendingWork.delete(contained));
  }

  /** Await in-flight publication and session work; FINs the open subgroups. Never rejects. */
  private drainPublication(): Promise<void> {
    return Promise.all([
      this.publisher.drain().then(() => {}, () => {}),
      ...this.pendingWork,
    ]).then(() => {}, () => {});
  }

  /** Resolve true if `p` settles within `ms`, false on timeout. `p` must never
   *  reject (callers pass contained promises). */
  private async settledWithin(p: Promise<void>, ms: number): Promise<boolean> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const result = await Promise.race([
      p.then(() => true),
      new Promise<false>((resolve) => { timer = setTimeout(() => resolve(false), ms); }),
    ]);
    clearTimeout(timer);
    return result;
  }

  private async runShutdown(): Promise<void> {
    this.retired = true;
    this.stopCatalogReemission();
    this.publisher.retire();

    // Every stage below is CONTAINED and BOUNDED: shutdown resolves even if
    // the drain, the logger, a tracked work item, or close() itself misbehaves.
    const graceful = this.drainPublication();

    const graceMs = this.opts.shutdownGraceMs ?? DEFAULT_SHUTDOWN_GRACE_MS;
    if (!await this.settledWithin(graceful, graceMs)) {
      this.safeLog(`Shutdown drain exceeded ${graceMs}ms — hard-closing the connection`);
    }

    // The close is GUARANTEED to be attempted, and bounded in its own right.
    const closed = this.connection.close().then(() => {}, () => {});
    if (!await this.settledWithin(closed, CLOSE_DEADLINE_MS)) {
      this.safeLog(`Connection close exceeded ${CLOSE_DEADLINE_MS}ms — abandoning it`);
    }

    // Closing SHOULD reject any write the grace window could not settle. If it
    // does not (a close() that resolves while a write stays pending), the work
    // is abandoned rather than awaited forever — it never rejects, so an
    // abandoned promise cannot surface as an unhandled rejection.
    if (!await this.settledWithin(graceful, POST_CLOSE_DEADLINE_MS)) {
      this.safeLog('Publication drain still pending after close — abandoned');
    }
  }
}

/** Validate a duration/bound option before any wire work can depend on it. */
function assertPositiveFinite(value: number, name: string): void {
  if (!Number.isFinite(value) || value <= 0) {
    throw new Error(`${name} must be a positive finite number of milliseconds, got ${value}`);
  }
}

function sameNamespace(a: readonly Uint8Array[], b: readonly Uint8Array[]): boolean {
  return a.length === b.length && a.every((field, i) => bytesEqual(field, b[i]!));
}

function describeNamespace(namespace: readonly Uint8Array[]): string {
  const decoder = new TextDecoder();
  return namespace.map((field) => decoder.decode(field)).join('/');
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false;
  for (let i = 0; i < a.byteLength; i++) if (a[i] !== b[i]) return false;
  return true;
}
