import { describe, it, expect } from 'vitest';
import { detectClient } from './client-info.js';
import type { NavigatorLike } from './client-info.js';

const CHROME_MAC_UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36';

describe('detectClient', () => {
  it('reads Client Hints: the specific brand, full version, platform version and form factor', async () => {
    const nav: NavigatorLike = {
      userAgent: CHROME_MAC_UA, vendor: 'Google Inc.', maxTouchPoints: 0,
      userAgentData: {
        brands: [{ brand: 'Not)A;Brand', version: '99' }, { brand: 'Chromium', version: '158' }, { brand: 'Google Chrome', version: '158' }],
        mobile: false, platform: 'macOS',
        getHighEntropyValues: async () => ({
          platformVersion: '15.4.1',
          fullVersionList: [{ brand: 'Not)A;Brand', version: '99.0.0.0' }, { brand: 'Chromium', version: '158.0.7801.12' }, { brand: 'Google Chrome', version: '158.0.7801.12' }],
          formFactors: ['Desktop'],
        }),
      },
    };
    expect(await detectClient(nav)).toEqual({
      browserName: 'Google Chrome', browserVendor: 'Google Inc.', browserVersion: '158.0.7801.12',
      osName: 'macOS', osVersion: '15.4.1', deviceType: 'desktop',
    });
  });

  it('maps the Windows platform version, and falls back to low-entropy hints when refused', async () => {
    const hints = (getHighEntropyValues: NonNullable<NavigatorLike['userAgentData']>['getHighEntropyValues']): NavigatorLike => ({
      userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36 Edg/158.0.0.0',
      userAgentData: { brands: [{ brand: 'Microsoft Edge', version: '158' }, { brand: 'Chromium', version: '158' }], mobile: false, platform: 'Windows', getHighEntropyValues },
    });
    expect(await detectClient(hints(async () => ({ platformVersion: '15.0.0' })))).toMatchObject({ browserName: 'Microsoft Edge', osName: 'Windows', osVersion: '11', deviceType: 'desktop' });
    expect(await detectClient(hints(async () => ({ platformVersion: '10.0.0' })))).toMatchObject({ osVersion: '10' });
    const refused = await detectClient(hints(async () => { throw new Error('denied'); }));
    expect(refused).toEqual({ browserName: 'Microsoft Edge', browserVersion: '158', osName: 'Windows', deviceType: 'desktop' });
  });

  it('Android Chrome: phone or tablet from the form factor or the User-Agent', async () => {
    const android = (ua: string): NavigatorLike => ({
      userAgent: ua, vendor: 'Google Inc.',
      userAgentData: { brands: [{ brand: 'Google Chrome', version: '158' }], mobile: /Mobile/.test(ua), platform: 'Android' },
    });
    expect(await detectClient(android('Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Mobile Safari/537.36')))
      .toMatchObject({ osName: 'Android', deviceType: 'phone' });
    const tablet = await detectClient(android('Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36'));
    expect(tablet.deviceType).toBe('tablet');
    expect(tablet).not.toHaveProperty('osVersion');
  });

  it('Safari: name and version, but no macOS or iOS version (frozen in the User-Agent)', async () => {
    expect(await detectClient({
      userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/19.1 Safari/605.1.15',
      vendor: 'Apple Computer, Inc.', maxTouchPoints: 0,
    })).toEqual({ browserName: 'Safari', browserVendor: 'Apple Computer, Inc.', browserVersion: '19.1', osName: 'macOS', deviceType: 'desktop' });
    expect(await detectClient({
      userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/19.1 Safari/605.1.15',
      vendor: 'Apple Computer, Inc.', maxTouchPoints: 5,
    })).toMatchObject({ osName: 'iPadOS', deviceType: 'tablet' });
    expect(await detectClient({
      userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/19.1 Mobile/15E148 Safari/604.1',
      vendor: 'Apple Computer, Inc.',
    })).toEqual({ browserName: 'Safari', browserVendor: 'Apple Computer, Inc.', browserVersion: '19.1', osName: 'iOS', deviceType: 'phone' });
  });

  it('Firefox: no vendor; Linux desktop and Android phone', async () => {
    expect(await detectClient({ userAgent: 'Mozilla/5.0 (X11; Linux x86_64; rv:140.0) Gecko/20100101 Firefox/140.0', vendor: '' }))
      .toEqual({ browserName: 'Firefox', browserVersion: '140.0', osName: 'Linux', deviceType: 'desktop' });
    expect(await detectClient({ userAgent: 'Mozilla/5.0 (Android 15; Mobile; rv:140.0) Gecko/140.0 Firefox/140.0', vendor: '' }))
      .toEqual({ browserName: 'Firefox', browserVersion: '140.0', osName: 'Android', osVersion: '15', deviceType: 'phone' });
  });

  it('a TV, and nothing at all', async () => {
    expect((await detectClient({ userAgent: 'Mozilla/5.0 (SMART-TV; Linux; Tizen 8.0) AppleWebKit/537.36 (KHTML, like Gecko) SamsungBrowser/7.0 Chrome/120.0 TV Safari/537.36' })).deviceType)
      .toBe('tv');
    expect(await detectClient({ userAgent: 'Node.js/22' })).toEqual({});
    expect(await detectClient({})).toEqual({});
  });
});
