/**
 * Publishes Metric Reports on an analytics track, by PUBLISH or for a peer's accepted SUBSCRIBE: one
 * report per group, the group id the report's generatedAt (kept increasing), one object per group,
 * lowest priority.
 *
 * @see draft-marzot-moq-analytics, Analytics Tracks
 * @module
 */

import { isRequestStreamDraft, PublishDoneCode, PublishDoneCode18 } from '@openmoq/transport';
import type { ControlMessage, DraftVersion, Varint } from '@openmoq/transport';
import { encodeReportJson } from './report.js';
import type { MetricReport } from './report.js';

/** The subset of MoqtConnection an analytics track uses. */
export interface AnalyticsPublishConnection {
  readonly draftVersion: DraftVersion;
  publish(namespace: Uint8Array[], name: Uint8Array, trackAlias: bigint, options?: { sessionLevel?: boolean }): Promise<bigint>;
  openSubgroup(
    trackAlias: bigint, groupId: bigint, subgroupId: bigint,
    opts?: { publisherPriority?: number; endOfGroup?: boolean; firstObject?: boolean },
  ): Promise<bigint>;
  sendObject(streamId: bigint, objectId: bigint, payload: Uint8Array): Promise<void>;
  closeSubgroup(streamId: bigint): Promise<void>;
  publishDone(requestId: bigint, statusCode: Varint, reason: string): Promise<void>;
  /** False while the peer holds the track at Forward State 0. */
  getPublishForwardState?(requestId: bigint): boolean | undefined;
  /** The same for a subscription we accepted. */
  getSubscribeForwardState?(requestId: bigint): boolean | undefined;
}

export interface AnalyticsLog {
  info(msg: string, ...args: unknown[]): void;
  warn(msg: string, ...args: unknown[]): void;
}

export type AnalyticsTrackState = 'idle' | 'pending' | 'active' | 'stopped';

/** Publisher priority of analytics objects: after all media. */
export const ANALYTICS_PUBLISHER_PRIORITY = 255;

export class AnalyticsTrackPublisher {
  private _state: AnalyticsTrackState = 'idle';
  private requestIdOf: bigint | null = null;
  private lastGroupId = -1;
  private lastSent: { readonly groupId: bigint; readonly objectId: bigint; readonly payload: Uint8Array } | null = null;
  private sending = false;
  /** Stopped during a send: the track ends once it is out. */
  private endAfterSend = false;
  /** Responses seen before publish() returned the request id: the peer can answer first. */
  private early: ControlMessage[] = [];
  private paused = false;
  /** Serving a peer's SUBSCRIBE rather than our PUBLISH. */
  private accepted = false;
  private refusedOf = false;

  constructor(
    private readonly conn: AnalyticsPublishConnection,
    private readonly namespace: readonly string[],
    private readonly trackName: string,
    private readonly trackAlias: bigint,
    private readonly log?: AnalyticsLog,
  ) {}

  get state(): AnalyticsTrackState { return this._state; }

  /** The last report sent: its group and object payload; null before the first. */
  get lastGroup(): { readonly groupId: bigint; readonly objectId: bigint; readonly payload: Uint8Array } | null { return this.lastSent; }

  /** Stopped because the peer refused the PUBLISH or it could not be sent, not because the peer ended the track. */
  get refused(): boolean { return this.refusedOf; }

  /** The PUBLISH's request ID, or the served SUBSCRIBE's; null before it is known. */
  get requestId(): bigint | null { return this.requestIdOf; }

  /** Send PUBLISH. Reports go out once the peer accepts it. */
  async start(): Promise<void> {
    if (this._state !== 'idle') return;
    this._state = 'pending';
    const te = new TextEncoder();
    try {
      this.requestIdOf = await this.conn.publish(this.namespace.map((p) => te.encode(p)), te.encode(this.trackName), this.trackAlias,
        this.namespace[0] === '.session' ? { sessionLevel: true } : undefined);
    } catch (err) {
      this._state = 'stopped';
      this.refusedOf = true;
      this.log?.warn('Analytics: PUBLISH %s failed: %s', this.label(), (err as Error)?.message ?? String(err));
    }
    const early = this.early;
    this.early = [];
    for (const msg of early) this.onControlMessage(msg);
  }

