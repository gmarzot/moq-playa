/** Received payload rate for one selected source lifetime, not available link capacity. */
export class ReceivedPayloadRate {
  // Measurement policy: one-second windows, five seconds of warmup, and no
  // inference through an observation gap longer than five seconds.
  private static readonly WINDOW_US = 1_000_000;
  private static readonly WARMUP_US = 5_000_000;
  private static readonly MAX_GAP_US = 5_000_000;
  private static readonly TAU_US = -1_000_000 / Math.log(0.7);
  /** The last second is kept in quarters, so a capacity drop shows within a quarter of it. */
  private static readonly QUARTER_US = 250_000;
  private startUs: number | null = null;
  private lastUs: number | null = null;
  private bytes = 0;
  private observedUs = 0;
  private estimateKbps: number | null = null;
  private quarterStartUs = 0;
  private quarterBytes = 0;
  /** [bytes, duration in µs] of the last closed quarters, oldest first. */
  private quarters: Array<[number, number]> = [];

  /** The first arrival seeds the clock; its transfer began before observation. */
  observe(bytes: number, nowUs: number): void {
    if (!Number.isSafeInteger(bytes) || bytes < 0 || !this.acceptClock(nowUs)) {
      this.reset(); return;
    }
    if (this.startUs === null) { this.startUs = this.quarterStartUs = nowUs; return; }
    if (bytes > Number.MAX_SAFE_INTEGER - this.bytes) { this.reset(); return; }
    this.bytes += bytes;
    this.quarterBytes += bytes;
    // A closing arrival belongs to the interval it closes, never both windows.
    this.closeWindow(nowUs);
  }

  /** Called by the existing player tick, including when no payload arrives. */
  advance(nowUs: number): void {
    if (!this.acceptClock(nowUs)) { this.reset(); return; }
    this.closeWindow(nowUs);
  }

  read(nowUs: number): number | null {
    this.advance(nowUs);
    return this.observedUs >= ReceivedPayloadRate.WARMUP_US ? this.estimateKbps : null;
  }

  /** Rate over the last second, unsmoothed; null while warming up. */
  readLatest(nowUs: number): number | null {
    this.advance(nowUs);
    if (this.observedUs < ReceivedPayloadRate.WARMUP_US) return null;
    let bytes = 0;
    let us = 0;
    for (const [b, d] of this.quarters) { bytes += b; us += d; }
    return us > 0 ? bytes * 8000 / us : null;
  }

  reset(): void {
    this.startUs = this.lastUs = this.estimateKbps = null;
    this.bytes = this.observedUs = this.quarterBytes = 0;
    this.quarters = [];
  }

  private acceptClock(nowUs: number): boolean {
    if (!Number.isFinite(nowUs) || nowUs < 0 || (this.lastUs !== null && nowUs < this.lastUs)) return false;
    if (this.lastUs !== null && nowUs - this.lastUs > ReceivedPayloadRate.MAX_GAP_US) this.reset();
    this.lastUs = nowUs;
    return true;
  }

  private closeWindow(nowUs: number): void {
    if (this.startUs === null) return;
    const quarterUs = nowUs - this.quarterStartUs;
    if (quarterUs >= ReceivedPayloadRate.QUARTER_US) {
      this.quarters.push([this.quarterBytes, quarterUs]);
      // Only the quarters that the last second still reaches into.
      let us = 0;
      let from = this.quarters.length;
      while (from > 0 && us < ReceivedPayloadRate.WINDOW_US) us += this.quarters[--from]![1];
      this.quarters.splice(0, from);
      this.quarterStartUs = nowUs;
      this.quarterBytes = 0;
    }
    const elapsedUs = nowUs - this.startUs;
    if (elapsedUs < ReceivedPayloadRate.WINDOW_US) return;
    const rate = this.bytes * 8000 / elapsedUs;
    const weight = -Math.expm1(-elapsedUs / ReceivedPayloadRate.TAU_US);
    this.estimateKbps = this.estimateKbps === null ? rate
      : weight * rate + (1 - weight) * this.estimateKbps;
    this.observedUs = Math.min(ReceivedPayloadRate.WARMUP_US, this.observedUs + elapsedUs);
    this.startUs = nowUs;
    this.bytes = 0;
  }
}
