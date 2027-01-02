import { describe, it, expect } from 'vitest';
import { analyticsReporterFromQuery } from './analytics-reporter.js';

const q = (s: string) => new URLSearchParams(s);

describe('analyticsReporterFromQuery', () => {
  it('names the page and build, and adds only what the link supplies', () => {
    expect(analyticsReporterFromQuery(q(''), 'G5 Player', '0.6.0+abc1234')).toEqual({
      reporter: { client: { appName: 'G5 Player', appVersion: '0.6.0+abc1234' } },
      problems: [],
    });
    expect(analyticsReporterFromQuery(q('analyticsUserId=u-42&analyticsCountry=us&analyticsRegion=us-az'), 'G5 Player', '1.0.0+abc1234'))
      .toEqual({
        reporter: {
          userId: 'u-42',
          client: { appName: 'G5 Player', appVersion: '1.0.0+abc1234' },
          location: { country: 'US', region: 'US-AZ' },
        },
        problems: [],
      });
  });

  it('leaves out an unknown build and a blank userId', () => {
    expect(analyticsReporterFromQuery(q('analyticsUserId=%20'), 'G5 Broadcast', 'unknown').reporter)
      .toEqual({ client: { appName: 'G5 Broadcast' } });
  });

  it('ignores a malformed country, and a region that is malformed, foreign or alone', () => {
    const bad = (s: string) => analyticsReporterFromQuery(q(s), 'G5 Player', 'unknown');
    expect(bad('analyticsCountry=USA').reporter.location).toBeUndefined();
    expect(bad('analyticsCountry=USA').problems[0]).toMatch(/^analyticsCountry ignored/);
    expect(bad('analyticsCountry=US&analyticsRegion=Arizona').reporter.location).toEqual({ country: 'US' });
    expect(bad('analyticsCountry=US&analyticsRegion=CA-ON').problems[0]).toMatch(/not in US/);
    expect(bad('analyticsRegion=US-AZ')).toEqual({ reporter: { client: { appName: 'G5 Player' } }, problems: ['analyticsRegion ignored: it needs analyticsCountry'] });
  });
});
