/**
 * A/V sync controller with injectable clock.
 *
 * Audio-master model: the first audio sample establishes a sync reference
 * mapping CaptureTimestamp (wall-clock microseconds) to local clock time.
 * Video render times are computed relative to this reference.
 *
 * Drift detection: reportPresentationTiming measures VIDEO PRESENTATION SCHEDULE
 * drift — actual presentation time minus the exact scheduled time carried with
 * the frame. If it exceeds the adaptive threshold, presentationDriftExceeded
 * signals and a sync_drift event is emitted — but no automatic re-anchor occurs.
 * Actual audio/video skew is a separate metric (sync_skew).
 * The reference is set once to avoid audio glitching from re-anchor jumps.
 * In practice, gap recovery (skip_forward) and seek/pause naturally re-anchor.
 *
 * Live catch-up: measures end-to-end latency by comparing CaptureTimestamp
 * (publisher wall-clock) to subscriber wall-clock. When latency exceeds
 * targetLatency + threshold, activates catch-up (playback rate > 1.0).
 * Hysteresis prevents oscillation near the threshold boundary. Decisions use
 * the lowest latency over the recent arrival cycle, so objects arriving in
 * bursts (late first, on time last) do not toggle catch-up within a burst.
 *
 * @see draft-ietf-moq-loc-01 §2.3.1.1 (CaptureTimestamp)
 * @see draft-ietf-moq-msf-00 §5.1.16 (targetLatency)
 * @module
 */

import type { ClockSource, CatchUpState } from './types.js';
import { LowPointWindow } from './low-point-window.js';

// ─── Render timing ──────────────────────────────────────────────────

/**
 * Render time calculation result.
 */
export interface RenderTiming {
    /** When to render this frame, in local clock microseconds. */
    readonly renderTimeUs: number;
    /** How far ahead (+) or behind (-) this frame is relative to now. */
    readonly offsetUs: number;
    /** Whether this frame should be dropped (too late to render). */
    readonly shouldDrop: boolean;
}

/** Default: frames more than 500ms late are dropped. */
const DEFAULT_DROP_THRESHOLD_US = 500_000;

// ─── Wall clock ─────────────────────────────────────────────────────

/**
 * Injectable wall-clock source for latency measurement.
 * Returns Unix epoch microseconds (same domain as CaptureTimestamp).
 * Default: `Date.now() * 1000`.
 *
 * @see draft-ietf-moq-loc-01 §2.3.1.1 (CaptureTimestamp = wall-clock µs)
 */
export interface WallClockSource {
    /** Current wall-clock time in microseconds since Unix epoch. */
    now(): number;
}

/** Default wall clock — Date.now() converted to microseconds. */
const DEFAULT_WALL_CLOCK: WallClockSource = { now: () => Date.now() * 1000 };

// ─── SyncController config ──────────────────────────────────────────

export interface SyncControllerConfig {
    readonly driftThresholdUs: number;
    readonly dropThresholdUs?: number;
    readonly clock: ClockSource;

    // ── Catch-up (§5.1.16 targetLatency) ───────────────────────
    /** Target end-to-end latency in ms. @see draft-ietf-moq-msf-00 §5.1.16 */
    readonly targetLatencyMs?: number;
    /** Max playback rate for catch-up (e.g., 1.1). Default: 1.0 (disabled). */
    readonly maxCatchUpRate?: number;
    /** Latency above target before catch-up activates (ms). Default: 500. */
    readonly catchUpThresholdMs?: number;
    /** Latency above target before catch-up deactivates (ms, hysteresis). Default: 50. */
    readonly catchUpRecoveryMs?: number;
    /** Injectable wall-clock for testability. Default: Date.now() * 1000. */
    readonly wallClock?: WallClockSource;
}

// ─── SyncController ─────────────────────────────────────────────────

/**
 * A/V sync controller with live catch-up.
 *
 * @see draft-ietf-moq-loc-01 §2.3.1.1
 * @see draft-ietf-moq-msf-00 §5.1.16
 */
export class SyncController {
    private _driftThresholdUs: number;
    private readonly dropThresholdUs: number;
    private readonly clock: ClockSource;

