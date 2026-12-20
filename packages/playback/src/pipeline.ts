/**
 * Playback pipeline orchestrator.
 *
 * Wires jitter-buffer + gap-detector + decoder-state + sync together.
 * Accepts MoqtObject + LocHeaders, emits DecoderCommand + PlaybackEvent.
 *
 * Sans-I/O: no WebCodecs, no Canvas, no AudioContext — just pure logic.
 * The browser adapter consumes the emitted DecoderCommands.
 *
 * @see draft-ietf-moq-loc-01 §4.2 (decode order)
 * @see draft-ietf-moq-transport-16 §10.2.1.1 (Object Status)
 * @module
 */

import type { MoqtObject, MoqtObjectData } from '@openmoq/transport';
import { ObjectStatus } from '@openmoq/transport';
import type { LocHeaders, VideoFrameMarking } from '@openmoq/loc';
import { toVideoChunkInit, toAudioChunkInit } from '@openmoq/loc';

import { isKeyframePayload } from './keyframe-validator.js';
import { JitterBuffer } from './jitter-buffer.js';
import { GapDetector, GapAction } from './gap-detector.js';
import { DecoderStateMachine } from './decoder-state.js';
import { SyncController } from './sync.js';
import type { RenderTiming } from './sync.js';
import { AdaptiveToleranceController, DEFAULT_TOLERANCE_CONFIG } from './adaptive-tolerance.js';
import type { RecoveryController } from './recovery.js';
import type { ClockSource, DecoderCommand, PlaybackEvent, PlaybackConfig, DecoderFeedback } from './types.js';

/** Ticks' worth of release a single late pass may absorb. */
const MAX_LATE_TICK_CATCHUP = 64;

// ─── Pipeline ────────────────────────────────────────────────────────

/**
 * Pipeline constructor options.
 */
export interface PipelineOptions {
    readonly mediaType: 'video' | 'audio';
    readonly config: PlaybackConfig;
    readonly clock: ClockSource;
    readonly sync: SyncController;
    readonly onCommand: (cmd: DecoderCommand) => void;
    readonly onEvent: (evt: PlaybackEvent) => void;
    /** Optional recovery controller for escalation decisions. */
    readonly recovery?: RecoveryController;
    /** Video-only mode: set video reference from first CaptureTimestamp. */
    readonly videoOnly?: boolean;
    /** Live stream: enables bounded release + backlog shedding. Default: true. */
    readonly isLive?: boolean;
    /**
     * Playout cushion added downstream (µs). Audio lateness is judged after
     * it: a frame the cushion still covers plays on time.
     */
    readonly getPlaybackDelayUs?: () => number;
    /** The playout cushion in force (µs): an audio frame's slot is its render time plus this. Default: `getPlaybackDelayUs`. */
    readonly getCushionUs?: () => number;
    /** An audio frame came after its slot, once its group had been left: its slack (µs), negative. */
    readonly onLateAudio?: (slackUs: number) => void;
}

/**
 * Playback pipeline orchestrator.
 *
 * @see draft-ietf-moq-loc-01 §4.2
 */
export class PlaybackPipeline {
    private readonly mediaType: 'video' | 'audio';
    private readonly clock: ClockSource;
    private readonly sync: SyncController;
    private readonly onCommand: (cmd: DecoderCommand) => void;
    private readonly onEvent: (evt: PlaybackEvent) => void;
    private readonly recovery: RecoveryController | undefined;

    private readonly buffer: JitterBuffer;
    private readonly maxBufferDepth: number;
    private readonly gapDetector: GapDetector;
    private readonly decoderState: DecoderStateMachine;

    /** Headers stored alongside objects, keyed by "groupId:objectId". */
    private readonly headerMap = new Map<string, LocHeaders>();

    /** Group reference counts in the jitter buffer. */
    private readonly bufferedGroupCounts = new Map<bigint, number>();
    /** Lowest arrival-minus-capture time (µs) per recent group. */
    private readonly groupMinTransitUs = new Map<bigint, number>();
    /** Group of the last arrival with a capture time, and its lowest transit. */
    private transitGroupId = -1n;
    private transitGroupMinUs = 0;
    /** Newest group with a recorded transit. */
    private newestTransitGroupId = -1n;
    /** Transit of the last arrival fed to the jitter estimate. */
    private lastFedTransitUs: number | null = null;

    /** Next expected objectId within the current group for contiguity check. */
    private nextExpectedObjectId = 0n;

    /** Highest group from which at least one object was consumed. -1n = nothing consumed yet. */
    private lastConsumedGroupId = -1n;
    private minGapTimeoutUs = 0;
    private readonly configuredGapTimeoutUs: number;

    /** Groups for which END_OF_GROUP has been observed. */
    private readonly endedGroups = new Set<bigint>();

    /** Timestamp when we first started waiting for active group completion. */
    private activeGroupWaitStartUs: number | null = null;

    /** When the next video frame was found missing; null again once a frame is released. */
    private missingVideoSinceUs: number | null = null;

    /**
 * Minimum group ID accepted by pushObject().
 * Set after SKIP_FORWARD to reject stale objects from pre-skip groups
 * that arrive late due to async QUIC stream delivery.
 */
    private minAcceptGroupId = -1n;

    /** Last group for which keyframe_waiting was emitted (dedup). */
    private lastKeyframeWaitingGroupId = -1n;

    /** Capture timestamp of the last consumed object; null until one is consumed on the current timeline. */
    private lastCaptureUs: bigint | null = null;

    /**
 * When true, the first tick syncs to whatever group is available
 * without gap detection — avoids cascading recovery on initial
 * live join or after pause→resume on a live stream.
 *
 * Starts `true` so the first arriving group is accepted as the
 * starting point (joining mid-broadcast is not a gap).
 */
    private resetPending = true;

    /** True once track_ended has been emitted — prevents re-emission on every tick. */
    private _trackEnded = false;

    /** Last emitted playback rate — dedup to avoid spamming commands. */
    private _lastEmittedRate = 1.0;

    /**
 * Audio lateness run: clock time of the first late-dropped audio frame in
 * the current run (null when the last frame was on time), and when the
 * sync reference was last re-anchored from audio.
 */
    private _lateAudioSinceUs: number | null = null;
    private _lastAudioReanchorUs = Number.NEGATIVE_INFINITY;
    private _lateAudioDrops = 0;
    private readonly getPlaybackDelayUs: (() => number) | undefined;
    private readonly getCushionUs: (() => number) | undefined;
    private readonly onLateAudio: ((slackUs: number) => void) | undefined;
    /** Audio frame length (µs), from consecutive objects of a group; null with one-frame groups. */
    private audioFrameUs: bigint | null = null;
    /** Audio groups left unfinished, each with the next object it owed. */
    private readonly leftAudioGroups = new Map<bigint, bigint>();
    private static readonly MAX_LEFT_AUDIO_GROUPS = 16;
    /** Time a released audio frame needs to reach the output: a tick and the decode. */
    private static readonly AUDIO_RELEASE_LEAD_US = 30_000;
    /** Sustained audio lateness before re-anchoring (one jittery frame must not). */
    /** How long video waits on an advertised audio track to anchor the shared
     *  reference before anchoring itself. */
    private static readonly SYNC_REFERENCE_FALLBACK_US = 2_000_000;
    private static readonly AUDIO_REANCHOR_AFTER_US = 250_000;
    /** Minimum spacing between audio re-anchors. */
    private static readonly AUDIO_REANCHOR_MIN_INTERVAL_US = 2_000_000;
    /** Lookahead left in place when the reference walks down, so ordinary
     *  jitter does not make frames late. */
    private static readonly REFERENCE_TOLERANCE_US = 20_000;
    /** Media-time distance past which a newer group starts a new timeline. Shorter
     *  distances are a lost group or two at common group lengths, which the gap path
     *  waits for and reports to recovery; a pause or a stale join is longer. */
    private static readonly TIMELINE_JUMP_MIN_US = 5_000_000n;
    /** A newer group this much fresher (lower arrival minus capture) makes an older group stale. */
    private static readonly STALE_GROUP_TRANSIT_US = 300_000;
    /** Recent groups whose transit is kept. */
    private static readonly TRANSIT_GROUPS = 8;

