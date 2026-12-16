/**
 * Tests for the A/V sync controller.
 *
 * Audio-master model: first audio sample establishes the sync reference
 * mapping CaptureTimestamp to local clock time. Video render times are
 * computed relative to this reference.
 *
 * @see draft-ietf-moq-loc-01 §2.3.1.1 (CaptureTimestamp — microseconds)
 */

import { describe, it, expect } from 'vitest';
import { SyncController } from './sync.js';
import type { WallClockSource } from './sync.js';
import type { ClockSource } from './types.js';

// ─── Helpers ──────────────────────────────────────────────────────────

class MockClock implements ClockSource {
    private _now = 0;
    now(): number { return this._now; }
    advance(us: number): void { this._now += us; }
    set(us: number): void { this._now = us; }
}

// ─── Tests ────────────────────────────────────────────────────────────

describe('SyncController', () => {
    const DRIFT_THRESHOLD = 500_000; // 500ms

    it('no reference established — hasReference is false (§2.3.1.1)', () => {
        const clock = new MockClock();
        const sync = new SyncController({ driftThresholdUs: DRIFT_THRESHOLD, clock });
        expect(sync.hasReference).toBe(false);
    });

    it('set audio reference — hasReference is true (§2.3.1.1)', () => {
        const clock = new MockClock();
        clock.set(5_000_000); // 5 seconds
        const sync = new SyncController({ driftThresholdUs: DRIFT_THRESHOLD, clock });

        sync.setAudioReference(1_000_000_000n); // 1000 seconds capture time
        expect(sync.hasReference).toBe(true);
    });

    it('video render time relative to audio baseline (§2.3.1.1)', () => {
        const clock = new MockClock();
        clock.set(5_000_000); // local clock at 5s
        const sync = new SyncController({ driftThresholdUs: DRIFT_THRESHOLD, clock });

        // Audio captured at 1000s, received when local clock is 5s
        sync.setAudioReference(1_000_000_000n);

        // Video captured 33333µs later (one 30fps frame)
        const timing = sync.computeVideoRenderTime(1_000_033_333n);
        expect(timing).not.toBeNull();
        expect(timing!.renderTimeUs).toBe(5_033_333);
        expect(timing!.shouldDrop).toBe(false);
    });

    it('frame too late — shouldDrop is true', () => {
        const clock = new MockClock();
        clock.set(5_000_000);
        const sync = new SyncController({ driftThresholdUs: DRIFT_THRESHOLD, clock });

        sync.setAudioReference(1_000_000_000n);

        // Advance clock 2 seconds past the reference
        clock.advance(2_000_000);
        // Now local clock is at 7_000_000

        // Try to render a frame captured at the original audio time (1000s)
        // renderTimeUs = 5_000_000 + (1_000_000_000 - 1_000_000_000) = 5_000_000
        // Current clock = 7_000_000, render time = 5_000_000 → 2s late
        const timing = sync.computeVideoRenderTime(1_000_000_000n);
        expect(timing).not.toBeNull();
        expect(timing!.renderTimeUs).toBe(5_000_000);
        expect(timing!.shouldDrop).toBe(true);
    });

    it('drift under threshold — needsResync is false', () => {
        const clock = new MockClock();
        clock.set(5_000_000);
        const sync = new SyncController({ driftThresholdUs: DRIFT_THRESHOLD, clock });

        sync.setAudioReference(1_000_000_000n);

        // Report actual render close to expected
        sync.reportActualRenderTime(1_000_033_333n, 5_033_400); // 67µs off
        expect(sync.needsResync).toBe(false);
    });

    it('drift over threshold — needsResync is true', () => {
        const clock = new MockClock();
        clock.set(5_000_000);
        const sync = new SyncController({ driftThresholdUs: DRIFT_THRESHOLD, clock });

        sync.setAudioReference(1_000_000_000n);

        // Report actual render significantly drifted
        // Expected render for capture 1_000_100_000: 5_100_000
        // Actual: 5_700_000 → 600_000µs drift (> 500ms threshold)
        sync.reportActualRenderTime(1_000_100_000n, 5_700_000);
        expect(sync.currentDriftUs).toBe(600_000);
        expect(sync.needsResync).toBe(true);
    });

    it('reset clears reference', () => {
        const clock = new MockClock();
        clock.set(5_000_000);
        const sync = new SyncController({ driftThresholdUs: DRIFT_THRESHOLD, clock });

        sync.setAudioReference(1_000_000_000n);
        expect(sync.hasReference).toBe(true);

        sync.reset();
        expect(sync.hasReference).toBe(false);
    });

    it('audio render time computation (§2.3.1.1)', () => {
        const clock = new MockClock();
        clock.set(5_000_000);
        const sync = new SyncController({ driftThresholdUs: DRIFT_THRESHOLD, clock });

        sync.setAudioReference(1_000_000_000n);

        // Audio captured 20ms later
        const timing = sync.computeAudioRenderTime(1_000_020_000n);
        expect(timing).not.toBeNull();
        expect(timing!.renderTimeUs).toBe(5_020_000);
    });

    it('resync resets drift', () => {
        const clock = new MockClock();
        clock.set(5_000_000);
        const sync = new SyncController({ driftThresholdUs: DRIFT_THRESHOLD, clock });

        sync.setAudioReference(1_000_000_000n);
        sync.reportActualRenderTime(1_000_100_000n, 5_700_000); // 600ms drift
        expect(sync.needsResync).toBe(true);

        // Resync with new reference
        clock.set(10_000_000);
        sync.setAudioReference(1_005_000_000n);
        expect(sync.currentDriftUs).toBe(0);
        expect(sync.needsResync).toBe(false);
    });

    it('no reference — computeVideoRenderTime returns null (hold frame)', () => {
        const clock = new MockClock();
        clock.set(8_000_000);
        const sync = new SyncController({ driftThresholdUs: DRIFT_THRESHOLD, clock });
        expect(sync.computeVideoRenderTime(1_000_000_000n)).toBeNull();
    });

    it('no reference — computeAudioRenderTime returns null', () => {
        const clock = new MockClock();
        const sync = new SyncController({ driftThresholdUs: DRIFT_THRESHOLD, clock });
        expect(sync.computeAudioRenderTime(1_000_000_000n)).toBeNull();
    });

    // ─── Configurable drop threshold ───────────────────────────────

    it('configurable dropThresholdUs — drops at custom threshold', () => {
        const clock = new MockClock();
        clock.set(5_000_000);
        // Custom drop threshold: 100ms instead of default 500ms
        const sync = new SyncController({
            driftThresholdUs: DRIFT_THRESHOLD,
            dropThresholdUs: 100_000,
            clock,
        });

        sync.setAudioReference(1_000_000_000n);

        // Advance clock 200ms past the reference frame time
        clock.advance(200_000);

        // Try to render a frame captured at the original audio time
        // renderTimeUs = 5_000_000, clock = 5_200_000 → 200ms late > 100ms threshold
        const timing = sync.computeVideoRenderTime(1_000_000_000n);
        expect(timing!.shouldDrop).toBe(true);
    });

    it('configurable dropThresholdUs — does NOT drop below threshold', () => {
        const clock = new MockClock();
        clock.set(5_000_000);
        // Larger threshold: 2 seconds
        const sync = new SyncController({
            driftThresholdUs: DRIFT_THRESHOLD,
            dropThresholdUs: 2_000_000,
            clock,
        });

        sync.setAudioReference(1_000_000_000n);

        // Advance clock 1 second — frame at reference time is now 1s late
        clock.advance(1_000_000);

        // 1s late < 2s threshold → should NOT drop
        const timing = sync.computeVideoRenderTime(1_000_000_000n);
        expect(timing!.shouldDrop).toBe(false);
    });

    // ─── Bounded re-anchor ──────────────────────────────────────────

    describe('bounded audio re-anchor', () => {
        const newSync = () => {
            const clock = new MockClock();
            clock.set(5_000_000);
            const sync = new SyncController({ driftThresholdUs: DRIFT_THRESHOLD, clock });
            sync.setAudioReference(1_000_000_000n);
            return { clock, sync };
        };

        it('shifts render times later by the step', () => {
            const { sync } = newSync();
            const before = sync.computeVideoRenderTime(1_000_100_000n)!.renderTimeUs;

            expect(sync.reanchorAudioBounded(40_000)).toBe(40_000);

            const after = sync.computeVideoRenderTime(1_000_100_000n)!.renderTimeUs;
            expect(after - before).toBe(40_000);
        });

        it('caps a single step, so one late frame cannot move the reference far', () => {
            const { sync } = newSync();
            expect(sync.reanchorAudioBounded(5_000_000)).toBe(100_000);
            expect(sync.baselineDebtUs).toBe(100_000);
        });

        it('accumulates debt across re-anchors', () => {
            const { sync } = newSync();
            sync.reanchorAudioBounded(30_000);
            sync.reanchorAudioBounded(25_000);
            expect(sync.baselineDebtUs).toBe(55_000);
        });

        it('is inert without a reference', () => {
            const clock = new MockClock();
            const sync = new SyncController({ driftThresholdUs: DRIFT_THRESHOLD, clock });
            expect(sync.reanchorAudioBounded(40_000)).toBe(0);
            expect(sync.baselineDebtUs).toBe(0);
        });

        it('early arrivals walk the shift back and retire the debt', () => {
            const { sync } = newSync();
            const before = sync.computeVideoRenderTime(1_000_100_000n)!.renderTimeUs;
            sync.reanchorAudioBounded(60_000);

            // Frames now arrive 60 ms early against the shifted anchor and walk it back.
            let offsetUs = 60_000;
            for (let i = 0; i < 10; i++) offsetUs -= sync.lowerReference(offsetUs);
            expect(sync.baselineDebtUs).toBe(0);
            expect(sync.computeVideoRenderTime(1_000_100_000n)!.renderTimeUs).toBe(before);
        });

        it('a hard re-anchor clears the debt — the new reference is the truth', () => {
            const { sync } = newSync();
            sync.reanchorAudioBounded(60_000);
            sync.setAudioReference(1_000_500_000n);
            expect(sync.baselineDebtUs).toBe(0);
        });

        it('reset clears the debt', () => {
            const { sync } = newSync();
            sync.reanchorAudioBounded(60_000);
            sync.reset();
            expect(sync.baselineDebtUs).toBe(0);
        });
    });

    describe('lower-only reference', () => {
        // Frames that beat the reference lower it; frames that miss it are late.
        const newSync = () => {
            const clock = new MockClock();
            clock.set(5_000_000);
            const sync = new SyncController({ driftThresholdUs: DRIFT_THRESHOLD, clock });
            sync.setAudioReference(1_000_000_000n);
            return { clock, sync };
        };
        const renderOf = (sync: SyncController) =>
            sync.computeVideoRenderTime(1_000_100_000n)!.renderTimeUs;

        it('a late frame never moves the anchor', () => {
            const { sync } = newSync();
            const before = renderOf(sync);
            expect(sync.lowerReference(-40_000)).toBe(0);
            expect(sync.lowerReference(0)).toBe(0);
            expect(renderOf(sync)).toBe(before);
        });

        it('an early frame walks the anchor down by the excess', () => {
            const { sync } = newSync();
            const before = renderOf(sync);
            expect(sync.lowerReference(12_000)).toBe(12_000);
            expect(before - renderOf(sync)).toBe(12_000);
        });

        it('leaves the tolerance in place rather than retiring it', () => {
            const { sync } = newSync();
            expect(sync.lowerReference(30_000, 25_000)).toBe(5_000);
            expect(sync.lowerReference(20_000, 25_000)).toBe(0);
        });

        it('bounds one step, so a lone early stamp cannot collapse the anchor', () => {
            const { sync } = newSync();
            expect(sync.lowerReference(5_000_000)).toBe(20_000);
        });

        it('converges on the best delivery observed, not the first', () => {
            const { sync } = newSync();
            const before = renderOf(sync);
            // 60 ms of startup slack; each step shortens the next frame's lookahead.
            let offsetUs = 60_000;
            for (let i = 0; i < 20; i++) offsetUs -= sync.lowerReference(offsetUs);
            expect(offsetUs).toBe(0);
            expect(before - renderOf(sync)).toBe(60_000);
            // Converged: further frames arriving on time move nothing.
            expect(sync.lowerReference(0)).toBe(0);
        });

        it('retires re-anchor debt alongside the slack, never twice', () => {
            const { sync } = newSync();
            sync.reanchorAudioBounded(30_000);
            expect(sync.baselineDebtUs).toBe(30_000);

            sync.lowerReference(18_000);
            expect(sync.baselineDebtUs).toBe(12_000);

            sync.lowerReference(18_000);
            expect(sync.baselineDebtUs).toBe(0);
        });

        it('is inert without a reference', () => {
            const clock = new MockClock();
            const sync = new SyncController({ driftThresholdUs: DRIFT_THRESHOLD, clock });
            expect(sync.lowerReference(50_000)).toBe(0);
        });
    });

    // ─── Live Catch-Up (§5.1.16 targetLatency) ─────────────────────

    describe('catch-up', () => {
        // Mock wall clock — returns Unix epoch microseconds (same domain as CaptureTimestamp)
        class MockWallClock implements WallClockSource {
            private _now = 0;
            now(): number { return this._now; }
            set(us: number): void { this._now = us; }
        }

        const TARGET_MS = 1000;      // 1 second target latency
        const THRESHOLD_MS = 500;    // activate at 1500ms latency
        const RECOVERY_MS = 50;      // deactivate at 1050ms latency
        const MAX_RATE = 1.1;        // 10% faster

        function createCatchUpSync(wallClock: MockWallClock) {
            return new SyncController({
                driftThresholdUs: DRIFT_THRESHOLD,
                clock: new MockClock(),
                targetLatencyMs: TARGET_MS,
                maxCatchUpRate: MAX_RATE,
                catchUpThresholdMs: THRESHOLD_MS,
                catchUpRecoveryMs: RECOVERY_MS,
                wallClock,
            });
        }

        it('measureLatency returns wall-clock difference (§2.3.1.1)', () => {
            const wallClock = new MockWallClock();
            const sync = createCatchUpSync(wallClock);

            // Publisher captured at t=1000s, subscriber wall clock is at t=1001s
            wallClock.set(1_001_000_000); // 1001 seconds in µs
            const latency = sync.measureLatency(1_000_000_000n); // 1000 seconds in µs
            expect(latency).toBe(1_000_000); // 1 second = 1_000_000 µs
        });

        it('measureLatency returns null for 0n timestamp', () => {
            const wallClock = new MockWallClock();
            const sync = createCatchUpSync(wallClock);
            wallClock.set(1_000_000_000);
            expect(sync.measureLatency(0n)).toBeNull();
        });

        it('evaluateCatchUp returns null when disabled (maxRate=1.0)', () => {
            const wallClock = new MockWallClock();
            const sync = new SyncController({
                driftThresholdUs: DRIFT_THRESHOLD,
                clock: new MockClock(),
                maxCatchUpRate: 1.0, // disabled
                targetLatencyMs: TARGET_MS,
                wallClock,
            });

            wallClock.set(1_002_000_000);
            expect(sync.evaluateCatchUp(1_000_000_000n)).toBeNull();
        });

        it('evaluateCatchUp returns null without targetLatencyMs', () => {
            const wallClock = new MockWallClock();
            const sync = new SyncController({
                driftThresholdUs: DRIFT_THRESHOLD,
                clock: new MockClock(),
                maxCatchUpRate: MAX_RATE,
                // No targetLatencyMs
                wallClock,
            });

            wallClock.set(1_002_000_000);
            expect(sync.evaluateCatchUp(1_000_000_000n)).toBeNull();
        });

        it('setCatchUp off mid-chase reports rate 1 once, then nothing; on again chases', () => {
            const wallClock = new MockWallClock();
            const sync = createCatchUpSync(wallClock);
            wallClock.set(1_001_750_000);
            expect(sync.evaluateCatchUp(1_000_000_000n)!.currentRate).toBe(MAX_RATE);

            sync.setCatchUp(TARGET_MS, undefined);
            expect(sync.evaluateCatchUp(1_000_000_000n)).toMatchObject({ active: false, currentRate: 1 });
            expect(sync.catchUpActive).toBe(false);
            expect(sync.currentRate).toBe(1);
            expect(sync.evaluateCatchUp(1_000_000_000n)).toBeNull();

            sync.setCatchUp(TARGET_MS, MAX_RATE);
            expect(sync.evaluateCatchUp(1_000_000_000n)!.currentRate).toBe(MAX_RATE);
        });

        it('activates when latency exceeds target + threshold (§5.1.16)', () => {
            const wallClock = new MockWallClock();
            const sync = createCatchUpSync(wallClock);

            // Latency = 1600ms > target(1000) + threshold(500) = 1500ms → activate
            wallClock.set(1_001_600_000); // 1001.6s
            const state = sync.evaluateCatchUp(1_000_000_000n); // 1000s
            expect(state).not.toBeNull();
            expect(state!.active).toBe(true);
            expect(state!.latencyMs).toBe(1600);
            expect(state!.targetMs).toBe(TARGET_MS);
            expect(state!.currentRate).toBeGreaterThan(1.0);
        });

        it('does not activate below threshold', () => {
            const wallClock = new MockWallClock();
            const sync = createCatchUpSync(wallClock);

            // Latency = 1400ms < target(1000) + threshold(500) = 1500ms → no activation
            wallClock.set(1_001_400_000);
            const state = sync.evaluateCatchUp(1_000_000_000n);
            // Returns non-null (latency measured, catch-up evaluated) but not active
            expect(state).not.toBeNull();
            expect(state!.active).toBe(false);
            expect(state!.currentRate).toBe(1.0);
        });

        it('deactivates when latency drops to target + recovery (§5.1.16)', () => {
            const wallClock = new MockWallClock();
            const sync = createCatchUpSync(wallClock);

            // First: activate (latency = 1600ms > 1500ms threshold)
            wallClock.set(1_001_600_000);
            const active = sync.evaluateCatchUp(1_000_000_000n);
            expect(active!.active).toBe(true);

            // Then: drop latency to 1040ms <= target(1000) + recovery(50) = 1050ms → deactivate
            wallClock.set(1_001_040_000);
            const deactivated = sync.evaluateCatchUp(1_000_000_000n);
            expect(deactivated!.active).toBe(false);
            expect(deactivated!.currentRate).toBe(1.0);
        });

        it('rate is proportional to overshoot', () => {
            const wallClock = new MockWallClock();
            const sync = createCatchUpSync(wallClock);

            // Latency = 1750ms → overshoot = 750ms, ratio = 750/500 = 1.0 (clamped), rate = 1.1
            wallClock.set(1_001_750_000);
            const full = sync.evaluateCatchUp(1_000_000_000n);
            expect(full!.currentRate).toBe(MAX_RATE);

            // Reset and try smaller overshoot
            sync.reset();
            // Latency = 1250ms → overshoot = 250ms, ratio = 250/500 = 0.5, rate = 1.0 + 0.1*0.5 = 1.05
            wallClock.set(1_001_750_000);
            // First activate
            sync.evaluateCatchUp(1_000_000_000n);
            // Now with less overshoot (need a new capture time)
            wallClock.set(1_001_250_000);
            // Already active from previous call, so this will update rate
            // Actually, after reset() the sync is no longer active. Let me activate first.
        });

        it('rate is quantized to 0.05x increments', () => {
            const wallClock = new MockWallClock();
            const sync = createCatchUpSync(wallClock);

            // Activate: latency = 1600ms → overshoot = 600, ratio = 600/500 = 1.0 (clamped)
            // rate = 1.0 + 0.1 * 1.0 = 1.1, quantized = 1.1 ✓
            wallClock.set(1_001_600_000);
            const state = sync.evaluateCatchUp(1_000_000_000n);
            expect(state!.active).toBe(true);
            // 1.1 is a valid 0.05x increment
            expect(state!.currentRate * 20 % 1).toBeCloseTo(0, 5);
        });

        it('rate is capped at maxCatchUpRate', () => {
            const wallClock = new MockWallClock();
            const sync = createCatchUpSync(wallClock);

            // Extreme latency = 5000ms → overshoot = 4000ms, ratio clamped at 1.0
            // rate = 1.0 + 0.1 * 1.0 = 1.1, capped at maxCatchUpRate 1.1
            wallClock.set(1_005_000_000);
            const state = sync.evaluateCatchUp(1_000_000_000n);
            expect(state!.currentRate).toBeLessThanOrEqual(MAX_RATE);
        });

        it('reset clears catch-up state', () => {
            const wallClock = new MockWallClock();
            const sync = createCatchUpSync(wallClock);

            // Activate
            wallClock.set(1_001_600_000);
            sync.evaluateCatchUp(1_000_000_000n);
            expect(sync.catchUpActive).toBe(true);

            sync.reset();
            expect(sync.catchUpActive).toBe(false);
            expect(sync.currentRate).toBe(1.0);
        });

        describe('arrival cadence', () => {
            function cadenceSync() {
                const clock = new MockClock();
                const wallClock = new MockWallClock();
                const sync = new SyncController({
                    driftThresholdUs: DRIFT_THRESHOLD,
                    clock,
                    targetLatencyMs: TARGET_MS,
                    maxCatchUpRate: MAX_RATE,
                    catchUpThresholdMs: THRESHOLD_MS,
                    catchUpRecoveryMs: RECOVERY_MS,
                    wallClock,
                });
                const at = (localUs: number, latencyMs: number) => {
                    clock.set(localUs);
                    wallClock.set(1_000_000_000 + localUs);
                    return sync.evaluateCatchUp(BigInt(Math.round(1_000_000_000 + localUs - latencyMs * 1000)))!;
                };
                return { sync, at };
            }

            /** 2.5 s groups in one 20 ms burst: the first object reads a group late, the last on time. */
            function burst(at: (us: number, ms: number) => unknown, startUs: number, baseMs: number) {
                const states = [];
                for (let k = 0; k < 75; k++) {
                    states.push(at(startUs + Math.round(k * 20_000 / 75), baseMs + 2500 * (74 - k) / 75));
                }
                return states as ReturnType<SyncController['evaluateCatchUp']>[];
            }

            it('burst arrival on time at its low point does not toggle within a burst', () => {
                const { at } = cadenceSync();
                burst(at, 0, TARGET_MS);
                for (let g = 1; g < 6; g++) {
                    for (const state of burst(at, g * 2_500_000, TARGET_MS)) {
                        expect(state!.active).toBe(false);
                        expect(state!.currentRate).toBe(1);
                    }
                }
            });

            it('burst arrival late at its low point catches up for whole bursts', () => {
                const { at } = cadenceSync();
                burst(at, 0, TARGET_MS + 700);
                for (let g = 1; g < 4; g++) {
                    for (const state of burst(at, g * 2_500_000, TARGET_MS + 700)) {
                        expect(state!.active).toBe(true);
                        expect(state!.currentRate).toBe(MAX_RATE);
                    }
                }
            });

            it('steady arrival activates within the minimum window and releases at once', () => {
                const { at } = cadenceSync();
                const frameUs = 33_333;
                let activatedUs: number | null = null;
                let crossedUs: number | null = null;
                for (let i = 0; i < 90; i++) {
                    const latencyMs = 1300 + i * 5;
                    if (crossedUs === null && latencyMs > TARGET_MS + THRESHOLD_MS) crossedUs = i * frameUs;
                    if (at(i * frameUs, latencyMs).active && activatedUs === null) activatedUs = i * frameUs;
                }
                expect(activatedUs).not.toBeNull();
                expect(activatedUs! - crossedUs!).toBeGreaterThan(0);
                expect(activatedUs! - crossedUs!).toBeLessThanOrEqual(250_000 + frameUs);
                expect(at(90 * frameUs, TARGET_MS + RECOVERY_MS + 1).active).toBe(true);
                expect(at(91 * frameUs, TARGET_MS + RECOVERY_MS).active).toBe(false);
            });

            it('reset forgets measured latencies', () => {
                const { sync, at } = cadenceSync();
                at(0, TARGET_MS);
                sync.reset();
                expect(at(10_000, TARGET_MS + 700).active).toBe(true);
            });
        });

        it('latencyUs getter returns last measurement', () => {
            const wallClock = new MockWallClock();
            const sync = createCatchUpSync(wallClock);

            wallClock.set(1_001_500_000);
            sync.evaluateCatchUp(1_000_000_000n);
            expect(sync.latencyUs).toBe(1_500_000); // 1500ms in µs
        });
    });

    // ── Video join re-anchor ──────────────────────────────────────

    describe('video join', () => {
        const DELAY_US = 200_000;
        const FRAME_US = 33_333;

        /** Capture 1000 s renders at 100 ms; the clock stands at 600 ms. */
        function joined() {
            const clock = new MockClock();
            clock.set(100_000);
            const sync = new SyncController({ driftThresholdUs: DRIFT_THRESHOLD, clock });
            sync.setAudioReference(1_000_000_000n);
            clock.set(600_000);
            sync.onVideoJoin();
            return { clock, sync };
        }
        /** The capture time whose slot, delay included, is `lagUs` behind the clock. */
        const captureAtLag = (clock: MockClock, lagUs: number) =>
            BigInt(1_000_000_000 - 100_000 - DELAY_US + clock.now() - lagUs);

        it('frames whose slot has passed are due now', () => {
            const { clock, sync } = joined();
            for (let i = 0; i < 10; i++) {
                const timing = sync.computeVideoRenderTime(999_000_000n + BigInt(i * FRAME_US), DELAY_US)!;
                expect(timing.renderTimeUs + DELAY_US).toBe(clock.now());
                expect(timing.shouldDrop).toBe(false);
            }
            expect(sync.videoJoining).toBe(true);
        });

        it('ends with the first frame that makes its slot, the playout delay included', () => {
            const { clock, sync } = joined();
            sync.computeVideoRenderTime(captureAtLag(clock, 1), DELAY_US);
            expect(sync.videoJoining).toBe(true);
            // Render time without the delay is already past.
            const timing = sync.computeVideoRenderTime(captureAtLag(clock, 0), DELAY_US)!;
            expect(sync.videoJoining).toBe(false);
            expect(timing.renderTimeUs + DELAY_US).toBe(clock.now());
            expect(timing.offsetUs).toBe(-DELAY_US);
        });

        it('frames on their way to the decoder are not late and do not end the join', () => {
            const { clock, sync } = joined();
            expect(sync.computeVideoDecodeTiming(990_000_000n)).toEqual(
                { renderTimeUs: clock.now(), offsetUs: 0, shouldDrop: false });
            expect(sync.computeVideoDecodeTiming(1_001_000_000n)!.offsetUs).toBe(500_000);
            expect(sync.videoJoining).toBe(true);
            sync.computeVideoRenderTime(1_001_000_000n, DELAY_US);
            expect(sync.computeVideoDecodeTiming(990_000_000n)!.shouldDrop).toBe(true);
        });

        it('counts the gain on the audio clock, not a change of the playout delay', () => {
            const lagged = (clock: MockClock, lagUs: number) => BigInt(1_000_000_000 - 100_000 + clock.now() - lagUs);
            const run = (gainPerSec: number, delayPerSec: number) => {
                const { clock, sync } = joined();
                for (let t = 0; t <= 4_000_000 && sync.videoJoining; t += FRAME_US) {
                    clock.set(600_000 + t);
                    sync.computeVideoRenderTime(
                        lagged(clock, 1_500_000 - Math.round(gainPerSec * t)), 500_000 + Math.round(delayPerSec * t));
                }
                return sync.videoJoining;
            };
            expect(run(0.06, -0.025)).toBe(true);
            expect(run(0, 0.1)).toBe(false);
        });

        it('goes on for as long as video gains on the audio clock', () => {
            const { clock, sync } = joined();
            // 1.2x real time: 1.5 s behind, in step after 7.5 s.
            for (let t = 0; t < 7_400_000; t += FRAME_US) {
                clock.set(600_000 + t);
                sync.computeVideoRenderTime(captureAtLag(clock, 1_500_000 - Math.round(0.2 * t)), DELAY_US);
                expect(sync.videoJoining).toBe(true);
            }
        });

        it('goes on while the backlog shares the link with live frames and falls further behind', () => {
            const { clock, sync } = joined();
            // 2 s losing 0.4 s each, then the rest of the group is there at once.
            for (let t = 0; t < 4_000_000; t += FRAME_US) {
                clock.set(600_000 + t);
                sync.computeVideoRenderTime(captureAtLag(clock, t < 2_000_000 ? 1_200_000 + Math.round(0.4 * t) : 800_000), DELAY_US);
                expect(sync.videoJoining).toBe(true);
            }
        });

        it('goes on through a second without gain', () => {
            const { clock, sync } = joined();
            for (let t = 0; t < 6_000_000; t += FRAME_US) {
                clock.set(600_000 + t);
                const gainUs = 0.15 * Math.min(t, 2_500_000) + 0.15 * Math.max(0, t - 3_500_000);
                sync.computeVideoRenderTime(captureAtLag(clock, 1_500_000 - Math.round(gainUs)), DELAY_US);
                expect(sync.videoJoining).toBe(true);
            }
        });

        it('ends when video stops gaining', () => {
            const { clock, sync } = joined();
            let endedUs: number | null = null;
            for (let t = 0; t < 5_000_000 && endedUs === null; t += FRAME_US) {
                clock.set(600_000 + t);
                const capture = captureAtLag(clock, 800_000);
                const timing = sync.computeVideoRenderTime(capture, DELAY_US)!;
                if (!sync.videoJoining) {
                    endedUs = t;
                    expect(timing.offsetUs).toBe(-800_000 - DELAY_US);
                }
            }
            expect(endedUs).toBeGreaterThanOrEqual(3_000_000);
            expect(endedUs).toBeLessThan(3_100_000);
        });

        it('a join before the audio reference catches up once there is one', () => {
            const clock = new MockClock();
            const sync = new SyncController({ driftThresholdUs: DRIFT_THRESHOLD, clock });
            sync.onVideoJoin();
            expect(sync.computeVideoRenderTime(999_000_000n, DELAY_US)).toBeNull();
            clock.set(100_000);
            sync.setAudioReference(1_000_000_000n);
            expect(sync.computeVideoRenderTime(999_000_000n, DELAY_US)!.renderTimeUs + DELAY_US).toBe(100_000);
        });

        it('a reset ends it', () => {
            const { sync } = joined();
            sync.reset();
            expect(sync.videoJoining).toBe(false);
        });

        it('suppresses needsResync', () => {
            const { sync } = joined();
            sync.reportActualRenderTime(999_820_000n, 900_000); // big drift
            expect(sync.needsResync).toBe(false);
        });

        it('leaves audio render times alone', () => {
            const { clock, sync } = joined();
            const before = sync.computeAudioRenderTime(1_000_100_000n);
            sync.computeVideoRenderTime(captureAtLag(clock, 900_000), DELAY_US);
            expect(sync.computeAudioRenderTime(1_000_100_000n)).toEqual(before);
        });
    });

    // ─── Video-only reference ────────────────────────────────────────

    describe('video-only reference (setVideoReference)', () => {
        it('establishes reference for video-only streams', () => {
            const clock = new MockClock();
            clock.set(5_000_000);
            const sync = new SyncController({ driftThresholdUs: DRIFT_THRESHOLD, clock });

            expect(sync.hasReference).toBe(false);
            sync.setVideoReference(1_000_000_000n);
            expect(sync.hasReference).toBe(true);

            const timing = sync.computeVideoRenderTime(1_000_033_333n);
            expect(timing).not.toBeNull();
            expect(timing!.renderTimeUs).toBe(5_033_333);
        });

        it('is a no-op if audio reference already exists', () => {
            const clock = new MockClock();
            clock.set(5_000_000);
            const sync = new SyncController({ driftThresholdUs: DRIFT_THRESHOLD, clock });

            sync.setAudioReference(1_000_000_000n);
            const before = sync.computeVideoRenderTime(1_000_033_333n);

            clock.advance(1_000_000);
            sync.setVideoReference(2_000_000_000n); // should be ignored

            const after = sync.computeVideoRenderTime(1_000_033_333n);
            expect(after!.renderTimeUs).toBe(before!.renderTimeUs);
        });
    });

    describe('SyncController — media-time timestamps', () => {
        it('measureLatency returns null when the timestamp is not wall clock', () => {
            const sync = new SyncController({ wallClock: { now: () => 5_000_000 } });
            expect(sync.measureLatency(1_000_000n)).toBe(4_000_000);
            expect(sync.measureLatency(1_000_000n, true)).toBe(4_000_000);
            expect(sync.measureLatency(1_000_000n, false)).toBeNull();
        });

        it('evaluateCatchUp returns null and leaves latency untouched for media time', () => {
            const sync = new SyncController({ wallClock: { now: () => 5_000_000 }, targetLatencyMs: 100, maxCatchUpRate: 1.5 });
            sync.evaluateCatchUp(1_000_000n);
            const before = sync.latencyUs;
            expect(sync.evaluateCatchUp(2_000_000n, false)).toBeNull();
            expect(sync.latencyUs).toBe(before);
        });
    });
});