    /** Local clock time when audio reference was set. */
    private localBaselineUs: number | undefined;
    /** CaptureTimestamp of the audio reference sample. */
    private captureBaselineUs: bigint | undefined;

    /** Accumulated drift measurement. */
    private _currentDriftUs = 0;

    /** Shift added by bounded re-anchors and not yet walked back. Diagnostic. */
    private _baselineDebtUs = 0;

    /** Largest shift one bounded re-anchor may add. */
    private static readonly MAX_REANCHOR_STEP_US = 100_000;

    /** Largest shift one observation may lower the reference by, so a single
     *  early stamp cannot collapse it. */
    private static readonly MAX_LOWER_STEP_US = 20_000;

    /**
     * A live join starts at the group's first frame, behind the audio clock.
     * While set, video frames are due at once; audio render times are unaffected.
     */
    private _videoJoining = false;
    /** Lowest lag of the current check window, the window before's, and when this one started. */
    private joinLag: { sinceUs: number; lowUs: number; beforeUs: number } | null = null;

    /** How often a join must have gained on the audio clock, and by how much: long enough to ride out a short dip in delivery. */
    private static readonly JOIN_CHECK_US = 3_000_000;
    private static readonly JOIN_MIN_GAIN_US = 150_000;

    // ── Catch-up state ─────────────────────────────────────────
    private readonly wallClock: WallClockSource;
    private targetLatencyMs: number | undefined;
    private maxCatchUpRate: number;
    private readonly catchUpThresholdMs: number;
    private readonly catchUpRecoveryMs: number;

    private _catchUpActive = false;
    private _currentRate = 1.0;
    private _lastLatencyUs = 0;
    /** Measured latencies (ms) by wall-clock time (s). */
    private readonly latencyLows = new LowPointWindow();

    constructor(config: SyncControllerConfig) {
        this._driftThresholdUs = config.driftThresholdUs;
        this.dropThresholdUs = config.dropThresholdUs ?? DEFAULT_DROP_THRESHOLD_US;
        this.clock = config.clock;

        // Catch-up config
        this.wallClock = config.wallClock ?? DEFAULT_WALL_CLOCK;
        this.targetLatencyMs = config.targetLatencyMs;
        this.maxCatchUpRate = config.maxCatchUpRate ?? 1.0;
        this.catchUpThresholdMs = config.catchUpThresholdMs ?? 500;
        this.catchUpRecoveryMs = config.catchUpRecoveryMs ?? 50;
    }

    /** New catch-up target (ms) and max rate; either unset disables catch-up. */
    setCatchUp(targetLatencyMs: number | undefined, maxCatchUpRate: number | undefined): void {
        this.targetLatencyMs = targetLatencyMs;
        this.maxCatchUpRate = maxCatchUpRate ?? 1.0;
    }

    /** Whether a sync reference has been established. */
    get hasReference(): boolean {
        return this.localBaselineUs !== undefined;
    }

    /** Lateness beyond which a frame is considered late (µs). */
    get lateThresholdUs(): number {
        return this.dropThresholdUs;
    }

    /** Current drift magnitude in microseconds. */
    get currentDriftUs(): number {
        return this._currentDriftUs;
    }

    /** Current drift threshold in microseconds. Mutable for adaptive tolerance. */
    get driftThresholdUs(): number { return this._driftThresholdUs; }
    set driftThresholdUs(value: number) { this._driftThresholdUs = value; }

    /**
     * Whether PRESENTATION SCHEDULE drift exceeds the threshold.
     *
     * Deliberately has NO live-join suppression. A joining frame is scheduled
     * for the time it was queued, so missing that is a real miss. (The legacy
     * PTS-era metric needs the suppression because the join lag itself shows up
     * as drift; see {@link needsResync}.)
     */
    get presentationDriftExceeded(): boolean {
        return Math.abs(this._currentDriftUs) >= this._driftThresholdUs;
    }

