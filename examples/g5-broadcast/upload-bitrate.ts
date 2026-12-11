/**
 * The video bitrate an upload can carry: lowered while encoded video waits to
 * be sent, raised again step by step once it no longer does. DOM-free.
 */

/** Video not yet sent. */
export interface VideoBacklog {
  /** Media time from the chunk being sent to the newest one, ms. */
  readonly ms: number;
  readonly bytes: number;
}

/** Waiting video that counts as a slow upload; a large keyframe passes below it. */
const SLOW_MS = 250;
/** How long it must last, and the window the send rate is measured over. */
const WINDOW_MS = 1_000;
/** Share of the measured send rate to settle at. */
const HEADROOM = 0.8;
/** After a cut the backlog must shrink to this share in this time, or the bitrate is cut again. */
const CLEARING = 0.8;
const CLEARING_MS = 2_000;
/** Shortest clearing that gives a send rate. */
const CLEAR_MEASURE_MS = 500;
/** Lowest share of the chosen bitrate. */
const FLOOR = 0.2;
/** Raise step, as a share of the chosen bitrate, and the calm time before each. */
const RAISE = 0.1;
const RAISE_AFTER_MS = 5_000;
/** Calm time at a bitrate that was too high before, and before returning to it;
 *  the latter doubles each time a raise fails. */
const RETRY_AFTER_MS = 10_000;
const RETRY_AFTER_MAX_MS = 30_000;

interface Sample { atMs: number; backlogBytes: number; sentBytes: number }

export class UploadBitrate {
  private bps: number;
  /** The bitrate last found too high. */
  private failedBps: number | null = null;
  private retryAfterMs = RETRY_AFTER_MS;
  private raisedLast = false;
  /** Readings of the current slow spell, at most one window; empty when calm. */
  private slow: Sample[] = [];
  private calmSinceMs: number | null = null;
  private lastSentBytes = 0;
  /** The last cut, until its backlog has cleared. */
  private clearing: {
    atMs: number; sentBytes: number; settleBps: number; checkedMs: number; checkedBytes: number;
  } | null = null;

  /** @param chosenBps the broadcaster's setting, never exceeded */
  constructor(readonly chosenBps: number) { this.bps = chosenBps; }

  get currentBps(): number { return this.bps; }

  /**
   * One reading, taken per encoded frame. `sentBytes` is the running total of
   * video sent; a lower total than before is a new session, which keeps the
   * bitrate but not its measurements. Returns the new bitrate when it changes,
   * else null.
   */
  update(nowMs: number, backlog: VideoBacklog, sentBytes: number): number | null {
    if (sentBytes < this.lastSentBytes) {
      this.slow = [];
      this.clearing = null;
    }
    this.lastSentBytes = sentBytes;
    if (backlog.ms <= SLOW_MS) {
      this.slow = [];
      if (this.calmSinceMs === null) {
        this.calmSinceMs = nowMs;
        this.measureClearing(nowMs, sentBytes);
      }
      return this.clearing ? this.settle(nowMs) : this.raise(nowMs);
    }
    this.calmSinceMs = null;
    this.slow.push({ atMs: nowMs, backlogBytes: backlog.bytes, sentBytes });
    while (this.slow.length > 1 && nowMs - this.slow[1]!.atMs >= WINDOW_MS) this.slow.shift();
    return this.lower(nowMs, backlog.bytes, sentBytes);
  }

  private lower(nowMs: number, backlogBytes: number, sentBytes: number): number | null {
    const first = this.slow[0]!;
    const spanMs = nowMs - first.atMs;
    if (spanMs < WINDOW_MS) return null;
    const cut = this.clearing;
    if (cut === null) {
      if (backlogBytes < first.backlogBytes) return null;
    } else {
      if (nowMs - cut.checkedMs < CLEARING_MS) return null;
      const clears = backlogBytes < cut.checkedBytes * CLEARING;
      cut.checkedMs = nowMs;
      cut.checkedBytes = backlogBytes;
      if (clears) return null;
    }
    const sentBps = bitsPerSecond(sentBytes - first.sentBytes, spanMs);
    // At most halved at once: a short stop sends nothing and says little about the rate.
    const least = Math.max(this.bps / 2, this.chosenBps * FLOOR);
    const next = Math.round(Math.max(sentBps * HEADROOM, least));
    if (next >= this.bps) return null;
    this.retryAfterMs = this.raisedLast ? Math.min(this.retryAfterMs * 2, RETRY_AFTER_MAX_MS) : RETRY_AFTER_MS;
    this.raisedLast = false;
    this.failedBps = this.bps;
    this.clearing = { atMs: nowMs, sentBytes, settleBps: next, checkedMs: nowMs, checkedBytes: backlogBytes };
    this.bps = next;
    return next;
  }

  /** The upload was busy until the backlog cleared, which measures it better than the cut did. */
  private measureClearing(nowMs: number, sentBytes: number): void {
    const cut = this.clearing;
    if (!cut || nowMs - cut.atMs < CLEAR_MEASURE_MS) return;
    const bps = Math.round(bitsPerSecond(sentBytes - cut.sentBytes, nowMs - cut.atMs) * HEADROOM);
    cut.settleBps = Math.min(Math.max(cut.settleBps, bps), this.chosenBps);
  }

  private settle(nowMs: number): number | null {
    if (nowMs - this.calmSinceMs! < WINDOW_MS) return null;
    const { settleBps } = this.clearing!;
    this.clearing = null;
    this.calmSinceMs = nowMs;
    if (settleBps <= this.bps) return null;
    this.raisedLast = this.atFailed(settleBps);
    this.bps = settleBps;
    return settleBps;
  }

  private raise(nowMs: number): number | null {
    if (this.bps >= this.chosenBps) return null;
    const next = Math.min(Math.round(this.bps + this.chosenBps * RAISE), this.chosenBps);
    const held = this.atFailed(this.bps);
    const waitMs = held ? RETRY_AFTER_MS : this.atFailed(next) ? this.retryAfterMs : RAISE_AFTER_MS;
    if (nowMs - this.calmSinceMs! < waitMs) return null;
    if (held) this.failedBps = null;
    this.raisedLast = true;
    this.bps = next;
    this.calmSinceMs = nowMs;
    return next;
  }

  /** At the bitrate last found too high, or within half a step of it. */
  private atFailed(bps: number): boolean {
    return this.failedBps !== null && bps > this.failedBps - (this.chosenBps * RAISE) / 2;
  }
}

const bitsPerSecond = (bytes: number, ms: number): number => (bytes * 8_000) / ms;
