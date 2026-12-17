/**
 * BandwidthEstimator — EWMA-smoothed bandwidth estimation from
 * group arrival rate.
 *
 * MoQ/QUIC has no HTTP request/response cycle to time, so traditional
 * ABR segment-download bandwidth estimation doesn't apply. Instead we
 * measure the effective throughput from object arrival timing:
 *
 *   instantaneous_bps = group_size_bytes * 8 / inter_arrival_seconds
 *
 * Smoothed with EWMA (Exponentially Weighted Moving Average) to filter
 * single-sample spikes and bursty delivery patterns (conference WiFi).
 *
 * The estimate drives proactive quality decisions — downshift BEFORE
 * stalls occur, based on arrival rate vs current track bitrate.
 *
 * @module
 */

export class BandwidthEstimator {
    private readonly alpha: number;
    private readonly minSamples: number;
    private estimateBps: number | null = null;
    private lastTimestampUs: number | null = null;
    private lastGroupBytes: number | null = null;
    private sampleCount = 0;
    /** Link-rate samples, oldest first. */
    private readonly bursts: Array<{ kbps: number; atUs: number }> = [];

    /** Smallest object that spans enough packets to time the link. */
    static readonly BURST_MIN_BYTES = 16_384;
    /** A group's first object: about two packets, and one per group cannot crowd out the window. */
    static readonly BURST_MIN_GROUP_START_BYTES = 2_400;
    /** Shorter transfers are below timer resolution. */
    static readonly BURST_MIN_MS = 1;
    static readonly BURST_WINDOW_US = 20_000_000;
    static readonly BURST_MAX_SAMPLES = 16;
    static readonly BURST_MIN_SAMPLES = 3;

    /**
     * @param alpha EWMA smoothing factor (0-1). Higher = more responsive
     *              to recent samples, lower = smoother. Default 0.3.
     * @param minSamples Minimum group arrivals before reporting a non-zero
     *                   estimate. Early samples include connection latency
     *                   and aren't representative. Default 5 (~10s at 2s GOPs).
     */
    constructor(alpha = 0.3, minSamples = 5) {
        this.alpha = alpha;
        this.minSamples = minSamples;
    }

    /**
     * Record a group arrival. Call once per complete group (GOP).
     *
     * @param bytes Total bytes in the group.
     * @param timestampUs Arrival timestamp in microseconds.
     */
    recordGroup(bytes: number, timestampUs: number): void {
        if (this.lastTimestampUs !== null && this.lastGroupBytes !== null) {
            const deltaUs = timestampUs - this.lastTimestampUs;
            if (deltaUs > 0) {
                this.sampleCount++;
                const instantBps = (bytes * 8) / (deltaUs / 1_000_000);
                if (this.estimateBps === null) {
                    this.estimateBps = instantBps;
                } else {
                    this.estimateBps = this.alpha * instantBps + (1 - this.alpha) * this.estimateBps;
                }
            }
        }
        this.lastTimestampUs = timestampUs;
        this.lastGroupBytes = bytes;
    }

    /**
     * Current smoothed bandwidth estimate in kbps.
     * Returns 0 if fewer than 2 groups have been recorded.
     */
    getEstimateKbps(): number {
        if (this.estimateBps === null || this.sampleCount < this.minSamples) return 0;
        return this.estimateBps / 1000;
    }

    /**
     * Record one object's first-to-last-byte transfer. On live the arrival rate
     * is the publisher's pace; a large object's transfer time measures the link.
     */
    recordBurst(bytes: number, transferMs: number, timestampUs: number, groupStart = false): void {
        const minBytes = groupStart ? BandwidthEstimator.BURST_MIN_GROUP_START_BYTES : BandwidthEstimator.BURST_MIN_BYTES;
        if (bytes < minBytes || transferMs < BandwidthEstimator.BURST_MIN_MS) return;
        this.bursts.push({ kbps: (bytes * 8) / transferMs, atUs: timestampUs });
        if (this.bursts.length > BandwidthEstimator.BURST_MAX_SAMPLES) this.bursts.shift();
    }

    /** Drop the link-rate samples: the link has changed. */
    forgetBursts(): void {
        this.bursts.length = 0;
    }

    /** Lower median link rate over recent large objects in kbps; 0 without enough samples. */
    getBurstKbps(nowUs: number): number {
        while (this.bursts.length > 0 && nowUs - this.bursts[0]!.atUs > BandwidthEstimator.BURST_WINDOW_US) {
            this.bursts.shift();
        }
        if (this.bursts.length < BandwidthEstimator.BURST_MIN_SAMPLES) return 0;
        const sorted = this.bursts.map(b => b.kbps).sort((a, b) => a - b);
        return sorted[Math.floor((sorted.length - 1) / 2)]!;
    }

    /** Reset all state. */
    reset(): void {
        this.estimateBps = null;
        this.lastTimestampUs = null;
        this.lastGroupBytes = null;
        this.sampleCount = 0;
        this.bursts.length = 0;
    }
}