    /**
 * Throttle flag — set by decoder feedback when queue depth is high.
 * While true, tick() evaluates gaps but does NOT drain the buffer.
 * Objects still enter the jitter buffer (needed for gap detection).
 */
    private _throttled = false;

    /** Adaptive jitter tolerance controller (null if disabled). */
    private readonly adaptiveTolerance: AdaptiveToleranceController | null;

    /** Max objects to release per tick (video only). 0 = unlimited. */
    private readonly maxReleasePerTick: number;
    /** Clock reading of the previous release pass. */
    private lastReleaseUs = 0;
    /** Max groups before shedding old ones. 0 = unlimited. */
    private readonly maxBacklogGroups: number;
    private readonly isLive: boolean;

    /** Video codec string from catalog (e.g., 'avc1.42c01f'). Used for keyframe validation. */
    private _videoCodec: string | undefined;
    private _videoOnly: boolean;
    /** When video first held a frame waiting on audio to anchor the reference. */
    private videoRefWaitStartUs: number | null = null;

    constructor(opts: PipelineOptions) {
        this.mediaType = opts.mediaType;
        this.clock = opts.clock;
        this.sync = opts.sync;
        this.onCommand = opts.onCommand;
        this.onEvent = opts.onEvent;
        this.recovery = opts.recovery;
        this._videoOnly = opts.videoOnly ?? false;
        this.getPlaybackDelayUs = opts.getPlaybackDelayUs;
        this.getCushionUs = opts.getCushionUs ?? opts.getPlaybackDelayUs;
        this.onLateAudio = opts.onLateAudio;
        this.isLive = opts.isLive ?? true;

        // Bounded release: live video defaults to 5 objects/tick + 3 max
        // backlog groups. VOD/non-live and audio are unlimited — shedding
        // old groups is wrong when you need the full timeline.
        const liveVideo = opts.mediaType === 'video' && (opts.isLive ?? true);
        this.maxReleasePerTick = liveVideo
            ? (opts.config.maxReleasePerTick ?? 5)
            : 0;
        this.maxBacklogGroups = liveVideo
            ? (opts.config.maxBacklogGroups ?? 3)
            : 0;

        this.buffer = new JitterBuffer(opts.config.maxBufferDepth);
        this.maxBufferDepth = opts.config.maxBufferDepth;
        this.configuredGapTimeoutUs = opts.config.gapTimeoutUs;
        this.gapDetector = new GapDetector({
            gapTimeoutUs: opts.config.gapTimeoutUs,
            clock: opts.clock,
        });
        this.decoderState = new DecoderStateMachine(opts.mediaType);

        // Adaptive tolerance: auto-calibrate gap timeout and drift threshold
        this.adaptiveTolerance = opts.config.adaptiveTolerance
            ? new AdaptiveToleranceController(DEFAULT_TOLERANCE_CONFIG)
            : null;

        // Startup buffer not used — video join re-anchor handles startup timing.
    }

    /**
 * Set the video codec string for keyframe payload validation.
 *
 * @param codec Codec string from catalog (e.g., 'avc1.42c01f', 'hvc1', 'av01.0.08M.10')
 * @see draft-ietf-moq-loc-01 §4.2 (decode order)
 */
    setCodec(codec: string): void {
        this._videoCodec = codec;
    }

    /**
 * Current effective gap timeout in microseconds.
 * When adaptive tolerance is enabled, this is auto-calibrated from jitter.
 * Otherwise, returns the fixed configured value.
 */
    get effectiveGapTimeoutUs(): number {
        if (this.adaptiveTolerance) {
            return this.adaptiveTolerance.effectiveGapTimeoutMs * 1000;
        }
        return this.gapDetector.gapTimeoutUs;
    }

    /** Wait at least this long at a gap; 0 leaves the configured or adaptive timeout. */
    setMinGapTimeoutUs(us: number): void {
        this.minGapTimeoutUs = us;
    }

    private get effectiveGapTimeoutBaseUs(): number {
        return this.adaptiveTolerance ? this.adaptiveTolerance.effectiveGapTimeoutMs * 1000 : this.configuredGapTimeoutUs;
    }

    /** Last consumed group ID — for track switch subscription filters. */
    get currentGroupId(): bigint {
        return this.lastConsumedGroupId;
    }

    /** Capture time (µs) of the last frame taken from the buffer; null before one and after a reset. */
    get lastFrameUs(): bigint | null {
        return this.lastCaptureUs;
    }

    /** Interarrival jitter from capture timestamps (ms); null until measured or without adaptive tolerance. */
    get arrivalJitterMs(): number | null {
        const t = this.adaptiveTolerance;
        return t && t.jitterSamples > 0 ? t.jitterEmaMs : null;
    }

    /** Number of distinct groups currently in the jitter buffer. */
    get bufferedGroupCount(): number {
        return this.bufferedGroupCounts.size;
    }

    /** Whether draining is throttled due to decoder backpressure. */
    get throttled(): boolean {
        return this._throttled;
    }

    /**
 * Handle feedback from browser adapters (decoder queue, errors, drift).
 *
 * @see draft-ietf-moq-loc-01 §2.3.1.1 (drift detection)
 */
    handleFeedback(fb: DecoderFeedback): void {
        switch (fb.type) {
            case 'queue_pressure':
                this._throttled = fb.depth >= fb.maxRecommended;
                break;

            case 'decode_error':
                // Clear throttle — the decoder has likely been recreated with an
                // empty queue. Without this, the pipeline deadlocks: throttled →
                // no decode commands → no decoder output → no queue_pressure_low
                // feedback → throttled forever.
                this._throttled = false;

                // Reset decoder FSM — the browser adapter has recreated the
                // WebCodecs decoder with an empty queue. Video must wait for
                // the next keyframe; audio resumes immediately (all key).
                // Without this, the FSM stays in DECODING and feeds delta
                // frames to a fresh decoder with no keyframe context → silent
                // failures → permanent stall.
                {
                    const decision = this.decoderState.notifyGap();
                    this.emitFsmDecision(decision);
                }

                if (this.recovery) {
                    const action = this.recovery.evaluate({ type: 'decode_error', message: fb.message });
                    this.onEvent({ type: 'recovery', action });
                }
                break;

            case 'frame_rendered':
                // PRESENTATION SCHEDULE drift: actual minus the exact time this
                // frame was queued to present. Both are on the SAME local clock,
                // so the old PTS-era guards no longer apply and are deliberately
                // gone: a capture timestamp is not required, an active video-join
                // offset is already represented in the schedule, and there is no
                // cross-epoch case to hide.
                //
                // Without a schedule the whole measurement/event transaction is
                // suppressed — returning BEFORE reading drift, so a stale value
                // from an earlier frame cannot be re-emitted as a new event.
                if (fb.scheduledRenderUs !== undefined) {
                    this.sync.reportPresentationTiming(fb.scheduledRenderUs, fb.actualRenderUs);
                    const drift = this.sync.currentDriftUs;
                    if (this.sync.presentationDriftExceeded) {
                        this.onEvent({ type: 'sync_drift', driftUs: drift });
                    }
                }
                break;

            case 'flush_complete':
                // No-op — included for forward compatibility (quality switch gating).
                break;
        }
    }