    /**
     * @deprecated Threshold check for the legacy {@link reportActualRenderTime}
     * metric, retaining its live-join suppression. Use
     * {@link presentationDriftExceeded} with schedule-based measurement.
     */
    get needsResync(): boolean {
        // Suppress during video join — under the LEGACY PTS-anchored metric the
        // lag itself appears as drift.
        if (this._videoJoining) return false;
        return Math.abs(this._currentDriftUs) >= this._driftThresholdUs;
    }

    /** Whether catch-up is currently active. */
    get catchUpActive(): boolean {
        return this._catchUpActive;
    }

    /** Current playback rate (1.0 when catch-up inactive). */
    get currentRate(): number {
        return this._currentRate;
    }

    /**
     * Last measured latency in microseconds.
     * 0 before first measurement.
     * @see draft-ietf-moq-loc-01 §2.3.1.1
     */
    get latencyUs(): number {
        return this._lastLatencyUs;
    }

    /**
     * Establish sync reference from an audio sample.
     * Maps captureTimestamp to the current local clock time.
     * Resets drift measurement.
     *
     * @param captureTimestampUs CaptureTimestamp in microseconds
     */
    setAudioReference(captureTimestampUs: bigint): void {
        this.localBaselineUs = this.clock.now();
        this.captureBaselineUs = captureTimestampUs;
        this._currentDriftUs = 0;
        this._baselineDebtUs = 0;
    }

    /** Reference delay added by late audio and not yet walked back. */
    get baselineDebtUs(): number {
        return this._baselineDebtUs;
    }

    /**
     * Shift the reference later for late audio, by at most MAX_REANCHOR_STEP_US.
     * The excess stays visible as lead and is retired by {@link lowerReference}.
     *
     * @param lateByUs how far behind its render time the frame is (positive)
     * @returns the shift applied
     */
    reanchorAudioBounded(lateByUs: number): number {
        if (this.localBaselineUs === undefined) return 0;
        const step = Math.min(Math.max(0, lateByUs), SyncController.MAX_REANCHOR_STEP_US);
        if (step <= 0) return 0;
        this.localBaselineUs += step;
        this._baselineDebtUs += step;
        this._currentDriftUs = 0;
        return step;
    }

    /**
     * Walk the reference down toward a frame that arrived ahead of its render
     * time, by at most MAX_LOWER_STEP_US per call. Late frames never move it, so
     * it converges on the best delivery observed rather than the first.
     *
     * @param offsetUs how far ahead of its render time the frame arrived
     * @param toleranceUs lookahead to leave in place rather than retire
     * @returns the shift applied
     */
    lowerReference(offsetUs: number, toleranceUs = 0): number {
        if (this.localBaselineUs === undefined) return 0;
        const excess = offsetUs - toleranceUs;
        if (excess <= 0) return 0;
        const step = Math.min(excess, SyncController.MAX_LOWER_STEP_US);
        this.localBaselineUs -= step;
        // Lowering retires re-anchor debt too.
        this._baselineDebtUs = Math.max(0, this._baselineDebtUs - step);
        return step;
    }

    /**
     * Establish sync reference from a video frame (video-only mode).
     * No-op if a reference already exists — audio has priority.
     *
     * @param captureTimestampUs CaptureTimestamp of the first video frame
     */
    setVideoReference(captureTimestampUs: bigint): void {
        if (this.hasReference) return;
        this.localBaselineUs = this.clock.now();
        this.captureBaselineUs = captureTimestampUs;
        this._currentDriftUs = 0;
    }

    /** Whether video is still catching up with the audio clock after a live join. */
    get videoJoining(): boolean {
        return this._videoJoining;
    }

    /** The first keyframe of a live join goes to the decoder: video catches up from here. */
    onVideoJoin(): void {
        this._videoJoining = true;
        this.joinLag = null;
    }

    /**
     * Compute render timing for a decoded video frame. During a join, a frame
     * whose slot has passed is due now; the join ends with the first frame that
     * makes its slot, or when video stops gaining on the audio clock.
     *
     * @param captureTimestampUs CaptureTimestamp in microseconds
     * @param playoutDelayUs The delay the caller adds to the render time
     */
    computeVideoRenderTime(captureTimestampUs: bigint, playoutDelayUs: number = 0): RenderTiming | null {
        const timing = this.computeRenderTime(captureTimestampUs);
        if (timing === null || !this._videoJoining) return timing;
        if (timing.offsetUs + playoutDelayUs >= 0 || !this.joinGains(-timing.offsetUs)) {
            this._videoJoining = false;
            return timing;
        }
        return { renderTimeUs: this.clock.now() - playoutDelayUs, offsetUs: 0 - playoutDelayUs, shouldDrop: false };
    }

