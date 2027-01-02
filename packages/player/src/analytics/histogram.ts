/**
 * Histogram members of a metric set.
 *
 * @see draft-marzot-moq-analytics, Histograms
 * @module
 */

export interface HistogramSnapshot {
  readonly count: number;
  readonly sum: number;
  readonly min: number;
  readonly max: number;
  readonly bounds: readonly number[];
  /** Observations per bucket; the last one is above the last bound. */
  readonly counts: readonly number[];
}

export class Histogram {
  private readonly counts: number[];
  private count = 0;
  private sum = 0;
  private min = Infinity;
  private max = -Infinity;

  /** @param bounds Ascending bucket upper bounds. */
  constructor(private readonly bounds: readonly number[]) {
    this.counts = new Array<number>(bounds.length + 1).fill(0);
  }

  observe(value: number): void {
    const i = this.bounds.findIndex((b) => value <= b);
    this.counts[i === -1 ? this.bounds.length : i]!++;
    this.count++;
    this.sum += value;
    this.min = Math.min(this.min, value);
    this.max = Math.max(this.max, value);
  }

  /** Undefined before the first observation. */
  snapshot(): HistogramSnapshot | undefined {
    if (this.count === 0) return undefined;
    return { count: this.count, sum: this.sum, min: this.min, max: this.max, bounds: this.bounds, counts: [...this.counts] };
  }
}

/** Upper bounds (s) that keep 60, 50, 30 and 25 fps apart and show missed frames and freezes. */
const RENDER_INTERVAL_BOUNDS = [0.0125, 0.018, 0.025, 0.036, 0.05, 0.075, 0.1, 0.15, 0.25, 0.5, 1] as const;

interface VisibilityDocument {
  addEventListener(type: 'visibilitychange', listener: () => void): void;
  removeEventListener(type: 'visibilitychange', listener: () => void): void;
}

/** Time between presented video frames, one histogram per track. Time paused or in a hidden page is not counted. */
export class RenderIntervals {
  private readonly tracks = new Map<string, Histogram>();
  private lastUs: number | null = null;
  private readonly onVisibility = (): void => this.interrupt();

  constructor(private readonly doc = (globalThis as { document?: VisibilityDocument }).document) {
    doc?.addEventListener?.('visibilitychange', this.onVisibility);
  }

  /** A frame of `track` was presented at `atUs`. */
  frame(track: string, atUs: number): void {
    if (this.lastUs !== null && atUs > this.lastUs) {
      let h = this.tracks.get(track);
      if (!h) this.tracks.set(track, h = new Histogram(RENDER_INTERVAL_BOUNDS));
      h.observe((atUs - this.lastUs) / 1e6);
    }
    this.lastUs = atUs;
  }

  /** The next frame starts afresh. */
  interrupt(): void {
    this.lastUs = null;
  }

  snapshot(track: string): HistogramSnapshot | undefined {
    return this.tracks.get(track)?.snapshot();
  }

  stop(): void {
    this.doc?.removeEventListener?.('visibilitychange', this.onVisibility);
  }
}