    /**
 * Provide codec configuration (from catalog or initial headers).
 *
 * This is also triggered automatically when a LOC object carries the
 * matching config property: Video Config for video, Audio Config for
 * audio.
 *
 * @param config Codec-specific configuration bytes
 */
    configure(config: Uint8Array): void {
        const decision = this.decoderState.configure(config);
        if (decision.action === 'configure') {
            this.onCommand({
                type: 'configure',
                mediaType: this.mediaType,
                config,
            });
        }
    }

    /**
 * Push an object into the pipeline.
 *
 * Data objects are buffered. Gap objects notify the gap detector.
 *
 * @param obj The MoqtObject (data or gap)
 * @param headers Parsed LocHeaders (only meaningful for data objects)
 */
    pushObject(obj: MoqtObject, headers?: LocHeaders): void {
        if (obj.kind === 'gap') {
            // Gap signals — notify gap detector
            if (obj.status === ObjectStatus.END_OF_GROUP) {
                this.gapDetector.observeEndOfGroup(obj.groupId);
                this.endedGroups.add(obj.groupId as bigint);
            } else if (obj.status === ObjectStatus.END_OF_TRACK) {
                this.gapDetector.observeEndOfTrack();
            }
            return;
        }

        if (this.dropLeftAudio(obj, headers)) return;

        // Reject stale objects: both from before skip/reset targets AND
        // from groups already consumed during normal forward progress.
        // Late-arriving old groups from QUIC reordering can poison decode
        // order and cause blockiness.
        if (obj.groupId < this.minAcceptGroupId) return;
        if (this.lastConsumedGroupId >= 0n && obj.groupId < this.lastConsumedGroupId) return;
        // Reject already-consumed objects from the current group.
        if (obj.groupId === this.lastConsumedGroupId && obj.objectId < this.nextExpectedObjectId) return;

        // Dedup: reject if this (groupId, objectId) is already buffered.
        const key = `${obj.groupId}:${obj.objectId}`;
        if (this.headerMap.has(key)) return;

        // Data object — try to buffer it
        if (this.buffer.insert(obj)) {
            this.headerMap.set(key, headers ?? {});
            const count = this.bufferedGroupCounts.get(obj.groupId) ?? 0;
            this.bufferedGroupCounts.set(obj.groupId, count + 1);
        } else if (obj.publisherPriority !== undefined) {
            // Buffer full — try priority-aware eviction (§7)
            if (!this.tryEvictAndInsert(obj, headers) && this.recovery) {
                this.onEvent({
                    type: 'recovery',
                    action: this.recovery.evaluate({ type: 'buffer_overflow' }),
                });
            }
        } else if (this.recovery) {
            // No priority info, can't evict — notify recovery
            this.onEvent({
                type: 'recovery',
                action: this.recovery.evaluate({ type: 'buffer_overflow' }),
            });
        }

        // Interarrival jitter uses transit differences, so the timestamp epoch
        // cancels out. Media time is suitable here, but not for latency/catch-up.
        let feedJitter = true;
        if (headers?.captureTimestamp !== undefined) {
            const transitUs = this.clock.now() - Number(headers.captureTimestamp);
            const groupMinUs = this.noteGroupTransit(obj.groupId, transitUs);
            // A stale group (cached data delivered on join) is not delivery jitter; the
            // first fresh arrival after it starts a new transit baseline.
            if (this.staleBehindNewer(obj.groupId, groupMinUs)) {
                feedJitter = false;
            } else {
                if (this.lastFedTransitUs !== null
                    && this.lastFedTransitUs - transitUs > PlaybackPipeline.STALE_GROUP_TRANSIT_US) {
                    this.adaptiveTolerance?.restartTransit();
                }
                this.lastFedTransitUs = transitUs;
            }
        }
        if (feedJitter && this.adaptiveTolerance && headers?.captureTimestamp !== undefined) {
            const nowMs = this.clock.now() / 1000; // µs → ms
            const captureUs = Number(headers.captureTimestamp);
            this.adaptiveTolerance.onFrameArrived(nowMs, captureUs, nowMs);
        }

        // Observe group for gap timeout tracking
        this.gapDetector.observeGroup(obj.groupId);
    }

    /**
 * Reset pipeline state for pause→resume or seek.
 *
 * Clears the jitter buffer, gap detector, and decoder FSM so the first
 * arriving group after resume is accepted cleanly without cascading
 * gap-recovery escalation from the stale pre-pause position.
 *
 * Emits a decoder 'reset' command so the WebCodecs decoder clears its
 * queue and waits for the next keyframe (video) or resumes immediately
 * (audio — Opus/AAC-LC frames are independently decodable).
 *
 * @param targetGroupId When seeking, set this to the target group ID.
 *   Objects from groups before this ID are rejected — prevents stale
 *   in-flight objects from corrupting the post-seek decoder state.
 *   @see draft-ietf-moq-transport-16 §9.11.1 — "it might still receive
 *   Objects outside the new range if the publisher sent them before the
 *   update was processed."
 */
    /**
 * Reset for a track switch — clears jitter buffer (old-track objects
 * use the same groupIds as new-track per altGroup alignment), resets
 * gap detector and group tracking.
 *
 * @param firstGroupId The first group ID from the new track — sets
 *   lastConsumedGroupId to firstGroupId-1 so the gap detector doesn't
 *   see a gap and trigger skip_forward (which would reset sync).
 * @param keepDecoded The new track goes on where the old one is: what is
 *   decoded or in the decoder plays out. Otherwise the decoder is reset.
 */
    resetForTrackSwitch(firstGroupId: bigint, keepDecoded = false): void {
        // Clear the jitter buffer — old-track encoded objects must not
        // survive into the new decoder configuration. Without this,
        // stale P-frames from the old track drain under the new codec
        // and produce decode errors.
        this.buffer.clear();
        this.headerMap.clear();
        this.bufferedGroupCounts.clear();
        this.forgetTransit();
        this.lastConsumedGroupId = firstGroupId - 1n;
        this.endedGroups.add(this.lastConsumedGroupId);
        this.nextExpectedObjectId = 0n;
        this.minAcceptGroupId = firstGroupId;
        this.lastKeyframeWaitingGroupId = -1n;
        this.lastCaptureUs = null;
        this.forgetAudioGroups();
        this._throttled = false;
        this.activeGroupWaitStartUs = null;
        this.missingVideoSinceUs = null;
        this.gapDetector.reset();
        // The new track is not ended, and its configuration must reach the
        // decoder even when its bytes equal the old track's.
        this._trackEnded = false;
        this.decoderState.resetConfig();
        // Force decoder back to NEEDS_KEYFRAME so partial-group deltas
        // from a mid-stream subscription are skipped, not decoded.
        const decision = this.decoderState.notifyGap();
        if (!keepDecoded) this.emitFsmDecision(decision);
    }

    /**
 * Whether a late audio frame should re-anchor the sync reference instead of
 * being dropped: only after lateness has persisted for
 * AUDIO_REANCHOR_AFTER_US, and not more often than
 * AUDIO_REANCHOR_MIN_INTERVAL_US.
 */
    /** Audio frames dropped before decode for lateness. */
    get lateAudioDrops(): number {
        return this._lateAudioDrops;
    }