    /**
     * Render timing for a video frame on its way to the decoder: during a join it
     * is never late. Does not end the join, as earlier frames may still be decoding.
     *
     * @param captureTimestampUs CaptureTimestamp in microseconds
     */
    computeVideoDecodeTiming(captureTimestampUs: bigint): RenderTiming | null {
        const timing = this.computeRenderTime(captureTimestampUs);
        if (timing === null || !this._videoJoining || timing.offsetUs >= 0) return timing;
        return { renderTimeUs: this.clock.now(), offsetUs: 0, shouldDrop: false };
    }

    /** Whether a join's lag, playout delay aside, still falls by JOIN_MIN_GAIN_US every JOIN_CHECK_US. */
    private joinGains(lagUs: number): boolean {
        const nowUs = this.clock.now();
        this.joinLag ??= { sinceUs: nowUs, lowUs: lagUs, beforeUs: lagUs };
        const w = this.joinLag;
        w.lowUs = Math.min(w.lowUs, lagUs);
        if (nowUs - w.sinceUs < SyncController.JOIN_CHECK_US) return true;
        if (w.beforeUs - w.lowUs < SyncController.JOIN_MIN_GAIN_US) return false;
        this.joinLag = { sinceUs: nowUs, lowUs: lagUs, beforeUs: w.lowUs };
        return true;
    }

    /**
     * Compute render timing for an audio sample.
     *
     * @param captureTimestampUs CaptureTimestamp in microseconds
     */
    computeAudioRenderTime(captureTimestampUs: bigint): RenderTiming | null {
        return this.computeRenderTime(captureTimestampUs);
    }

    /**
     * Record PRESENTATION SCHEDULE drift: did the renderer present the frame
     * when it was told to?
     *
     * `scheduledUs` must be the EXACT timestamp stored with the rendered frame.
     * It already accounts for the playout cushion actually applied to that
     * frame, a live join, decode-output recomputation and late-frame
     * handling — none of which may be recomputed or subtracted later, because an
     * adaptive cushion can move between enqueue and presentation.
     *
     * The schedule is REQUIRED here. Optionality lives at
     * `FrameRenderedFeedback`, where the pipeline suppresses the whole
     * measurement/event transaction cleanly: missing evidence is not drift.
     *
     * Actual audio/video skew is measured separately as `sync_skew`.
     */
    reportPresentationTiming(scheduledUs: number, actualUs: number): void {
        this._currentDriftUs = actualUs - scheduledUs;
    }

    /**
     * @deprecated Compares against the UNCUSHIONED PTS-anchored time, so a
     * stream presenting exactly on its intended schedule reports the whole
     * playout cushion as drift. Retained as a compatibility path only; use
     * {@link reportPresentationTiming}.
     */
    reportActualRenderTime(captureTimestampUs: bigint, actualLocalUs: number): void {
        if (this.localBaselineUs === undefined || this.captureBaselineUs === undefined) return;

        const expectedRenderUs = this.localBaselineUs +
            Number(captureTimestampUs - this.captureBaselineUs);

        this._currentDriftUs = actualLocalUs - expectedRenderUs;
    }

    // ─── Live Catch-Up ──────────────────────────────────────────────

    /**
     * Measure end-to-end latency from a wall-clock timestamp.
     *
     * Compares the publisher's wall-clock timestamp to the subscriber's
     * wall clock, both in Unix epoch microseconds. A media-time timestamp
     * (LOC-04 with Timescale) has no wall-clock meaning, so latency is
     * unmeasurable and this returns null.
     *
     * @param captureTimestampUs Timestamp in microseconds
     * @param isWallClock False when the timestamp is media time. Undefined means wall clock.
     * @returns Latency in microseconds, or null if unmeasurable
     * @see draft-ietf-moq-loc-01 §2.3.1.1
     * @see draft-ietf-moq-loc-04 §2.3.1.2
     */
    measureLatency(captureTimestampUs: bigint, isWallClock?: boolean): number | null {
        if (captureTimestampUs === 0n || isWallClock === false) return null;
        return this.wallClock.now() - Number(captureTimestampUs);
    }

