/**
 * AudioAlignedClock — audio-backed shared clock for A/V sync.
 *
 * When an AudioContext is attached and running, reads the audio hardware
 * clock via getOutputTimestamp(). When no AudioContext exists (video-only,
 * muted autoplay) or its output stops or crawls, runs on performance.now().
 *
 * Eliminates A/V drift caused by separate crystal oscillators driving
 * performance.now() and AudioContext.currentTime (10-50 ppm apart).
 *
 * Implements ClockSource from @openmoq/playback — the sans-I/O playback
 * core never knows which physical clock it's running on.
 *
 * @see W3C Web Audio API §10.3 (AudioContext.getOutputTimestamp)
 * @module
 */

import type { ClockSource } from '@openmoq/playback';

/** Output time lost within LOSS_WINDOW_MS, or age of the last output, that makes the audio clock unusable. */
const LOST_OUTPUT_MS = 500;
/** Loss is counted per window, so crystal drift never adds up to LOST_OUTPUT_MS. */
const LOSS_WINDOW_MS = 5_000;
/** Output must hold its rate this long, within STEADY_TOLERANCE_MS, before the clock follows it again. */
const STEADY_MS = 2_000;
const STEADY_TOLERANCE_MS = 100;

/**
 * A ClockSource that tracks the audio hardware clock when available,
 * falling back to performance.now() when not.
 *
 * Usage:
 * 1. Pass as `clock` to MoqtPlayer config and CanvasRenderer/WebAudioOutput
 * 2. Call `attachAudioContext()` when AudioContext is created/resumed
 * 3. Call `detachAudioContext()` when AudioContext is closed/suspended for muted autoplay
 *
 * The clock is continuous across the attach transition — no timeline jump.
 */
export class AudioAlignedClock implements ClockSource {
  private audioCtx: AudioContext | null = null;

  /**
   * Offset that maps audio clock domain to performance.now domain.
   * Set at anchor time: anchorOffsetUs = perfTimeUs - audioTimeUs.
   * Preserves continuity: audioTimeUs + anchorOffsetUs === perfTimeUs at anchor.
   */
  private anchorOffsetUs = 0;

  /** How far this clock runs ahead of performance.now when audio does not drive it. */
  private wallOffsetUs = 0;

  /** performance.now minus context time at the start of the current window; it grows as output time is lost. */
  private refLagMs = 0;
  private refPerfMs = 0;

  /** Output stopped or crawled; the clock waits for it to run steadily. */
  private outputLost = false;

  /** Whether we've successfully anchored to the audio clock. */
  private anchored = false;

  /** Speaker output latency in microseconds. */
  private outputLatencyUs = 0;

  /** Last returned value — enforces monotonic contract of ClockSource. */
  private lastNowUs = 0;
  /** Whether the context was running at the last read: a suspension stops its clock. */
  private wasRunning = false;

  /**
   * Current time in microseconds.
   *
   * When audio is running and getOutputTimestamp() returns nonzero,
   * returns audio-backed time (same oscillator as audio playout).
   * Otherwise, and while the output loses time, follows performance.now().
   */
  now(): number {
    const running = this.audioCtx?.state === 'running';
    // Context time stood still while suspended: re-anchor once it runs again.
    if (running && !this.wasRunning) this.anchored = false;
    this.wasRunning = running;
    if (this.audioCtx && running) {
      const ts = this.audioCtx.getOutputTimestamp();

      const ctxTime = ts.contextTime ?? 0;
      const perfTime = ts.performanceTime ?? 0;

      if (perfTime > 0 && ctxTime > 0 && this.outputUsable(ctxTime, perfTime)) {
        if (!this.anchored) {
          this.anchor(ctxTime, perfTime);
        }

        // Extrapolate from the correlated pair to "right now".
        // getOutputTimestamp() is snapped to the last audio render quantum
        // (~2.67ms at 48kHz). The extrapolation uses performance.now() for
        // just this short interval — drift over 2-5ms at 50ppm is <0.25µs.
        const elapsedSinceSampleMs = performance.now() - perfTime;
        const audioNowUs = ctxTime * 1_000_000
          + elapsedSinceSampleMs * 1_000;

        this.lastNowUs = Math.max(this.lastNowUs, audioNowUs + this.anchorOffsetUs);
        return this.lastNowUs;
      }
    }

    // Fallback: performance.now() domain
    this.lastNowUs = Math.max(this.lastNowUs, performance.now() * 1_000 + this.wallOffsetUs);
    return this.lastNowUs;
  }

