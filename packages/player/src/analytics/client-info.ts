/**
 * The browser, operating system and device a reporter runs on, for the `client` map of a
 * Metric Report: User-Agent Client Hints where the browser offers them, else the User-Agent
 * string. A field that cannot be told reliably is left out.
 *
 * @see draft-marzot-moq-analytics, Client and Location
 * @module
 */

import type { DeviceType, ReporterClient } from './report.js';

interface BrandVersion { readonly brand: string; readonly version: string }

/** The parts of `navigator` read here; injectable for tests. */
export interface NavigatorLike {
  readonly userAgent?: string;
  readonly vendor?: string;
  readonly maxTouchPoints?: number;
  readonly userAgentData?: {
    readonly brands?: readonly BrandVersion[];
    readonly mobile?: boolean;
    readonly platform?: string;
    getHighEntropyValues?(hints: string[]): Promise<{
      readonly platformVersion?: string;
      readonly fullVersionList?: readonly BrandVersion[];
      readonly formFactors?: readonly string[];
    }>;
  };
}

/** GREASE brands ("Not A;Brand" and its variants) carry nothing. */
const GREASE = /not.?a.?brand/i;

/** The most specific brand: a browser's own name over "Chromium". */
function pickBrand(brands: readonly BrandVersion[] | undefined): BrandVersion | undefined {
  const real = (brands ?? []).filter((b) => b.brand && !GREASE.test(b.brand));
  return real.find((b) => b.brand !== 'Chromium') ?? real[0];
}

/** Browsers by User-Agent token, most specific first. */
const UA_BROWSERS: ReadonlyArray<readonly [RegExp, string]> = [
  [/Edg(?:e|A|iOS)?\/([\d.]+)/, 'Microsoft Edge'],
  [/OPR\/([\d.]+)/, 'Opera'],
  [/SamsungBrowser\/([\d.]+)/, 'Samsung Internet'],
  [/(?:Firefox|FxiOS)\/([\d.]+)/, 'Firefox'],
  [/(?:CriOS|Chrome)\/([\d.]+)/, 'Google Chrome'],
  [/Version\/([\d.]+).*Safari\//, 'Safari'],
];

const TV = /SMART-TV|SmartTV|Tizen|Web0S|webOS|CrKey|BRAVIA|HbbTV|GoogleTV|Android TV|\bAFT[A-Z]/;

/** Device type from the User-Agent string; undefined when it does not say. */
function uaDeviceType(ua: string, touchPoints: number): DeviceType | undefined {
  if (TV.test(ua)) return 'tv';
  if (/iPad/.test(ua) || (/Macintosh/.test(ua) && touchPoints > 1)) return 'tablet';
  if (/iPhone|iPod/.test(ua)) return 'phone';
  if (/Android/.test(ua)) return /Mobile/.test(ua) ? 'phone' : 'tablet';
  if (/Windows NT|Macintosh|X11|CrOS/.test(ua)) return 'desktop';
  return undefined;
}

/**
 * OS from the User-Agent string. Apple platforms freeze the version there, and Windows NT 10.0
 * covers Windows 10 and 11, so those versions are left out.
 */
function uaOs(ua: string, touchPoints: number): { osName?: string; osVersion?: string } {
  if (/iPhone|iPod/.test(ua)) return { osName: 'iOS' };
  if (/iPad/.test(ua) || (/Macintosh/.test(ua) && touchPoints > 1)) return { osName: 'iPadOS' };
  if (/Macintosh/.test(ua)) return { osName: 'macOS' };
  const android = /Android (\d+(?:\.\d+)*)/.exec(ua);
  if (android) return { osName: 'Android', osVersion: android[1]! };
  if (/Android/.test(ua)) return { osName: 'Android' };
  const nt = /Windows NT (\d+\.\d+)/.exec(ua);
  if (nt) {
    const version = ({ '6.1': '7', '6.2': '8', '6.3': '8.1' } as Record<string, string>)[nt[1]!];
    return version ? { osName: 'Windows', osVersion: version } : { osName: 'Windows' };
  }
  if (/CrOS/.test(ua)) return { osName: 'ChromeOS' };
  if (/Linux/.test(ua)) return { osName: 'Linux' };
  return {};
}

/** Client Hints platform names as reported. */
function hintOsName(platform: string): string {
  return platform === 'Chrome OS' ? 'ChromeOS' : platform;
}

/** Client Hints platformVersion as an OS version; Windows maps to its marketing version. */
function hintOsVersion(platform: string, platformVersion: string | undefined): string | undefined {
  if (!platformVersion) return undefined;
  if (platform === 'Windows') {
    const major = Number(platformVersion.split('.')[0]);
    return major >= 13 ? '11' : major > 0 ? '10' : undefined;
  }
  return platformVersion;
}

const FORM_FACTORS: Readonly<Record<string, DeviceType>> = {
  Desktop: 'desktop', Mobile: 'phone', Tablet: 'tablet', XR: 'other', EInk: 'other', Watch: 'other', Automotive: 'other',
};

/** Browser, OS and device fields of `client`; empty when nothing can be told. */
export async function detectClient(nav: NavigatorLike | undefined = globalThis.navigator as NavigatorLike | undefined): Promise<ReporterClient> {
  if (!nav) return {};
  const ua = nav.userAgent ?? '';
  const touchPoints = nav.maxTouchPoints ?? 0;
  const out: { -readonly [K in keyof ReporterClient]: ReporterClient[K] } = {};
  if (nav.vendor) out.browserVendor = nav.vendor;

  const hints = nav.userAgentData;
  const brand = pickBrand(hints?.brands);
  if (hints && brand) {
    let high: Awaited<ReturnType<NonNullable<NonNullable<NavigatorLike['userAgentData']>['getHighEntropyValues']>>> = {};
    try {
      high = await hints.getHighEntropyValues?.(['platformVersion', 'fullVersionList', 'formFactors']) ?? {};
    } catch { /* low-entropy hints only */ }
    const full = pickBrand(high.fullVersionList);
    out.browserName = (full ?? brand).brand;
    out.browserVersion = (full ?? brand).version;
    if (hints.platform) {
      out.osName = hintOsName(hints.platform);
      const version = hintOsVersion(hints.platform, high.platformVersion);
      if (version) out.osVersion = version;
    }
    const form = high.formFactors?.map((f) => FORM_FACTORS[f]).find((t) => t !== undefined);
    const device = form ?? uaDeviceType(ua, touchPoints) ?? (hints.mobile ? 'phone' : undefined);
    if (device) out.deviceType = device;
    return out;
  }

  for (const [pattern, name] of UA_BROWSERS) {
    const m = pattern.exec(ua);
    if (m) {
      out.browserName = name;
      out.browserVersion = m[1]!;
      break;
    }
  }
  Object.assign(out, uaOs(ua, touchPoints));
  const device = uaDeviceType(ua, touchPoints);
  if (device) out.deviceType = device;
  return out;
}