    /**
     * Evaluate catch-up state based on current latency.
     *
     * Hysteresis: activates when latency > target + threshold,
     * deactivates when latency <= target + recovery. Latency here is the
     * lowest measured over the recent arrival cycle; the state reports this
     * object's own.
     *
     * Rate is proportional to overshoot, quantized to 0.05x increments.
     *
     * @param captureTimestampUs CaptureTimestamp in microseconds (Unix epoch)
     * @returns CatchUpState if evaluated, null if catch-up is disabled or no timestamp
     * @see draft-ietf-moq-msf-00 §5.1.16 (targetLatency)
     */
    evaluateCatchUp(captureTimestampUs: bigint, isWallClock?: boolean): CatchUpState | null {
        // Measure latency
        const latencyUs = this.measureLatency(captureTimestampUs, isWallClock);
        if (latencyUs === null) return null;

        this._lastLatencyUs = latencyUs;
        const nowSec = this.wallClock.now() / 1e6;
        this.latencyLows.push(nowSec, latencyUs / 1000);

        // Catch-up disabled. Ending a chase reports rate 1 once.
        if (this.targetLatencyMs === undefined || this.maxCatchUpRate <= 1.0) {
            if (!this._catchUpActive && this._currentRate === 1.0) return null;
            this._catchUpActive = false;
            this._currentRate = 1.0;
            return {
                active: false, currentRate: 1.0, latencyMs: latencyUs / 1000, targetMs: this.targetLatencyMs ?? 0,
            };
        }

        const latencyMs = latencyUs / 1000;
        const targetMs = this.targetLatencyMs;
        const lowMs = this.latencyLows.min(nowSec) ?? latencyMs;

        // Hysteresis: activate/deactivate
        if (!this._catchUpActive && lowMs > targetMs + this.catchUpThresholdMs) {
            this._catchUpActive = true;
        } else if (this._catchUpActive && lowMs <= targetMs + this.catchUpRecoveryMs) {
            this._catchUpActive = false;
            this._currentRate = 1.0;
            return { active: false, currentRate: 1.0, latencyMs, targetMs };
        }

        if (this._catchUpActive) {
            // Proportional rate: scale linearly with overshoot
            const overshoot = lowMs - targetMs;
            const ratio = Math.min(Math.max(overshoot / this.catchUpThresholdMs, 0), 1);
            const rawRate = 1.0 + (this.maxCatchUpRate - 1.0) * ratio;
            // Quantize to 0.05x increments
            const quantized = Math.round(rawRate * 20) / 20;
            // Clamp to [1.0, maxCatchUpRate]
            this._currentRate = Math.min(Math.max(quantized, 1.0), this.maxCatchUpRate);
        }

        return {
            active: this._catchUpActive,
            currentRate: this._currentRate,
            latencyMs,
            targetMs,
        };
    }

    /**
     * Reset the sync reference (e.g., after a skip-forward).
     */
    reset(): void {
        this.localBaselineUs = undefined;
        this.captureBaselineUs = undefined;
        this._currentDriftUs = 0;
        this._baselineDebtUs = 0;
        this._videoJoining = false;
        this._catchUpActive = false;
        this._currentRate = 1.0;
        this.latencyLows.clear();
    }

    // ─── Internal ───────────────────────────────────────────────────

    private computeRenderTime(captureTimestampUs: bigint): RenderTiming | null {
        if (this.localBaselineUs === undefined || this.captureBaselineUs === undefined) {
            return null;
        }

        const now = this.clock.now();

        const renderTimeUs = this.localBaselineUs +
            Number(captureTimestampUs - this.captureBaselineUs);

        const offsetUs = renderTimeUs - now;
        const shouldDrop = offsetUs < -this.dropThresholdUs;

        return { renderTimeUs, offsetUs, shouldDrop };
    }
}
