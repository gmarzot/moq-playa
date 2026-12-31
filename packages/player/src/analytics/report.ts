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

export type DeviceType = 'desktop' | 'phone' | 'tablet' | 'tv' | 'other';

/** The reporter's software and device; each field only when known. */
export interface ReporterClient {
  readonly appName?: string;
  readonly appVersion?: string;
  readonly browserName?: string;
  readonly browserVendor?: string;
  readonly browserVersion?: string;
  readonly osName?: string;
  readonly osVersion?: string;
  readonly deviceType?: DeviceType;
}

/** Approximate location from the application: ISO 3166-1 alpha-2 country, ISO 3166-2 region. */
export interface ReporterLocation {
  readonly country: string;
  readonly region?: string;
}

/** What a report says about its reporter beyond its id. */
export interface ReporterInfo {
  /** Opaque id the application supplies; never generated here. */
  readonly userId?: string;
  readonly client?: ReporterClient;
  readonly location?: ReporterLocation;
}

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
  readonly reporter: { readonly id: string } & ReporterInfo;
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

/** A set label: the set type and a natural key, joined with ':', such as `inbound-track:1:video`. */
export function setLabel(type: string, ...key: ReadonlyArray<string | number>): string {
  return [type, ...key].join(':');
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

/** Types that describe the reporter's run rather than one session: not ended with a session. */
const RUN_SET_TYPES: ReadonlySet<string> = new Set(['playback', 'environment']);

/**
 * A session's final sets: `collected`, each with `ended` except the run's playback and environment sets, and
 * `final`, already ended, in place of those with the same ID.
 */
export function endedSets(collected: readonly MetricSet[], final: readonly MetricSet[] = []): MetricSet[] {
  const ids = new Set(final.map((s) => s.id));
  return [
    ...collected.filter((s) => !ids.has(s.id))
      .map((s) => (RUN_SET_TYPES.has(s.type) || s['ended'] === true ? s : { ...s, ended: true })),
    ...final,
  ];
}

/** Members in bits per second or bytes: sent as whole numbers. */
const WHOLE_UNIT_MEMBER = /bitrate|bytes/i;

/** No more precision than measured: whole bits/s and bytes, else four decimals (0.1 ms of a second). */
function measuredPrecision(key: string, value: unknown): unknown {
  if (typeof value !== 'number' || Number.isInteger(value) || !Number.isFinite(value)) return value;
  return WHOLE_UNIT_MEMBER.test(key) ? Math.round(value) : Math.round(value * 1e4) / 1e4;
}

/** The `application/moq-analytics+json` encoding of a report. */
export function encodeReportJson(report: MetricReport): Uint8Array {
  return new TextEncoder().encode(JSON.stringify(report, measuredPrecision));
}

/** A random reporter id: 16 hex digits. */
export function newReporterId(): string {
  const bytes = new Uint8Array(8);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

const CLIENT_STRING_KEYS = [
  'appName', 'appVersion', 'browserName', 'browserVendor', 'browserVersion', 'osName', 'osVersion',
] as const;
export const DEVICE_TYPES: readonly DeviceType[] = ['desktop', 'phone', 'tablet', 'tv', 'other'];
const COUNTRY = /^[A-Z]{2}$/;
const REGION = /^([A-Z]{2})-[A-Z0-9]{1,3}$/;

/** A string worth reporting: not blank and not a placeholder for "not known". */
function known(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const v = value.trim().toLowerCase();
  return v !== '' && v !== 'unknown';
}

/** Why a location cannot be reported, or null when it can. */
export function reporterLocationProblem(location: ReporterLocation): string | null {
  if (!COUNTRY.test(location.country)) return `country must be an ISO 3166-1 alpha-2 code, got ${JSON.stringify(location.country)}`;
  if (location.region === undefined) return null;
  const m = REGION.exec(location.region);
  if (!m) return `region must be an ISO 3166-2 code, got ${JSON.stringify(location.region)}`;
  if (m[1] !== location.country) return `region ${location.region} is not in ${location.country}`;
  return null;
}

/**
 * Reporter info as reported: blank, placeholder or malformed members are left out, and a
 * location only with a valid country.
 */
export function reporterInfo(info: ReporterInfo | undefined): ReporterInfo {
  if (!info) return {};
  const out: { userId?: string; client?: ReporterClient; location?: ReporterLocation } = {};
  if (known(info.userId)) out.userId = info.userId;
  if (info.client) {
    const client: Record<string, string> = {};
    for (const key of CLIENT_STRING_KEYS) {
      const value = info.client[key];
      if (known(value)) client[key] = value;
    }
    if (info.client.deviceType !== undefined && DEVICE_TYPES.includes(info.client.deviceType)) {
      client['deviceType'] = info.client.deviceType;
    }
    if (Object.keys(client).length > 0) out.client = client as ReporterClient;
  }
  const loc = info.location;
  if (loc && typeof loc.country === 'string') {
    const country = loc.country.trim().toUpperCase();
    const region = typeof loc.region === 'string' && loc.region.trim() !== '' ? loc.region.trim().toUpperCase() : undefined;
    if (reporterLocationProblem({ country }) === null) {
      out.location = region !== undefined && reporterLocationProblem({ country, region }) === null
        ? { country, region } : { country };
    }
  }
  return out;
}
