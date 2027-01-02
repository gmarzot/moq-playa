/**
 * Publishes Metric Reports on an analytics track, by PUBLISH or for a peer's accepted SUBSCRIBE, at the lowest
 * priority. A report is one group of one object, or with `oneStream` the next object of the open group. A new
 * group's id is the report's generatedAt, kept increasing.
 *
 * @see draft-marzot-moq-analytics, Analytics Tracks
 * @module
 */

import { isDraft22, isRequestStreamDraft, MessageParam, PublishDoneCode, PublishDoneCode18, varint } from '@openmoq/transport';
import type { ControlMessage, DraftVersion, Parameters, Varint } from '@openmoq/transport';
import { encodeReportJson } from './report.js';
import type { MetricReport } from './report.js';

/** The subset of MoqtConnection an analytics track uses. */
export interface AnalyticsPublishConnection {
  readonly draftVersion: DraftVersion;
  publish(
    namespace: Uint8Array[], name: Uint8Array, trackAlias: bigint, options?: { sessionLevel?: boolean; parameters?: Parameters },
  ): Promise<bigint>;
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

export interface AnalyticsTrackOptions {
  /**
   * Send reports as the objects of one open group on one stream. A new group starts after a pause, or when the
   * stream cannot take the next object.
   */
  readonly oneStream?: boolean;
  /** Draft 22: the Subscriber Priority the PUBLISH sets, so the peer need not update it. */
  readonly subscriberPriority?: number;
  /** The peer answered the PUBLISH: accepted, or refused with `errorCode`. */
  readonly onAnswer?: (requestId: bigint, errorCode?: bigint) => void;
}

/** Longest wait for the open group's FIN before PUBLISH_DONE, ms. */
const FIN_WAIT_MS = 2_000;
/** Failed reports in a row that end the track. */
const MAX_FAILED_SENDS = 3;

function settledWithin(p: Promise<void>, ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([p, new Promise<void>((resolve) => { timer = setTimeout(resolve, ms); })]).finally(() => clearTimeout(timer));
}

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
  /** The open group with `oneStream`: its stream, and the next Object ID. */
  private group: { readonly streamId: bigint; readonly groupId: bigint; nextObjectId: bigint } | null = null;
  /** Settles once every group close started so far has. */
  private closing: Promise<void> = Promise.resolve();
  /** Group FINs started and not yet settled. */
  private finsPending = 0;
  /** The last object written: the track's Largest Location. */
  private written: { group: bigint; object: bigint } | null = null;
  /** Reports that failed in a row. */
  private failedSends = 0;