    /**
 * Late beyond the threshold. Audio plays at render time plus the playout
 * cushion added downstream, so it is judged after the cushion; video is
 * judged without it and decided again at decoder output.
 */
    private isLate(timing: RenderTiming): boolean {
        if (!timing.shouldDrop || this.mediaType !== 'audio') return timing.shouldDrop;
        const cushionUs = this.getPlaybackDelayUs?.() ?? 0;
        return timing.offsetUs + cushionUs < -this.sync.lateThresholdUs;
    }

    private shouldReanchorAudio(): boolean {
        const now = this.clock.now();
        if (this._lateAudioSinceUs === null) {
            this._lateAudioSinceUs = now;
            return false;
        }
        if (now - this._lateAudioSinceUs < PlaybackPipeline.AUDIO_REANCHOR_AFTER_US) return false;
        if (now - this._lastAudioReanchorUs < PlaybackPipeline.AUDIO_REANCHOR_MIN_INTERVAL_US) return false;
        this._lateAudioSinceUs = null;
        this._lastAudioReanchorUs = now;
        return true;
    }

    reset(targetGroupId?: bigint): void {
        this.buffer.clear();
        this.headerMap.clear();
        this.bufferedGroupCounts.clear();
        this.forgetTransit();
        this.lastConsumedGroupId = -1n;
        this.nextExpectedObjectId = 0n;
        this.minAcceptGroupId = targetGroupId ?? -1n;
        this.lastKeyframeWaitingGroupId = -1n;
        this.lastCaptureUs = null;
        this.forgetAudioGroups();
        this.resetPending = true;
        this._throttled = false;
        this._trackEnded = false;
        this.endedGroups.clear();
        this.activeGroupWaitStartUs = null;
        this.missingVideoSinceUs = null;
        this._lateAudioSinceUs = null;
        this.gapDetector.reset();
        this.adaptiveTolerance?.reset();
        const decision = this.decoderState.notifyGap();
        this.emitFsmDecision(decision);
    }

    /**
 * Process buffered objects: evaluate gaps, feed decoder FSM, emit commands.
 *
 * Call this on a regular interval (e.g., requestAnimationFrame or timer).
 */
    tick(): void {
        // Update adaptive tolerance → push auto-calibrated thresholds to gap detector and sync
        if (this.adaptiveTolerance) {
            const nowMs = this.clock.now() / 1000;
            this.adaptiveTolerance.tick(nowMs);
            this.sync.driftThresholdUs = this.adaptiveTolerance.effectiveDriftThresholdMs * 1000;
        }
        this.gapDetector.gapTimeoutUs = Math.max(this.effectiveGapTimeoutBaseUs, this.minGapTimeoutUs);

        // After reset (pause→resume, jump-to-live), sync up to the first
        // group that starts with a keyframe (objectId 0). Stale P-frames
        // from the old subscription that arrive after the reset must not
        // become the new starting point — they lack keyframe context and
        // would produce artifacts.
        if (this.resetPending && this.buffer.size > 0) {
            const top = this.buffer.peek()!;
            // Only accept a group that starts with objectId 0 (keyframe).
            // Mid-group objects are dropped; video first waits for the head.
            if (top.objectId !== 0n) {
                if (this.mediaType === 'video') {
                    if (!this.missingVideoMayArrive(top.groupId, true)) this.discardBefore(top.groupId + 1n);
                    return;
                }
                this.buffer.extract();
                this.decrementGroupCount(top.groupId);
                return; // wait for a keyframe-starting group
            }
            this.lastConsumedGroupId = top.groupId - 1n;
            this.endedGroups.add(this.lastConsumedGroupId);
            this.resetPending = false;
        }

        // END_OF_GROUP marks below the consumed group are never read again.
        for (const g of this.endedGroups) {
            if (g < this.lastConsumedGroupId) this.endedGroups.delete(g);
        }

        // 1. A newer group far ahead in media time: move to it now.
        const jump = this.isLive ? this.timelineJump() : null;
        if (jump) {
            const fromGroupId = this.lastCaptureUs !== null ? this.lastConsumedGroupId : this.buffer.peek()!.groupId;
            if (this.mediaType === 'video' && this.lastCaptureUs !== null
                && !this.endedGroups.has(this.lastConsumedGroupId)) {
                this.onEvent({
                    type: 'partial_group_abandoned',
                    fromGroupId,
                    toGroupId: jump.groupId,
                    reason: 'timeline jump',
                } as PlaybackEvent);
            }
            this.onEvent({ type: 'timeline_jump', fromGroupId, toGroupId: jump.groupId, jumpUs: jump.jumpUs });
            this.forgetAudioGroups();
            this.moveToGroup(jump.groupId);
        }

        // 1b. Evaluate gap state
        const availableGroupIds = [...this.bufferedGroupCounts.keys()];
        const gapDecision = this.gapDetector.evaluate(this.lastConsumedGroupId, availableGroupIds);

        // 2. Handle gap decision
        if (gapDecision.action === GapAction.TRACK_ENDED) {
            if (!this._trackEnded) {
                this._trackEnded = true;
                const decision = this.decoderState.notifyTrackEnded();
                this.emitFsmDecision(decision);
                this.onEvent({ type: 'track_ended' });
            }
            return;
        }

        if (gapDecision.action === GapAction.SKIP_FORWARD && gapDecision.targetGroupId !== undefined) {
            const target = gapDecision.targetGroupId;

            // Emit partial_group_abandoned if the current video group wasn't
            // ended normally. This makes the transition observable for diagnostics.
            if (this.mediaType === 'video'
                && this.lastConsumedGroupId >= 0n
                && !this.endedGroups.has(this.lastConsumedGroupId)) {
                this.onEvent({
                    type: 'partial_group_abandoned',
                    fromGroupId: this.lastConsumedGroupId,
                    toGroupId: target,
                    reason: 'gap timeout',
                } as PlaybackEvent);
            }
            this.onEvent({
                type: 'skip_forward',
                fromGroupId: this.lastConsumedGroupId,
                toGroupId: target,
            });

            // Notify recovery controller for potential escalation. The target is
            // buffered, so a skip needs nothing from the publisher.
            if (this.recovery) {
                const action = this.recovery.evaluate({ type: 'gap', groupId: target });
                this.onEvent({ type: 'recovery', action, localSkip: true });
            }

            // NOTE: Sync reset is NOT done here. When two pipelines (audio + video)
            // share a SyncController, both would call reset() during skip_forward,
            // causing a double-reset: audio resets → re-establishes reference →
            // video resets → wipes reference. The caller (MoqtPlayer) coordinates
            // sync reset via handlePipelineEvent, resetting once per tick cycle.
            this.leaveAudioGroups(target);
            this.moveToGroup(target);
        }

        // 3. Backlog shedding: runs BEFORE throttle check so backlog is
        // controlled even when decoder pressure is high. Without this,
        // objects keep entering via pushObject() while throttled, and the
        // shedding path never executes — defeating "move the control
        // point earlier."
        if (this.maxBacklogGroups > 0 && this.bufferedGroupCounts.size > this.maxBacklogGroups) {
            this.shedBacklog();
        }

        // 4. Throttle: if decoder queue is deep, skip draining.
        // Objects still enter via pushObject() (needed for gap detection).
        // Un-throttle signals come from CommandDispatcher on frame output —
        // as the decoder drains its queue, checkQueuePressure() fires on each
        // decoded frame, crossing the low threshold to clear the throttle.
        // @see draft-ietf-moq-transport-16 §7
        if (this._throttled) return;

        // 4b. Intra-group timeout: abandon a partially-consumed video group
        // when its suffix never arrives. The gap detector handles inter-group
        // gaps (N+2 present, N+1 missing). This handles the case where N+1
        // is present but N is incomplete — the gap detector won't fire because
        // the next group IS available.
        if (this.mediaType === 'video' && this.activeGroupWaitStartUs !== null) {
            const elapsed = this.clock.now() - this.activeGroupWaitStartUs;
            if (elapsed > this.gapDetector.gapTimeoutUs) {
                this.abandonCurrentGroup('intra-group timeout');
                const decision = this.decoderState.notifyGap();
                this.emitFsmDecision(decision);
            }
        }

        // 5. Release contiguous objects from the buffer (bounded).
        // Within a group, objects MUST be contiguous (0, 1, 2, ...) before
        // decoding. A missing objectId means a frame the decoder needs for
        // reference is absent — decoding later objects produces artifacts.
        // Wait for the missing object (QUIC delivers in-order per stream)
        // or let the gap detector timeout and skip the group.
        let released = 0;
        const budget = this.releaseBudget();

        while (this.buffer.size > 0) {
            // Bounded release: stop after budget objects (0 = unlimited).
            if (budget > 0 && released >= budget) break;
            // Mid-tick throttle: decoder feedback during processDataObject
            // may set _throttled via handleFeedback(queue_pressure).
            if (this._throttled) break;

            const top = this.buffer.peek();
            if (!top) break;

            const nextExpectedGroup = this.lastConsumedGroupId + 1n;

            // Don't drain past the next expected group — there might be a gap
            if (top.groupId > nextExpectedGroup) {
                break;
            }

            // New group boundary: for video, don't silently transition from
            // a partial group. If the current group wasn't ended (END_OF_GROUP),
            // wait for the intra-group timeout to explicitly abandon it.
            // Audio is independently decodable, so a transition is always safe, but
            // a stalled group's missing frames are waited for until their slot.
            if (top.groupId > this.lastConsumedGroupId && this.lastConsumedGroupId >= 0n) {
                if (this.mediaType === 'video' && !this.endedGroups.has(this.lastConsumedGroupId)) {
                    if (this.activeGroupWaitStartUs === null) {
                        this.activeGroupWaitStartUs = this.missingVideoSinceUs ?? this.clock.now();
                    }
                    break;
                }
                if (this.mediaType === 'audio') {
                    const hole = this.audioHoleBefore(top);
                    if (hole && this.canStillPlay(hole)) break;
                    if (hole) this.leaveAudioGroups(top.groupId);
                    else if (this.nextExpectedObjectId === 1n) this.audioFrameUs = null;
                }
                if (this.mediaType === 'video' && top.objectId > 0n
                    && this.missingVideoMayArrive(top.groupId, true)) break;
                this.activeGroupWaitStartUs = null;
                this.endedGroups.delete(this.lastConsumedGroupId);
            }

            // New group: reset objectId contiguity tracker
            if (top.groupId > this.lastConsumedGroupId) {
                this.nextExpectedObjectId = 0n;
            }

            // Intra-group contiguity (video only): if object N is missing
            // but N+1 is available, wait for N, then skip the rest of this
            // group — decoding N+1 without N's reference produces artifacts.
            // Audio chunks are independently decodable (LOC §4.1) so gaps
            // are harmless.
            if (this.mediaType === 'video' && top.objectId > this.nextExpectedObjectId) {
                if (this.missingVideoMayArrive(top.groupId, this.nextExpectedObjectId === 0n)) break;
                // Discard remaining objects in this group — they can't
                // decode correctly without the missing reference.
                this.discardBefore(top.groupId + 1n);
                this.lastConsumedGroupId = top.groupId;
                this.nextExpectedObjectId = 0n;
                // What is left is a later group: it need not wait for this one.
                if (this.buffer.size > 0 && !this.endedGroups.has(top.groupId)) this.abandonCurrentGroup('missing frame');
                // Let decoder know it needs a fresh keyframe
                const decision = this.decoderState.notifyGap();
                this.emitFsmDecision(decision);
                break;
            }

            const obj = this.buffer.extract()!;
            this.decrementGroupCount(obj.groupId);

            if (obj.kind === 'data') {
                this.processDataObject(obj);
            }

            this.nextExpectedObjectId = obj.objectId + 1n;
            this.missingVideoSinceUs = null;
            released++;

            // Track last consumed group
            if (obj.groupId > this.lastConsumedGroupId) {
                this.lastConsumedGroupId = obj.groupId;
            }
        }
    }