  /** Serve the peer's SUBSCRIBE `requestId`, already accepted with this track's alias, instead of sending PUBLISH. */
  serveAccepted(requestId: bigint): void {
    if (this._state !== 'idle') return;
    this.requestIdOf = requestId;
    this.accepted = true;
    this._state = 'active';
  }

  /** Claim this track's responses. Returns true when the message was this track's. */
  onControlMessage(msg: ControlMessage): boolean {
    if (!('requestId' in msg)) return false;
    if (this.requestIdOf === null) {
      if (this._state === 'pending') this.early.push(msg);
      return false;
    }
    if (BigInt((msg as { requestId: bigint | number }).requestId) !== this.requestIdOf) return false;
    switch (msg.type) {
      case 'PUBLISH_OK':
      case 'REQUEST_OK':
        if (this._state === 'pending') {
          this._state = 'active';
          this.log?.info('Analytics: publishing %s', this.label());
        }
        return true;
      case 'REQUEST_ERROR':
      case 'UNSUBSCRIBE':
        this._state = 'stopped';
        this.refusedOf = msg.type === 'REQUEST_ERROR';
        this.log?.warn('Analytics: %s ended by the peer (%s)', this.label(), msg.type);
        return true;
      default:
        return false;
    }
  }

  /** A send() now would go out: the track is active, not paused, and no send is in flight. */
  get ready(): boolean {
    return this._state === 'active' && !this.sending && !this.forwardPaused();
  }

  /** Send one report as a new group. False when not active, paused by the peer, or a send is in flight. */
  async send(report: MetricReport): Promise<boolean> {
    if (!this.ready) return false;
    this.sending = true;
    const groupId = Math.max(report.generatedAt, this.lastGroupId + 1);
    try {
      const sid = await this.conn.openSubgroup(this.trackAlias, BigInt(groupId), 0n, {
        publisherPriority: ANALYTICS_PUBLISHER_PRIORITY,
        endOfGroup: true,
        ...(isRequestStreamDraft(this.conn.draftVersion) ? { firstObject: true } : {}),
      });
      this.lastGroupId = groupId;
      let payload: Uint8Array | undefined;
      try {
        payload = encodeReportJson(report);
        await this.conn.sendObject(sid, 0n, payload);
      } finally {
        await this.conn.closeSubgroup(sid);
      }
      this.lastSent = { groupId: BigInt(groupId), objectId: 0n, payload };
      return true;
    } catch (err) {
      if (this.forwardPaused()) return false;
      this._state = 'stopped';
      this.log?.warn('Analytics: sending on %s failed: %s', this.label(), (err as Error)?.message ?? String(err));
      return false;
    } finally {
      this.sending = false;
      if (this.endAfterSend) void this.endTrack();
    }
  }

  /** The Largest Location of this track when `requestId` is its PUBLISH, else null. */
  largestLocation(requestId: bigint): { group: bigint; object: bigint } | null {
    return requestId === this.requestIdOf && this.lastGroupId >= 0 ? { group: BigInt(this.lastGroupId), object: 0n } : null;
  }

  /** End the track: PUBLISH_DONE (TRACK_ENDED) when it was accepted. */
  async stop(): Promise<void> {
    const wasActive = this._state === 'active';
    this._state = 'stopped';
    if (!wasActive) return;
    if (this.sending) this.endAfterSend = true;
    else await this.endTrack();
  }

  private async endTrack(): Promise<void> {
    if (this.requestIdOf === null) return;
    const code = isRequestStreamDraft(this.conn.draftVersion) ? PublishDoneCode18.TRACK_ENDED : PublishDoneCode.TRACK_ENDED;
    try {
      await this.conn.publishDone(this.requestIdOf, code, 'analytics stopped');
    } catch {
      // The session is closing; nothing to end.
    }
  }

  /** Whether the peer holds the track at Forward State 0; logs each change. */
  private forwardPaused(): boolean {
    const id = this.requestIdOf;
    const paused = id !== null && (this.accepted
      ? this.conn.getSubscribeForwardState?.(id) : this.conn.getPublishForwardState?.(id)) === false;
    if (paused !== this.paused) {
      this.paused = paused;
      this.log?.info(paused ? 'Analytics: %s paused (Forward State 0)' : 'Analytics: %s resumed', this.label());
    }
    return paused;
  }

  private label(): string {
    return `${this.namespace.join('/')}/${this.trackName}`;
  }
}
