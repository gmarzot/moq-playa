/**
 * Reporter fields for a page's Metric Reports: the page's name and build, plus `analyticsUserId`,
 * `analyticsCountry` and `analyticsRegion` from the link. Nothing is generated or looked up.
 *
 * @see draft-marzot-moq-analytics, Client and Location
 */

import { reporterLocationProblem } from '@openmoq/player';
import type { AnalyticsReporterConfig, ReporterLocation } from '@openmoq/player';
import { PAGE_BUILD } from './build-info.js';

export interface PageReporter {
  readonly reporter: AnalyticsReporterConfig;
  /** Link values that were ignored, for the page log. */
  readonly problems: readonly string[];
}

export function analyticsReporterFromQuery(params: URLSearchParams, appName: string, build = PAGE_BUILD): PageReporter {
  const problems: string[] = [];
  const userId = params.get('analyticsUserId')?.trim();
  const country = params.get('analyticsCountry')?.trim().toUpperCase();
  const region = params.get('analyticsRegion')?.trim().toUpperCase();
  let location: ReporterLocation | undefined;
  if (country) {
    const countryProblem = reporterLocationProblem({ country });
    if (countryProblem) {
      problems.push(`analyticsCountry ignored: ${countryProblem}`);
    } else {
      location = { country };
      if (region) {
        const regionProblem = reporterLocationProblem({ country, region });
        if (regionProblem) problems.push(`analyticsRegion ignored: ${regionProblem}`);
        else location = { country, region };
      }
    }
  } else if (region) {
    problems.push('analyticsRegion ignored: it needs analyticsCountry');
  }
  return {
    reporter: {
      ...(userId ? { userId } : {}),
      client: { appName, ...(build !== 'unknown' ? { appVersion: build } : {}) },
      ...(location ? { location } : {}),
    },
    problems,
  };
}