    // ─── Internal ───────────────────────────────────────────────────

    /** Let the next group start although the current one did not end. */
    private abandonCurrentGroup(reason: string): void {
        this.onEvent({
            type: 'partial_group_abandoned',
            fromGroupId: this.lastConsumedGroupId,
            toGroupId: this.lastConsumedGroupId + 1n,
            reason,
        } as PlaybackEvent);
        this.endedGroups.add(this.lastConsumedGroupId);
        this.activeGroupWaitStartUs = null;
    }

    /**
     * Whether to wait for the frames missing before the buffered ones of `groupId`:
     * a FETCH or fill can deliver them after live frames of the same group. Ends at
     * the gap timeout (at least the configured one for a join's first group, before
     * any jitter is measured), when the buffer fills, and, with the head missing,
     * once a later group can start.
     */
    private missingVideoMayArrive(groupId: bigint, headMissing: boolean): boolean {
        if (!this.isLive || this.buffer.size * 2 >= this.maxBufferDepth) return false;
        if (headMissing && this.lowestBufferedHead(groupId) !== null) return false;
        const now = this.clock.now();
        this.missingVideoSinceUs ??= now;
        const timeoutUs = this.resetPending
            ? Math.max(this.gapDetector.gapTimeoutUs, this.configuredGapTimeoutUs)
            : this.gapDetector.gapTimeoutUs;
        return now - this.missingVideoSinceUs < timeoutUs;
    }

    /** Capture times of the first audio frame missing from the current group and of `next`; null when none is missing. */
    private audioHoleBefore(next: { groupId: bigint; objectId: bigint }): { missingUs: bigint; nextUs: bigint } | null {
        if (this.audioFrameUs === null || this.lastCaptureUs === null) return null;
        if (this.endedGroups.has(this.lastConsumedGroupId)) return null;
        const nextUs = this.headerMap.get(`${next.groupId}:${next.objectId}`)?.captureTimestamp;
        if (nextUs === undefined) return null;
        const missingUs = this.lastCaptureUs + this.audioFrameUs;
        return 2n * (nextUs - missingUs) > this.audioFrameUs ? { missingUs, nextUs } : null;
    }

    /** The missing frame's slot is still ahead, and waiting neither makes the next group late nor fills the buffer. */
    private canStillPlay(hole: { missingUs: bigint; nextUs: bigint }): boolean {
        if (this.buffer.size * 2 >= this.maxBufferDepth) return false;
        const missing = this.sync.computeAudioRenderTime(hole.missingUs);
        const next = this.sync.computeAudioRenderTime(hole.nextUs);
        if (missing === null || next === null) return false;
        const offsetUs = Math.min(missing.offsetUs, next.offsetUs - PlaybackPipeline.AUDIO_RELEASE_LEAD_US);
        return offsetUs + (this.getCushionUs?.() ?? 0) > 0;
    }

    /** Moving on to `target`: remember the audio groups before it that have not ended. */
    private leaveAudioGroups(target: bigint): void {
        if (this.audioFrameUs === null || this.lastConsumedGroupId < 0n) return;
        if (target - this.lastConsumedGroupId > BigInt(PlaybackPipeline.MAX_LEFT_AUDIO_GROUPS)) return;
        for (let g = this.lastConsumedGroupId; g < target; g++) {
            if (this.endedGroups.has(g)) continue;
            this.leftAudioGroups.set(g, g === this.lastConsumedGroupId ? this.nextExpectedObjectId : 0n);
        }
        for (const g of this.leftAudioGroups.keys()) {
            if (this.leftAudioGroups.size <= PlaybackPipeline.MAX_LEFT_AUDIO_GROUPS) break;
            this.leftAudioGroups.delete(g);
        }
    }

