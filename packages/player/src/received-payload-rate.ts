/** Received payload rate for one selected source lifetime, not available link capacity. */
export class ReceivedPayloadRate {
  // Measurement policy: one-second windows, five seconds of warmup, and no
  // inference through an observation gap longer than five seconds.
  private static readonly WINDOW_US = 1_000_000;
  private static readonly WARMUP_US = 5_000_000;
  private static readonly MAX_GAP_US = 5_000_000;
  private static readonly TAU_US = -1_000_000 / Math.log(0.7);
  /** What readLatest covers, kept in slices of SLICE_US. */
  private static readonly LATEST_US = 500_000;
  private static readonly SLICE_US = 125_000;
  private startUs: number | null = null;
  private lastUs: number | null = null;
  private bytes = 0;
  private observedUs = 0;
  private estimateKbps: number | null = null;
  private sliceStartUs = 0;
  private sliceBytes = 0;
  /** The last closed slices, oldest first. */
  private slices: Array<{ readonly bytes: number; readonly fromUs: number; readonly toUs: number }> = [];

  /** The first arrival seeds the clock; its transfer began before observation. */
  observe(bytes: number, nowUs: number): void {
    if (!Number.isSafeInteger(bytes) || bytes < 0 || !this.acceptClock(nowUs)) {
      this.reset(); return;
    }
    if (this.startUs === null) { this.startUs = this.sliceStartUs = nowUs; return; }
    if (bytes > Number.MAX_SAFE_INTEGER - this.bytes) { this.reset(); return; }
    this.bytes += bytes;
    this.sliceBytes += bytes;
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

  /** Rate over the last half second, unsmoothed; null while warming up. */
  readLatest(nowUs: number): number | null {
    this.advance(nowUs);
    if (this.observedUs < ReceivedPayloadRate.WARMUP_US) return null;
    const sinceUs = nowUs - ReceivedPayloadRate.LATEST_US;
    // A slice reaching only partly into it counts by that part.
    const bytes = this.slices.reduce((n, s) => n + s.bytes
      * Math.max(0, s.toUs - Math.max(s.fromUs, sinceUs)) / (s.toUs - s.fromUs), this.sliceBytes);
    return bytes * 8000 / ReceivedPayloadRate.LATEST_US;
  }

  reset(): void {
    this.startUs = this.lastUs = this.estimateKbps = null;
    this.bytes = this.observedUs = this.sliceBytes = 0;
    this.slices = [];
  }

  private acceptClock(nowUs: number): boolean {
    if (!Number.isFinite(nowUs) || nowUs < 0 || (this.lastUs !== null && nowUs < this.lastUs)) return false;
    if (this.lastUs !== null && nowUs - this.lastUs > ReceivedPayloadRate.MAX_GAP_US) this.reset();
    this.lastUs = nowUs;
    return true;
  }

  private closeWindow(nowUs: number): void {
    if (this.startUs === null) return;
    const sliceUs = nowUs - this.sliceStartUs;
    if (sliceUs >= ReceivedPayloadRate.SLICE_US) {
      this.slices.push({ bytes: this.sliceBytes, fromUs: this.sliceStartUs, toUs: nowUs });
      while (this.slices[0]!.toUs <= nowUs - ReceivedPayloadRate.LATEST_US) this.slices.shift();
      this.sliceStartUs = nowUs;
      this.sliceBytes = 0;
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
