/**
 * LatencyPolicy — the viewer's latency choice for live playback.
 *
 * `live` holds playout at the target: media that misses its slot is skipped or
 * dropped, and a chase sheds any backlog. `smooth` trades latency for
 * continuity: an arrival past its slot raises the playout delay by its
 * lateness plus a margin, up to a ceiling, so late media plays instead of
 * being skipped. It starts at a floor above the live target. After a window
 * with no late arrival the delay steps down, never below the floor, by at most
 * the slack every arrival in that window had to spare, so it never falls into
 * a level that just failed.
 *
 * Path-agnostic: the LOC pipeline reports each decoded frame's slack against
 * the render cushion; the MSE path reports buffer low points and stalls.
 *
 * @module
 */

import type { ClockSource } from '@openmoq/playback';

export type LatencyMode = 'live' | 'smooth';

/** Default ceiling of the smooth playout delay. */
export const SMOOTH_CEILING_MS = 2000;
/** Default floor of the smooth playout delay: where it starts. */
export const SMOOTH_FLOOR_MS = 1000;
/** Headroom added above an arrival's lateness when the delay rises. */
export const SMOOTH_MARGIN_US = 50_000;
/** A window this long with no late arrival lets the delay step down. */
export const SMOOTH_CLEAN_WINDOW_US = 30_000_000;
/** Lateness is ignored this long after the first arrival: a join delivers its group's backlog. */
export const SMOOTH_STARTUP_GRACE_US = 3_000_000;

export interface LatencyPolicyOptions {
  readonly mode: LatencyMode;
  /** Delay the path holds without the policy (µs); smooth never steps below it. */
  readonly baseUs: number;
  /** Smooth ceiling (µs). Default {@link SMOOTH_CEILING_MS}. */
  readonly ceilingUs?: number;
  /** Smooth floor (µs), capped by the ceiling. Default 0; players pass {@link SMOOTH_FLOOR_MS}. */
  readonly floorUs?: number;
  readonly marginUs?: number;
  readonly cleanWindowUs?: number;
  /** Default 0; players pass {@link SMOOTH_STARTUP_GRACE_US}. */
  readonly startupGraceUs?: number;
}

export interface LatencyStats {
  readonly mode: LatencyMode;
  /** Playout delay smooth mode holds (ms); the base in live mode. */
  readonly heldMs: number;
  /** Lowest delay held (ms): the base, or in smooth mode the floor if higher. */
  readonly floorMs: number;
  readonly ceilingMs: number;
  /** Times a late arrival raised the delay. */
  readonly raises: number;
  /** Times a clean window lowered it. */
  readonly lowers: number;
}

export class LatencyPolicy {
  readonly mode: LatencyMode;
  private configuredCeilingUs: number;
  private configuredFloorUs: number;
  private baseUs: number;
  private readonly marginUs: number;
  private readonly cleanWindowUs: number;
  private readonly startupGraceUs: number;
  private readonly clock: ClockSource;
  private firstArrivalUs: number | null = null;

  /** The delay raises hold, 0 before any; the held delay is never below the floor. */
  private raisedUs = 0;
  private windowStartUs: number | null = null;
  private windowMinSlackUs = Infinity;
  private _raises = 0;
  private _lowers = 0;

  constructor(options: LatencyPolicyOptions, clock: ClockSource) {
    this.mode = options.mode;
    this.baseUs = options.baseUs;
    this.configuredCeilingUs = options.ceilingUs ?? SMOOTH_CEILING_MS * 1000;
    this.configuredFloorUs = options.floorUs ?? 0;
    this.marginUs = options.marginUs ?? SMOOTH_MARGIN_US;
    this.cleanWindowUs = options.cleanWindowUs ?? SMOOTH_CLEAN_WINDOW_US;
    this.startupGraceUs = options.startupGraceUs ?? 0;
    this.clock = clock;
  }

  /** The smooth ceiling (µs), never below the base. */
  get ceilingUs(): number {
    return Math.max(this.configuredCeilingUs, this.baseUs);
  }

  /** Lowest delay held (µs): the base, or in smooth mode the floor if higher, within the ceiling. */
  get floorUs(): number {
    if (this.mode !== 'smooth') return this.baseUs;
    return Math.min(Math.max(this.configuredFloorUs, this.baseUs), this.ceilingUs);
  }

  /** The delay held (µs): at least the floor, at most the ceiling. */
  get heldUs(): number {
    return Math.min(Math.max(this.raisedUs, this.floorUs), this.ceilingUs);
  }

  /** Smooth and past its startup grace: lateness now moves the delay. */
  get armed(): boolean {
    return this.mode === 'smooth' && this.firstArrivalUs !== null
      && this.clock.now() - this.firstArrivalUs >= this.startupGraceUs;
  }

  get raises(): number {
    return this._raises;
  }

  get lowers(): number {
    return this._lowers;
  }

  /** A new base (e.g. the catalog target); a raised delay above it stays. */
  setBase(baseUs: number): void {
    this.baseUs = baseUs;
  }

  /** New smooth floor and ceiling (µs); a raised delay above the ceiling drops to it. */
  setBounds(bounds: { readonly floorUs: number; readonly ceilingUs: number }): void {
    this.configuredFloorUs = bounds.floorUs;
    this.configuredCeilingUs = bounds.ceilingUs;
    this.raisedUs = Math.min(this.raisedUs, this.ceilingUs);
  }

  /**
   * One arrival's slack against the delay in force (`delayUs`): negative is
   * late by that much. Returns the new held delay when it changed, else null.
   * Live mode never changes it.
   */
  noteArrival(slackUs: number, delayUs: number): number | null {
    if (this.mode !== 'smooth') return null;
    const nowUs = this.clock.now();
    this.firstArrivalUs ??= nowUs;
    if (nowUs - this.firstArrivalUs < this.startupGraceUs) return null;
    if (slackUs < 0) {
      this.restartWindow(nowUs);
      const next = Math.min(this.ceilingUs, delayUs - slackUs + this.marginUs);
      if (next <= this.heldUs) return null;
      this.raisedUs = next;
      this._raises++;
      return this.heldUs;
    }
    if (this.windowStartUs === null) this.windowStartUs = nowUs;
    this.windowMinSlackUs = Math.min(this.windowMinSlackUs, slackUs);
    if (nowUs - this.windowStartUs < this.cleanWindowUs) return null;
    // Clean window: step down by the spare slack, at most half the excess.
    const excessUs = this.heldUs - this.floorUs;
    const stepUs = Math.min(this.windowMinSlackUs - this.marginUs, excessUs / 2);
    this.restartWindow(nowUs);
    if (excessUs <= 0 || stepUs <= 0) return null;
    this.raisedUs = excessUs - stepUs < 1000 ? 0 : this.heldUs - stepUs;
    this._lowers++;
    return this.heldUs;
  }

  /**
   * Ignore lateness for the startup grace again and restart the clean window:
   * after a gap whose arrivals timed the host, not the network (a hidden page).
   */
  rearm(): void {
    this.firstArrivalUs = null;
    this.windowStartUs = null;
    this.windowMinSlackUs = Infinity;
  }

  get stats(): LatencyStats {
    return {
      mode: this.mode,
      heldMs: this.heldUs / 1000,
      floorMs: this.floorUs / 1000,
      ceilingMs: this.ceilingUs / 1000,
      raises: this._raises,
      lowers: this._lowers,
    };
  }

  private restartWindow(nowUs: number): void {
    this.windowStartUs = nowUs;
    this.windowMinSlackUs = Infinity;
  }
}