    /**
     * Drop a frame of an audio group already left, and report its lateness.
     * Not when it is late past the drop limit: no allowed delay would cover it.
     */
    private dropLeftAudio(obj: MoqtObjectData, headers?: LocHeaders): boolean {
        const owed = this.leftAudioGroups.get(obj.groupId);
        if (owed === undefined || obj.objectId < owed) return false;
        this.leftAudioGroups.set(obj.groupId, obj.objectId + 1n);
        this._lateAudioDrops++;
        const timing = headers?.captureTimestamp !== undefined
            ? this.sync.computeAudioRenderTime(headers.captureTimestamp) : null;
        if (timing === null || this.isLate(timing)) return true;
        const slackUs = timing.offsetUs + (this.getCushionUs?.() ?? 0);
        if (slackUs < 0) this.onLateAudio?.(slackUs);
        return true;
    }

    private forgetAudioGroups(): void {
        this.audioFrameUs = null;
        this.leftAudioGroups.clear();
    }

    /**
 * Drop oldest whole groups when backlog exceeds maxBacklogGroups.
 * Keeps the newest maxBacklogGroups groups, discards the rest.
 * After shedding, notifies decoder that a gap occurred (needs keyframe).
 */
    private shedBacklog(): void {
        const groupIds = [...this.bufferedGroupCounts.keys()].sort((a, b) =>
            a < b ? -1 : a > b ? 1 : 0,
        );
        const excess = groupIds.length - this.maxBacklogGroups;
        if (excess <= 0) return;

        const groupsToShed = groupIds.slice(0, excess);
        const cutoff = groupsToShed[groupsToShed.length - 1]! + 1n;
        this.buffer.discardBefore(cutoff);
        for (const gid of groupsToShed) {
            this.bufferedGroupCounts.delete(gid);
        }
        // Clean up leaked header entries for shed groups
        for (const key of this.headerMap.keys()) {
            const groupId = BigInt(key.split(':')[0]!);
            if (groupId < cutoff) this.headerMap.delete(key);
        }

        // Advance consumed position past shed groups
        const lastShed = groupsToShed[groupsToShed.length - 1]!;
        if (lastShed >= this.lastConsumedGroupId) {
            this.lastConsumedGroupId = lastShed;
        }
        this.minAcceptGroupId = lastShed + 1n;

        // Decoder needs a fresh keyframe after shedding
        const decision = this.decoderState.notifyGap();
        this.emitFsmDecision(decision);

        this.onEvent({
            type: 'backlog_shed',
            droppedGroups: excess,
            remainingGroups: this.bufferedGroupCounts.size,
            reason: `backlog exceeded ${this.maxBacklogGroups} groups`,
        });
    }

    /**
 * Whether late encoded VIDEO may be discarded before it reaches the decoder.
 *
 * Only explicitly discardable, non-independent frames may be. Everything
 * else is NOT PROVEN SAFE TO DISCARD and is therefore preserved
 * conservatively: RFC 9626 §3.1 defines D=1 as the sender asserting the
 * frame can be removed while the stream stays decodable, so D=0 does not
 * prove the frame is a reference — it means the receiver has no assurance
 * that discarding it is safe. Absent marking is treated the same way, and
 * an independent frame is preserved even if it also claims to be
 * discardable.
 *
 * Lateness of decoded OUTPUT remains the output stage's decision.
 *
 * @see draft-ietf-moq-loc-01 §2.3.2.2 (Video Frame Marking)
 */
    private isPreDecodeDroppable(marking: VideoFrameMarking | undefined): boolean {
        if (marking === undefined) return false;   // unknown dependencies — keep
        if (marking.independent) return false;      // reference anchor — keep
        return marking.discardable === true;        // sender said it is safe
    }

    /**
 * Attempt to evict a lower-importance object to make room.
 * @returns true if the incoming object was inserted.
 * @see draft-ietf-moq-transport-16 §7 (Priority-based dropping)
 */
    private tryEvictAndInsert(obj: MoqtObjectData, headers?: LocHeaders): boolean {
        const evicted = this.buffer.evictLowestImportance();
        if (!evicted) return false; // No evictable candidate

        if (evicted.publisherPriority! > obj.publisherPriority!) {
            // Evicted is less important — insert incoming
            this.decrementGroupCount(evicted.groupId);
            const evictedKey = `${evicted.groupId}:${evicted.objectId}`;
            this.headerMap.delete(evictedKey);

            this.buffer.insert(obj);
            const key = `${obj.groupId}:${obj.objectId}`;
            this.headerMap.set(key, headers ?? {});
            const count = this.bufferedGroupCounts.get(obj.groupId) ?? 0;
            this.bufferedGroupCounts.set(obj.groupId, count + 1);
            return true;
        } else {
            // Evicted is equally or more important — put it back, drop incoming
            this.buffer.insert(evicted);
            return false;
        }
    }

    /**
     * Objects this tick may release.
     *
     * The cap is per TICK, but a hidden tab clamps timers to ~1Hz — at which
     * point a fixed cap drains far slower than media arrives and the backlog
     * grows without bound. Scale it by elapsed time so a late tick does the
     * work of the ticks it replaced.
     */
    private releaseBudget(): number {
        const cap = this.maxReleasePerTick;
        if (cap <= 0) return cap; // unlimited
        const now = this.clock.now();
        const elapsedUs = this.lastReleaseUs > 0 ? now - this.lastReleaseUs : 0;
        this.lastReleaseUs = now;
        // The cap is sized for a ~16ms tick; a longer one earns proportionally
        // more, bounded so a single pass cannot monopolise the main thread.
        const ticks = Math.max(1, Math.min(MAX_LATE_TICK_CATCHUP, elapsedUs / 16_000));
        return Math.ceil(cap * ticks);
    }