  constructor(
    private readonly conn: AnalyticsPublishConnection,
    private readonly namespace: readonly string[],
    private readonly trackName: string,
    private readonly trackAlias: bigint,
    private readonly log?: AnalyticsLog,
    private readonly opts: AnalyticsTrackOptions = {},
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
    const priority = this.opts.subscriberPriority;
    const options = {
      ...(this.namespace[0] === '.session' ? { sessionLevel: true } : {}),
      ...(priority !== undefined && isDraft22(this.conn.draftVersion)
        ? { parameters: new Map([[MessageParam.SUBSCRIBER_PRIORITY as bigint, [varint(priority)]]]) } : {}),
    };
    try {
      this.requestIdOf = await this.conn.publish(this.namespace.map((p) => te.encode(p)), te.encode(this.trackName), this.trackAlias,
        Object.keys(options).length > 0 ? options : undefined);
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
          this.opts.onAnswer?.(this.requestIdOf);
        }
        return true;
      case 'REQUEST_ERROR':
      case 'UNSUBSCRIBE':
        if (msg.type === 'REQUEST_ERROR' && this._state === 'pending') this.opts.onAnswer?.(this.requestIdOf, BigInt(msg.errorCode));
        this._state = 'stopped';
        this.refusedOf = msg.type === 'REQUEST_ERROR';
        void this.closeGroup();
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

  /** Send one report. False when not active, paused by the peer, a send is in flight, or the send failed. */
  async send(report: MetricReport): Promise<boolean> {
    if (!this.ready) return false;
    this.sending = true;
    try {
      const sent = this.opts.oneStream ? await this.sendInGroup(report) : await this.sendGroup(report);
      this.failedSends = 0;
      return sent;
    } catch (err) {
      void this.closeGroup();
      if (this.forwardPaused() || this._state !== 'active') return false;
      const why = (err as Error)?.message ?? String(err);
      // The next report tries a new group; the track ends only after several failures in a row.
      if (++this.failedSends < MAX_FAILED_SENDS) {
        this.log?.info('Analytics: sending on %s failed (%d of %d): %s', this.label(), this.failedSends, MAX_FAILED_SENDS, why);
        return false;
      }
      this._state = 'stopped';
      this.log?.warn('Analytics: sending on %s failed %d times: %s', this.label(), this.failedSends, why);
      return false;
    } finally {
      this.sending = false;
      if (this.endAfterSend) void this.endTrack();
      else if (this._state === 'stopped') void this.closeGroup();
    }
  }

  /** The report as a group of its own. */
  private async sendGroup(report: MetricReport): Promise<boolean> {
    const groupId = this.newGroupId(report);
    const sid = await this.openGroup(groupId);
    let payload: Uint8Array | undefined;
    try {
      payload = encodeReportJson(report);
      await this.conn.sendObject(sid, 0n, payload);
    } finally {
      await this.conn.closeSubgroup(sid);
    }
    this.lastSent = { groupId: BigInt(groupId), objectId: 0n, payload };
    this.written = { group: BigInt(groupId), object: 0n };
    return true;
  }

  /** The report as the next object of the open group; a new group when there is none or its stream failed. */
  private async sendInGroup(report: MetricReport): Promise<boolean> {
    const payload = encodeReportJson(report);
    const open = this.group;
    if (open) {
      try {
        await this.conn.sendObject(open.streamId, open.nextObjectId, payload);
        return this.sentInGroup(open, payload);
      } catch (err) {
        if (this.group === open) void this.closeGroup();
        if (this.forwardPaused() || this._state !== 'active') return false;
        this.log?.info('Analytics: %s starts a new group: %s', this.label(), (err as Error)?.message ?? String(err));
      }
    }
    const groupId = this.newGroupId(report);
    const group = { streamId: await this.openGroup(groupId), groupId: BigInt(groupId), nextObjectId: 0n };
    this.group = group;
    await this.conn.sendObject(group.streamId, 0n, payload);
    return this.sentInGroup(group, payload);
  }

  private sentInGroup(group: { readonly groupId: bigint; nextObjectId: bigint }, payload: Uint8Array): true {
    this.lastSent = { groupId: group.groupId, objectId: group.nextObjectId, payload };
    this.written = { group: group.groupId, object: group.nextObjectId };
    group.nextObjectId++;
    return true;
  }

  private newGroupId(report: MetricReport): number {
    return Math.max(report.generatedAt, this.lastGroupId + 1);
  }

  /** Open a subgroup stream for group `groupId`, Object 0 first. */
  private async openGroup(groupId: number): Promise<bigint> {
    const sid = await this.conn.openSubgroup(this.trackAlias, BigInt(groupId), 0n, {
      publisherPriority: ANALYTICS_PUBLISHER_PRIORITY,
      endOfGroup: true,
      ...(isRequestStreamDraft(this.conn.draftVersion) ? { firstObject: true } : {}),
    });
    this.lastGroupId = groupId;
    return sid;
  }

  /** FIN the open group's stream. */
  private closeGroup(): Promise<void> {
    const group = this.group;
    this.group = null;
    if (group) {
      this.finsPending++;
      const fin = this.conn.closeSubgroup(group.streamId).catch(() => {}).finally(() => { this.finsPending--; });
      this.closing = Promise.all([this.closing, fin]).then(() => {});
    }
    return this.closing;
  }

  /** The Largest Location of this track when `requestId` is its PUBLISH, else null. */
  largestLocation(requestId: bigint): { group: bigint; object: bigint } | null {
    return requestId === this.requestIdOf ? this.written : null;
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
    // A FIN the peer never takes must not hold up stop().
    if (this.group || this.finsPending > 0) await settledWithin(this.closeGroup(), FIN_WAIT_MS);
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
      // Reports after the resume start a new group.
      if (paused) void this.closeGroup();
      this.log?.info(paused ? 'Analytics: %s paused (Forward State 0)' : 'Analytics: %s resumed', this.label());
    }
    return paused;
  }

  private label(): string {
    return `${this.namespace.join('/')}/${this.trackName}`;
  }
}
