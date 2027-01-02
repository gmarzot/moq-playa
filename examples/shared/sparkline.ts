/**
 * Sparklines for the G5 pages: a chart keeps its own samples over a time span and draws them on one scale, with
 * dashed reference lines and marks for events.
 */

/** Samples of one or more series at shared times, trimmed to the last `spanMs`. */
export class SparkSeries {
  readonly at: number[] = [];
  readonly values: number[][];
  readonly marks: number[] = [];

  constructor(lines: number, readonly spanMs: number) {
    this.values = Array.from({ length: lines }, () => []);
  }

  /** One sample per series at `atMs`; NaN lifts the pen. */
  push(atMs: number, ...values: number[]): void {
    this.at.push(atMs);
    this.values.forEach((series, i) => series.push(values[i] ?? Number.NaN));
    this.trim(atMs);
  }

  /** An event at `atMs`, drawn as a bar across the chart. */
  mark(atMs: number): void {
    this.marks.push(atMs);
    this.trim(atMs);
  }

  /** The latest finite value of series `i`; undefined when none. */
  last(i: number): number | undefined {
    const series = this.values[i]!;
    for (let k = series.length - 1; k >= 0; k--) if (Number.isFinite(series[k]!)) return series[k];
    return undefined;
  }

  private trim(nowMs: number): void {
    const from = nowMs - this.spanMs;
    let drop = 0;
    while (drop < this.at.length && this.at[drop]! < from) drop++;
    if (drop > 0) {
      this.at.splice(0, drop);
      for (const series of this.values) series.splice(0, drop);
    }
    while (this.marks.length > 0 && this.marks[0]! < from) this.marks.shift();
  }
}

export interface SparkLine {
  /** Index into the series' values. */
  readonly index: number;
  readonly color: string;
  /** A reference drawn dashed in the grid colour, stepping where it changes. */
  readonly dashed?: boolean;
}

export interface SparkOptions {
  /** Dashed reference lines and event marks. */
  readonly grid: string;
  readonly mark: string;
  /** A constant reference line, dashed; 0 for none. */
  readonly refLine?: number;
  /** The scale shows at least this much. */
  readonly floor?: number;
  /** Line width in CSS px. */
  readonly lineWidth?: number;
  /** Samples further apart than this lift the pen. */
  readonly gapMs?: number;
}

/** Backing-store size for the element; reassigned only when it changed, since that clears the canvas. */
function fitCanvas(canvas: HTMLCanvasElement): [number, number] {
  const w = Math.floor(canvas.clientWidth * devicePixelRatio);
  const h = Math.floor(canvas.clientHeight * devicePixelRatio);
  if (canvas.width !== w) canvas.width = w;
  if (canvas.height !== h) canvas.height = h;
  return [w, h];
}

/** Draw `lines` of `series` on `canvas`, the span ending at `nowMs`. */
export function drawSparkline(
  canvas: HTMLCanvasElement, series: SparkSeries, nowMs: number, lines: readonly SparkLine[], opts: SparkOptions,
): void {
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  const [w, h] = fitCanvas(canvas);
  ctx.clearRect(0, 0, w, h);
  const dpr = devicePixelRatio;
  const gapMs = opts.gapMs ?? 3_000;
  const finite = lines.flatMap((l) => series.values[l.index]!.filter(Number.isFinite));
  const max = Math.max(opts.floor ?? 0, opts.refLine ?? 0, ...finite) * 1.15 || 1;
  const x = (atMs: number) => ((atMs - (nowMs - series.spanMs)) / series.spanMs) * w;
  const y = (v: number) => h - (v / max) * (h - 6) - 3;
  const dashedLine = (draw: () => void) => {
    ctx.beginPath();
    ctx.setLineDash([4 * dpr, 4 * dpr]);
    draw();
    ctx.strokeStyle = opts.grid;
    ctx.lineWidth = dpr;
    ctx.stroke();
    ctx.setLineDash([]);
  };
  if (opts.refLine) dashedLine(() => { ctx.moveTo(0, y(opts.refLine!)); ctx.lineTo(w, y(opts.refLine!)); });
  ctx.fillStyle = opts.mark;
  for (const m of series.marks) ctx.fillRect(x(m) - dpr, 0, 2 * dpr, h);
  for (const line of lines) {
    const values = series.values[line.index]!;
    const trace = () => {
      let pen = false;
      values.forEach((v, i) => {
        if (!Number.isFinite(v)) { pen = false; return; }
        const at = series.at[i]!;
        if (pen && at - series.at[i - 1]! <= gapMs) {
          // A reference holds its value until the next sample.
          if (line.dashed) ctx.lineTo(x(at), y(values[i - 1]!));
          ctx.lineTo(x(at), y(v));
        } else ctx.moveTo(x(at), y(v));
        pen = true;
      });
    };
    if (line.dashed) { dashedLine(trace); continue; }
    ctx.beginPath();
    trace();
    ctx.strokeStyle = line.color;
    ctx.lineWidth = (opts.lineWidth ?? 1) * dpr;
    ctx.stroke();
  }
}