    private processDataObject(obj: MoqtObjectData): void {
        const key = `${obj.groupId}:${obj.objectId}`;
        const headers = this.headerMap.get(key) ?? {};
        this.headerMap.delete(key);
        if (headers.captureTimestamp !== undefined) {
            if (this.mediaType === 'audio' && this.lastCaptureUs !== null && headers.captureTimestamp > this.lastCaptureUs
                && obj.groupId === this.lastConsumedGroupId && obj.objectId === this.nextExpectedObjectId) {
                this.audioFrameUs = headers.captureTimestamp - this.lastCaptureUs;
            }
            this.lastCaptureUs = headers.captureTimestamp;
        }

        // 1. Configure decoder if the object carries codec config for this
        //    media type. DecoderStateMachine.configure dedupes equal bytes.
        //    @see draft-ietf-moq-loc-04 §2.3.2.1 (Video Config), §2.3.3.1 (Audio Config)
        const config = this.mediaType === 'video' ? headers.videoConfig : headers.audioConfig;
        if (config) {
            const configDecision = this.decoderState.configure(config);
            if (configDecision.action === 'configure') {
                this.onCommand({
                    type: 'configure',
                    mediaType: this.mediaType,
                    config,
                });
            }
        }

        // 2. Establish sync reference.
        //    Audio-master: first audio sample sets the reference (ONCE).
        //    Video-only: first video CaptureTimestamp sets the reference.
        if (headers.captureTimestamp !== undefined && !this.sync.hasReference) {
            if (this.mediaType === 'audio') {
                this.sync.setAudioReference(headers.captureTimestamp);
            } else if (this._videoOnly) {
                this.sync.setVideoReference(headers.captureTimestamp);
            } else {
                // Audio-master, but advertised audio may never deliver a
                // referenceable frame, and video is held until one does.
                // Anchor on video past the bound; setVideoReference defers
                // if audio lands first.
                this.videoRefWaitStartUs ??= this.clock.now();
                const waitedUs = this.clock.now() - this.videoRefWaitStartUs;
                if (waitedUs >= PlaybackPipeline.SYNC_REFERENCE_FALLBACK_US) {
                    this.sync.setVideoReference(headers.captureTimestamp);
                    this.onEvent({ type: 'sync_reference_fallback', waitedUs });
                }
            }
        }

        // 3. Compute render time.
        //    Returns null when no reference — CommandDispatcher holds the frame.
        // Video dependency marking, resolved BEFORE the lateness decision so the
        // drop policy and DecoderStateMachine see the same marking.
        const videoMarking = this.mediaType === 'video'
            ? (headers.videoFrameMarking
                ?? (obj.objectId === 0n
                    ? { independent: true, startOfFrame: true, endOfFrame: true,
                        discardable: false, baseLayerSync: false, temporalId: 0 }
                    : undefined))
            : undefined;

        let renderTimeUs: number;
        if (headers.captureTimestamp !== undefined) {
            const timing = this.mediaType === 'video'
                ? this.sync.computeVideoDecodeTiming(headers.captureTimestamp)
                : this.sync.computeAudioRenderTime(headers.captureTimestamp);

            if (timing === null) {
                // No reference yet — use placeholder. CommandDispatcher will
                // hold this frame and recompute when the reference is ready.
                renderTimeUs = 0;
            } else if (this.isLate(timing)) {
                if (timing.offsetUs < -5_000_000) {
                    renderTimeUs = this.clock.now();
                } else if (this.mediaType === 'video' && !this.isPreDecodeDroppable(videoMarking)) {
                    // Late, but the sender has not asserted this frame can be
                    // removed with the stream still decodable, so discarding it
                    // here risks every frame that may depend on it — a far
                    // larger cost than one late picture. Decode it and let the
                    // OUTPUT stage decide what to present: the dispatcher
                    // recomputes timing at decoder output and CanvasRenderer
                    // drops sufficiently late frames while keeping the newest.
                    renderTimeUs = this.clock.now();
                } else if (this.mediaType === 'audio' && this.shouldReanchorAudio()) {
                    // The reference was set once, from the first audio frame's
                    // transit. Audio that stays later than that by more than
                    // the drop threshold would otherwise be dropped for the
                    // rest of the session while video keeps rendering.
                    // Bounded step; early frames walk it back via lowerReference.
                    const lateByUs = -timing.offsetUs;
                    this.sync.reanchorAudioBounded(lateByUs);
                    this.onEvent({ type: 'audio_reanchored', lateByUs });
                    renderTimeUs = this.clock.now();
                } else {
                    if (this.mediaType === 'audio') this._lateAudioDrops++;
                    return; // Genuinely late and safe to discard — skip
                }
            } else if (timing.offsetUs > 5_000_000) {
                renderTimeUs = this.clock.now();
            } else {
                renderTimeUs = timing.renderTimeUs;
                // Audio past its slot (render time plus the playout cushion) but inside
                // the drop threshold plays late; a sustained run re-anchors like a drop run,
                // by what it missed the slot by plus the tolerance.
                const pastSlotUs = this.mediaType === 'audio'
                    ? -(timing.offsetUs + (this.getPlaybackDelayUs?.() ?? 0)) : 0;
                if (pastSlotUs > 0) {
                    if (this.shouldReanchorAudio()) {
                        this.sync.reanchorAudioBounded(pastSlotUs + PlaybackPipeline.REFERENCE_TOLERANCE_US);
                        this.onEvent({ type: 'audio_reanchored', lateByUs: -timing.offsetUs });
                        renderTimeUs = this.sync.computeAudioRenderTime(headers.captureTimestamp)?.renderTimeUs
                            ?? this.clock.now();
                    }
                } else if (this.mediaType === 'audio') {
                    this._lateAudioSinceUs = null;
                    // Only audio lowers the shared reference, so video cannot pull
                    // it past what audio sustains. The shift applies from the next frame.
                    this.sync.lowerReference(
                        timing.offsetUs, PlaybackPipeline.REFERENCE_TOLERANCE_US);
                }
            }
        } else {
            renderTimeUs = this.clock.now();
        }

        // 3b. Evaluate live catch-up from CaptureTimestamp
        // @see draft-ietf-moq-loc-01 §2.3.1.1 (latency measurement)
        // @see draft-ietf-moq-msf-00 §5.1.16 (targetLatency)
        if (headers.captureTimestamp !== undefined) {
            const catchUp = this.sync.evaluateCatchUp(headers.captureTimestamp, headers.timestampIsWallClock);
            if (catchUp !== null && catchUp.currentRate !== this._lastEmittedRate) {
                this._lastEmittedRate = catchUp.currentRate;
                this.onEvent({ type: 'catch_up_changed', state: catchUp });
                this.onCommand({ type: 'set_playback_rate', rate: catchUp.currentRate });
            }
        }

        // 4. Create chunk init and feed through decoder FSM
        if (this.mediaType === 'video') {
            // Resolved above, before the lateness decision, so the drop policy
            // and the decoder FSM cannot disagree about the same object.
            const marking = videoMarking;
            // Keyframe payload validation: verify bitstream actually starts with a keyframe
            // when the LOC header claims independent. Catches broken publishers.
            // Only check payloads > 5 bytes (too short = can't determine).
            // @see draft-ietf-moq-loc-01 §4.2
            if (marking?.independent && this._videoCodec && obj.payload.length > 5) {
                const isKeyframe = isKeyframePayload(this._videoCodec, obj.payload);
                if (isKeyframe === false) {
                    this.onEvent({
                        type: 'keyframe_validation_failed',
                        groupId: obj.groupId,
                        objectId: obj.objectId,
                        codec: this._videoCodec,
                    });
                }
            }

            const headersWithMarking = marking !== undefined
                ? { ...headers, videoFrameMarking: marking }
                : headers;
            const chunk = toVideoChunkInit(obj.payload, headersWithMarking);
            const prevState = this.decoderState.state;
            const decision = this.decoderState.processVideoChunk(chunk, marking);

            // Detect live join: NEEDS_KEYFRAME → DECODING (first keyframe decoded)
            // Video catches up with the audio clock from here.
            if (prevState === 'needs_keyframe' && this.decoderState.state === 'decoding'
                && headers.captureTimestamp !== undefined) {
                this.sync.onVideoJoin();
                const recomputed = this.sync.computeVideoDecodeTiming(headers.captureTimestamp);
                if (recomputed) {
                    renderTimeUs = recomputed.renderTimeUs;
                }
            }

            if (decision.action === 'decode') {
                this.onCommand({
                    type: 'decode_video',
                    chunk: decision.chunk as typeof chunk,
                    renderTimeUs,
                    ...(headers.captureTimestamp !== undefined
                        ? { captureTimestampUs: headers.captureTimestamp }
                        : {}),
                });
            } else if (decision.action === 'skip') {
                // Emit keyframe_waiting once per group (avoid per-object spam)
                if (decision.reason === 'waiting for keyframe' && obj.groupId !== this.lastKeyframeWaitingGroupId) {
                    this.lastKeyframeWaitingGroupId = obj.groupId;
                    this.onEvent({ type: 'keyframe_waiting', groupId: obj.groupId });
                }
            }
        } else {
            const chunk = toAudioChunkInit(obj.payload, headers);
            const decision = this.decoderState.processAudioChunk(chunk);

            if (decision.action === 'decode') {
                this.onCommand({
                    type: 'decode_audio',
                    chunk: decision.chunk as typeof chunk,
                    renderTimeUs,
                });
            }
        }
    }

