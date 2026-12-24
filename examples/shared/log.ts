/** Lines kept; the oldest are dropped past this. */
const MAX_LOG_LINES = 2000;

/** The slice of a <details> a log panel touches. */
export interface LogDetails {
  readonly open: boolean;
  addEventListener(type: string, fn: () => void): void;
}

/** The slice of a <pre> a log panel touches. */
export interface LogPre {
  readonly childNodes: ArrayLike<{ readonly textContent: string | null }>;
  readonly firstChild: { remove(): void } | null;
  scrollTop: number;
  readonly scrollHeight: number;
  append(...lines: string[]): void;
  replaceChildren(...lines: string[]): void;
}

/** A log in a <pre> under a <details>: the last `max` lines are kept, and written to the <pre> only while it is open. */
export class LogPanel {
  private readonly lines: string[];

  constructor(private readonly details: LogDetails, private readonly pre: LogPre, private readonly max = MAX_LOG_LINES) {
    this.lines = Array.from(pre.childNodes, (n) => n.textContent ?? '').slice(-max);
    details.addEventListener('toggle', () => this.sync());
    this.sync();
  }

  /** Adds one line, newline included. */
  append(line: string): void {
    this.lines.push(line);
    if (this.lines.length > this.max) this.lines.shift();
    if (!this.details.open) return;
    this.pre.append(line);
    while (this.pre.childNodes.length > this.max) this.pre.firstChild!.remove();
    this.pre.scrollTop = this.pre.scrollHeight;
  }

  /** Every line kept. */
  text(): string {
    return this.lines.join('');
  }

  /** Open: the <pre> holds every kept line, scrolled to the end. Closed: it holds none. */
  private sync(): void {
    if (!this.details.open) {
      this.pre.replaceChildren();
      return;
    }
    this.pre.replaceChildren(...this.lines);
    this.pre.scrollTop = this.pre.scrollHeight;
  }
}

let panel: LogPanel | null = null;

/** Sends `log` lines to `p` rather than straight into <pre id="log">. */
export function logTo(p: LogPanel): void {
  panel = p;
}

/** Append a line to the page's log. */
export function log(msg: string): void {
  const ts = new Date().toISOString().slice(11, 23); // HH:MM:SS.mmm
  const line = `[${ts}] ${msg}\n`;
  if (panel) {
    panel.append(line);
    return;
  }
  const el = document.getElementById('log');
  if (!el) return;
  el.append(line);
  while (el.childNodes.length > MAX_LOG_LINES) el.firstChild!.remove();
  el.scrollTop = el.scrollHeight;
}

/** Clear the log element. */
export function clearLog(): void {
  const el = document.getElementById('log');
  if (el) el.textContent = '';
}