  /**
   * Attach an AudioContext. Call when AudioContext is created/resumed.
   * Does NOT immediately switch clocks — waits for getOutputTimestamp()
   * to return nonzero values (audio hardware actually running).
   */
  attachAudioContext(ctx: AudioContext): void {
    this.audioCtx = ctx;
    this.anchored = false;
    this.outputLost = false;
    this.outputLatencyUs = ((ctx as any).outputLatency ?? 0) * 1_000_000;
  }

  /**
   * Detach AudioContext (e.g., on close/suspend for muted autoplay).
   * Reverts to performance.now() fallback seamlessly.
   */
  detachAudioContext(): void {
    this.audioCtx = null;
    this.anchored = false;
    this.outputLost = false;
    this.outputLatencyUs = 0;
  }

  /**
   * Speaker output latency in microseconds.
   * Separate from jitter cushion — applied to video render times
   * to compensate for audio hardware pipeline delay.
   */
  get speakerLatencyUs(): number {
    return this.outputLatencyUs;
  }

  /** Whether the clock is currently audio-backed. */
  get isAudioBacked(): boolean {
    return this.anchored;
  }

  // ─── Internal ──────────────────────────────────────────────────

  /**
   * Whether the output keeps time. A context can report "running" while its
   * device hangs: the timestamp pair then freezes, and comes back with the
   * context time behind by as long as the hang.
   */
  private outputUsable(contextTime: number, performanceTime: number): boolean {
    const perfMs = performance.now();
    const lagMs = performanceTime - contextTime * 1_000;
    const stale = perfMs - performanceTime > LOST_OUTPUT_MS;

    if (this.anchored) {
      if (stale || lagMs - this.refLagMs > LOST_OUTPUT_MS) {
        // Carry on from where the clock was before the loss.
        this.wallOffsetUs = this.anchorOffsetUs - this.refLagMs * 1_000;
        this.anchored = false;
        this.outputLost = true;
      } else if (perfMs - this.refPerfMs < LOSS_WINDOW_MS) {
        return true;
      }
    } else if (!this.outputLost) {
      this.refLagMs = lagMs;
      this.refPerfMs = perfMs;
      return true;
    } else if (!stale && Math.abs(lagMs - this.refLagMs) <= STEADY_TOLERANCE_MS) {
      if (perfMs - this.refPerfMs < STEADY_MS) return false;
      this.outputLost = false;
    }
    this.refLagMs = lagMs;
    this.refPerfMs = perfMs;
    return !this.outputLost;
  }

  /**
   * Anchor the audio clock to the performance.now domain.
   *
   * Uses the correlated {contextTime, performanceTime} pair from
   * getOutputTimestamp() — both values are sampled at the same instant
   * by the browser. No separate performance.now() call needed.
   *
   * Computes anchorOffsetUs so that:
   *   audioTimeUs + anchorOffsetUs === perfTimeUs + wallOffsetUs
   *
   * This preserves continuity — existing render times (computed against
   * the old perf clock) remain valid because the new clock returns the
   * same value at the transition instant.
   */
  private anchor(contextTime: number, performanceTime: number): void {
    const perfTimeUs = performanceTime * 1_000;
    const audioTimeUs = contextTime * 1_000_000;
    this.anchorOffsetUs = perfTimeUs + this.wallOffsetUs - audioTimeUs;
    this.anchored = true;
  }
}