    private emitFsmDecision(decision: { action: string; reason?: string }): void {
        if (decision.action === 'reset') {
            this.onCommand({
                type: 'reset',
                mediaType: this.mediaType,
                reason: (decision as any).reason ?? 'gap',
            });
            // The emptied decoder has no output left to clear the throttle.
            this._throttled = false;
        } else if (decision.action === 'flush') {
            this.onCommand({
                type: 'flush',
                mediaType: this.mediaType,
            });
        }
    }

    /**
     * Move to the lowest buffered group past the current one whose head is in
     * hand, dropping what precedes it. Returns that group, or null when none is.
     */
    skipToBufferedGroup(): bigint | null {
        const target = this.lowestBufferedHead(this.lastConsumedGroupId);
        if (target === null) return null;
        this.moveToGroup(target);
        return target;
    }

    /**
     * The lowest buffered group past the current one whose head is in hand, when
     * it starts more than TIMELINE_JUMP_MIN_US (or the gap timeout) past the
     * current group's newest frame: the current group is stale or partial data
     * from before a pause or join. For video, also the next group when it is
     * STALE_GROUP_TRANSIT_US fresher in transit than the current one.
     */
    private timelineJump(): { groupId: bigint; jumpUs: number } | null {
        const top = this.buffer.peek();
        if (!top) return null;
        const current = this.lastCaptureUs !== null ? this.lastConsumedGroupId : top.groupId;
        const target = this.lowestBufferedHead(current);
        if (target === null) return null;
        const headUs = this.headerMap.get(`${target}:0`)?.captureTimestamp;
        if (headUs === undefined) return null;
        let newestUs = this.lastCaptureUs;
        const prefix = `${current}:`;
        for (const [key, h] of this.headerMap) {
            if (h.captureTimestamp !== undefined && key.startsWith(prefix)
                && (newestUs === null || h.captureTimestamp > newestUs)) newestUs = h.captureTimestamp;
        }
        if (newestUs === null) return null;
        // Video waits for a partial group's tail; when the next group is much fresher,
        // the current one is stale (a cached group on join) and its tail is not coming.
        const currentTransitUs = this.groupMinTransitUs.get(current);
        const targetTransitUs = this.groupMinTransitUs.get(target);
        if (this.mediaType === 'video' && target === current + 1n
            && currentTransitUs !== undefined && targetTransitUs !== undefined
            && currentTransitUs - targetTransitUs > PlaybackPipeline.STALE_GROUP_TRANSIT_US) {
            return { groupId: target, jumpUs: Number(headUs - newestUs) };
        }
        const gapTimeoutUs = BigInt(Math.round(this.gapDetector.gapTimeoutUs));
        const thresholdUs = gapTimeoutUs > PlaybackPipeline.TIMELINE_JUMP_MIN_US
            ? gapTimeoutUs : PlaybackPipeline.TIMELINE_JUMP_MIN_US;
        const jumpUs = headUs - newestUs;
        return jumpUs > thresholdUs ? { groupId: target, jumpUs: Number(jumpUs) } : null;
    }

    /** Records `transitUs` for `groupId`; returns the group's lowest transit so far. */
    private noteGroupTransit(groupId: bigint, transitUs: number): number {
        if (groupId === this.transitGroupId) {
            if (transitUs < this.transitGroupMinUs) {
                this.transitGroupMinUs = transitUs;
                this.groupMinTransitUs.set(groupId, transitUs);
            }
            return this.transitGroupMinUs;
        }
        let min = this.groupMinTransitUs.get(groupId);
        if (min === undefined) {
            if (this.groupMinTransitUs.size >= PlaybackPipeline.TRANSIT_GROUPS) {
                let oldest: bigint | null = null;
                for (const gid of this.groupMinTransitUs.keys()) if (oldest === null || gid < oldest) oldest = gid;
                if (oldest === null || oldest > groupId) return transitUs;
                this.groupMinTransitUs.delete(oldest);
            }
            min = transitUs;
            this.groupMinTransitUs.set(groupId, min);
            if (groupId > this.newestTransitGroupId) this.newestTransitGroupId = groupId;
        } else if (transitUs < min) {
            min = transitUs;
            this.groupMinTransitUs.set(groupId, min);
        }
        this.transitGroupId = groupId;
        this.transitGroupMinUs = min;
        return min;
    }

    /** True when a newer group's lowest transit is STALE_GROUP_TRANSIT_US below `groupMinUs`. */
    private staleBehindNewer(groupId: bigint, groupMinUs: number): boolean {
        if (groupId >= this.newestTransitGroupId) return false;
        for (const gid of this.groupMinTransitUs.keys()) {
            if (gid > groupId && groupMinUs - this.groupMinTransitUs.get(gid)! > PlaybackPipeline.STALE_GROUP_TRANSIT_US) return true;
        }
        return false;
    }

    private forgetTransit(): void {
        this.groupMinTransitUs.clear();
        this.transitGroupId = -1n;
        this.newestTransitGroupId = -1n;
        this.lastFedTransitUs = null;
    }

    private lowestBufferedHead(after: bigint): bigint | null {
        let lowest: bigint | null = null;
        for (const gid of this.bufferedGroupCounts.keys()) {
            if (gid > after && (lowest === null || gid < lowest) && this.headerMap.has(`${gid}:0`)) lowest = gid;
        }
        return lowest;
    }

    /** Start from `target`: drop earlier groups, refuse them in flight, and wait for its keyframe. */
    private moveToGroup(target: bigint): void {
        for (const gid of this.endedGroups) {
            if (gid < target) this.endedGroups.delete(gid);
        }
        this.minAcceptGroupId = target;
        this.discardBefore(target);
        const decision = this.decoderState.notifyGap();
        this.emitFsmDecision(decision);
        this.lastConsumedGroupId = target - 1n;
        this.endedGroups.add(this.lastConsumedGroupId);
        this.nextExpectedObjectId = 0n;
        this.activeGroupWaitStartUs = null;
        this.missingVideoSinceUs = null;
        this.lastCaptureUs = null;
    }

    private discardBefore(groupId: bigint): void {
        // Remove from buffer
        this.buffer.discardBefore(groupId);

        // Clean up group counts and headers for removed groups
        for (const [gid] of this.bufferedGroupCounts) {
            if (gid < groupId) {
                this.bufferedGroupCounts.delete(gid);
            }
        }

        for (const gid of this.groupMinTransitUs.keys()) {
            if (gid < groupId) this.groupMinTransitUs.delete(gid);
        }
        if (this.transitGroupId < groupId) this.transitGroupId = -1n;

        // Clean up headers for discarded objects
        for (const [key] of this.headerMap) {
            const colonIdx = key.indexOf(':');
            const gid = BigInt(key.slice(0, colonIdx));
            if (gid < groupId) {
                this.headerMap.delete(key);
            }
        }
    }

    private decrementGroupCount(groupId: bigint): void {
        const count = this.bufferedGroupCounts.get(groupId);
        if (count !== undefined) {
            if (count <= 1) {
                this.bufferedGroupCounts.delete(groupId);
            } else {
                this.bufferedGroupCounts.set(groupId, count - 1);
            }
        }
    }
}
