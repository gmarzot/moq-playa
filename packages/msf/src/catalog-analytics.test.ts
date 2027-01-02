/**
 * moqanalytics publish tracks (draft-marzot-moq-analytics, catalog-directed delivery).
 */
import { describe, it, expect } from 'vitest';
import { parseMsfCatalog } from './catalog-msf00.js';
import { buildCatalog } from './catalog-builder.js';
import { isTrackPackagingSupported } from './selection.js';

const media = [{ name: 'video', packaging: 'loc' as const, isLive: true, role: 'video', codec: 'avc1.42001f' }];
const analytics = {
    namespace: 'live/x/analytics/%reporterId%', name: 'analytics', packaging: 'moqanalytics', isLive: true,
    role: 'metrics', mimeType: 'application/moq-analytics+json',
    metricSets: ['session', 'playback'], reportInterval: 2000,
};

describe('moqanalytics publish tracks', () => {
    it('round-trips through buildCatalog and the parser with its fields', () => {
        const catalog = parseMsfCatalog(buildCatalog({ version: 'draft-02', tracks: media, publishTracks: [analytics] }));
        expect(catalog.publishTracks).toEqual([analytics]);
        expect(catalog.ignoredTracks).toBeUndefined();
    });

    it('keeps connectionURI and authInfo', () => {
        const entry = { ...analytics, connectionURI: 'moqt://c.example', authInfo: { cat: 'tok' } };
        const catalog = parseMsfCatalog(buildCatalog({ version: 'draft-02', tracks: media, publishTracks: [entry] }));
        expect(catalog.publishTracks?.[0]?.connectionURI).toBe('moqt://c.example');
        expect(catalog.publishTracks?.[0]?.authInfo).toEqual({ cat: 'tok' });
    });

    it('leaves out a publish track without isLive instead of failing the catalog', () => {
        const { isLive: _l, ...noLive } = analytics;
        const doc = JSON.stringify({ version: 'draft-02', tracks: media, publishTracks: [noLive] });
        const catalog = parseMsfCatalog(doc);
        expect(catalog.tracks.map((t) => t.name)).toEqual(['video']);
        expect(catalog.publishTracks).toEqual([]);
        expect(catalog.ignoredTracks).toEqual([{ name: 'analytics', packaging: 'moqanalytics' }]);
    });

    it('a media track without isLive still fails the catalog', () => {
        const doc = JSON.stringify({ version: 'draft-02', tracks: [{ name: 'v', packaging: 'loc' }] });
        expect(() => parseMsfCatalog(doc)).toThrow(/isLive is required/);
    });

    it('is never selected for playback', () => {
        const catalog = parseMsfCatalog(buildCatalog({ version: 'draft-02', tracks: media, publishTracks: [analytics] }));
        expect(isTrackPackagingSupported(catalog.publishTracks![0]!)).toBe(false);
    });
});
