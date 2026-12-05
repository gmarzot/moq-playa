/**
 * Catalog-directed analytics: find the analytics track a catalog asks subscribers to publish.
 *
 * @see draft-marzot-moq-analytics, Catalog-Directed Delivery
 * @module
 */

import type { CatalogTrack } from '@openmoq/msf';
import { ANALYTICS_JSON_MIME_TYPE, ANALYTICS_PACKAGING, ANALYTICS_ROLE } from './report.js';

/** Placeholder in an analytics track namespace for the reporter id. */
export const REPORTER_ID_PLACEHOLDER = '%reporterId%';

/** Default and minimum time between reports, ms. */
export const DEFAULT_REPORT_INTERVAL_MS = 2000;
export const MIN_REPORT_INTERVAL_MS = 500;

/** What a catalog asks of a reporter. */
export interface AnalyticsRequest {
  /** Namespace as written in the catalog, possibly with {@link REPORTER_ID_PLACEHOLDER}. */
  readonly namespace: string;
  readonly trackName: string;
  /** Requested metric set types; undefined means no restriction. */
  readonly metricSets?: readonly string[];
  readonly intervalMs: number;
}

/**
 * The first JSON analytics track in `publishTracks` that this build can publish: packaging
 * `moqanalytics`, role `metrics`, the JSON media type, and no `connectionURI` (reports go back
 * on the catalog's session). Null when the catalog asks for none.
 */
export function findAnalyticsRequest(
  publishTracks: readonly CatalogTrack[] | undefined,
  catalogNamespace?: string,
): AnalyticsRequest | null {
  for (const t of publishTracks ?? []) {
    if (t.packaging !== ANALYTICS_PACKAGING || t.role !== ANALYTICS_ROLE) continue;
    if (t.mimeType !== ANALYTICS_JSON_MIME_TYPE || t.connectionURI !== undefined) continue;
    const namespace = t.namespace ?? catalogNamespace;
    if (namespace === undefined) continue;
    const interval = t.reportInterval;
    return {
      namespace,
      trackName: t.name,
      ...(t.metricSets !== undefined ? { metricSets: t.metricSets } : {}),
      intervalMs: interval !== undefined && Number.isFinite(interval)
        ? Math.max(MIN_REPORT_INTERVAL_MS, Math.round(interval)) : DEFAULT_REPORT_INTERVAL_MS,
    };
  }
  return null;
}

/** The namespace tuple to publish on: the catalog string split on '/', the placeholder filled. */
export function analyticsNamespace(namespace: string, reporterId: string): string[] {
  return namespace.split('/').map((part) => part.split(REPORTER_ID_PLACEHOLDER).join(reporterId));
}
