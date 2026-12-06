/**
 * Metric Reports (draft-marzot-moq-analytics): the data model and its JSON encoding.
 *
 * @see draft-marzot-moq-analytics, Metric Sets and Metric Reports
 * @module
 */

/** Packaging value of an analytics track in an MSF catalog. */
export const ANALYTICS_PACKAGING = 'moqanalytics';
/** Track role of an analytics track. */
export const ANALYTICS_ROLE = 'metrics';
/** Media type of the JSON encoding. */
export const ANALYTICS_JSON_MIME_TYPE = 'application/moq-analytics+json';
/** Metric Report format version this build writes. */
export const ANALYTICS_REPORT_VERSION = 'draft-00';

export type ReporterRole = 'publisher' | 'subscriber' | 'relay';

/** One metric set. Members other than type, id and timestamp are present only when measured. */
export interface MetricSet {
  readonly type: string;
  readonly id: string;
  /** Sampling time, ms since the Unix epoch. */
  readonly timestamp: number;
  readonly [member: string]: unknown;
}

export interface MetricReport {
  readonly version: string;
  readonly reporter: { readonly id: string; readonly role: ReporterRole };
  /** ms since the Unix epoch. */
  readonly generatedAt: number;
  readonly sequence?: number;
  readonly sets: readonly MetricSet[];
}

/** A MoQT location as reported in `largestLocation`. */
export interface ReportedLocation {
  readonly group: number;
  readonly object: number;
}

/**
 * Build a metric set from candidate members, leaving out every member that is undefined, null
 * or a non-finite number: an unmeasured member is omitted, never reported as zero.
 */
export function metricSet(
  type: string,
  id: string,
  timestamp: number,
  members: Readonly<Record<string, unknown>>,
): MetricSet {
  const set: Record<string, unknown> = { type, id, timestamp };
  for (const [key, value] of Object.entries(members)) {
    if (value === undefined || value === null) continue;
    if (typeof value === 'number' && !Number.isFinite(value)) continue;
    set[key] = value;
  }
  return set as MetricSet;
}

/** The `application/moq-analytics+json` encoding of a report. */
export function encodeReportJson(report: MetricReport): Uint8Array {
  return new TextEncoder().encode(JSON.stringify(report));
}

/** A random reporter id for one session: 16 hex digits, not linkable across sessions. */
export function newReporterId(): string {
  const bytes = new Uint8Array(8);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}
