/**
 * Every catalog example in draft-ietf-moq-msf-02 §5.6, as published.
 *
 * @see draft-ietf-moq-msf-02 §5.6
 * @module
 */
import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { parseCatalogAuto } from './catalog-detect.js';
import { parseMsf01Delta } from './catalog-delta-msf01.js';
import { isTrackPackagingSupported } from './selection.js';
import { parsePackagingMetadata, packagingMetadataValue } from './catalog-msf00.js';
import { buildCatalog } from './catalog-builder.js';
import type { Catalog } from './types.js';

const dir = join(fileURLToPath(new URL('.', import.meta.url)), 'fixtures', 'msf02-draft');
const fixtures = readdirSync(dir).filter((f) => f.endsWith('.json')).sort();
const text = (prefix: string): string => readFileSync(join(dir, fixtures.find((f) => f.startsWith(prefix))!), 'utf8');
const catalog = (prefix: string): Catalog => parseCatalogAuto(text(prefix)) as Catalog;

describe('MSF-02 §5.6 catalog examples', () => {
    it('has every example', () => {
        expect(fixtures).toHaveLength(18);
    });

    for (const file of fixtures) {
        it(`parses ${file}`, () => {
            const raw = readFileSync(join(dir, file), 'utf8');
            if (Array.isArray((JSON.parse(raw) as Record<string, unknown>)['deltaUpdate'])) {
                expect(parseMsf01Delta(raw).deltaUpdate.length).toBeGreaterThan(0);
            } else {
                expect(() => parseCatalogAuto(raw)).not.toThrow();
            }
        });
    }

    it('reads the encryption fields', () => {
        const video = catalog('09-').tracks.find((t) => t.role === 'video')!;
        expect(video.encryptionScheme).toBe('moq-secure-objects');
        expect(typeof video.cipherSuite).toBe('string');
        expect(typeof video.keyId).toBe('string');
        expect(typeof video.trackBaseKey).toBe('string');
    });

    it('reads authInfo as an object', () => {
        const t = catalog('17-').tracks.find((x) => x.authInfo !== undefined)!;
        expect(Object.keys(t.authInfo!).length).toBeGreaterThan(0);
    });

    it('accepts an event timeline without depends', () => {
        const t = catalog('15-').tracks.find((x) => x.packaging === 'eventtimeline')!;
        expect(t.depends).toBeUndefined();
    });

    it('keeps catalog tracks but never selects them for playback', () => {
        const tracks = catalog('18-').tracks;
        expect(tracks.map((t) => t.packaging)).toEqual(['catalog', 'catalog', 'catalog']);
        expect(tracks.some(isTrackPackagingSupported)).toBe(false);
    });

    it('leaves moqmetrics and moqlog publish tracks out as unknown packaging', () => {
        const c = catalog('19-');
        expect(c.ignoredTracks?.map((t) => t.packaging)).toEqual(['moqmetrics', 'moqlog']);
    });
});

describe('MSF-02 track fields', () => {
    const doc = (track: Record<string, unknown>, version = 'draft-02'): string =>
        JSON.stringify({ version, tracks: [{ name: 'v', packaging: 'loc', isLive: true, ...track }] });

    it('reads packagingMetadata, accessibleWindowTime and keyframeSpacing', () => {
        const [t] = parseCatalogAuto(doc({
            packagingMetadata: 'streamMapping=object;x=1', accessibleWindowTime: 30000, keyframeSpacing: 60,
        })).tracks;
        expect(t!.packagingMetadata).toBe('streamMapping=object;x=1');
        expect(packagingMetadataValue(t!, 'streamMapping')).toBe('object');
        expect(t!.accessibleWindowTime).toBe(30000);
        expect(t!.keyframeSpacing).toBe(60);
    });

    it('reads MSF-01 connectionUri as connectionURI, preferring connectionURI', () => {
        expect(parseCatalogAuto(doc({ connectionUri: 'moqt://a' }, 'draft-01')).tracks[0]!.connectionURI).toBe('moqt://a');
        expect(parseCatalogAuto(doc({ connectionUri: 'moqt://a', connectionURI: 'moqt://b' })).tracks[0]!.connectionURI)
            .toBe('moqt://b');
    });

    it('drops an authInfo that is not an object', () => {
        expect(parseCatalogAuto(doc({ authInfo: 'tok' })).tracks[0]!.authInfo).toBeUndefined();
        expect(parseCatalogAuto(doc({ authInfo: ['tok'] })).tracks[0]!.authInfo).toBeUndefined();
    });

    it('still requires depends on an MSF-01 event timeline', () => {
        const et = { packaging: 'eventtimeline', eventType: 'x', mimeType: 'application/json' };
        expect(() => parseCatalogAuto(doc(et, 'draft-01'))).toThrow(/depends is required/);
        expect(() => parseCatalogAuto(doc(et))).not.toThrow();
        expect(() => parseCatalogAuto(doc({ packaging: 'mediatimeline', mimeType: 'application/json' }))).toThrow(/depends is required/);
    });
});

describe('parsePackagingMetadata', () => {
    it('keeps the first occurrence of a key and skips malformed entries', () => {
        expect([...parsePackagingMetadata('a=1;b=2;a=3;junk;=4;c=')]).toEqual([['a', '1'], ['b', '2'], ['c', '']]);
    });
});

describe('buildCatalog draft-01 and draft-02', () => {
    const tracks = [
        { name: 'video', packaging: 'loc' as const, isLive: true, role: 'video', codec: 'avc1.42001f',
            width: 1280, height: 720, framerate: 30, bitrate: 2_000_000, renderGroup: 1, initRef: 'v0',
            packagingMetadata: 'streamMapping=group' },
        { name: 'audio', packaging: 'loc' as const, isLive: true, role: 'audio', codec: 'opus',
            samplerate: 48000, channelConfig: '2', bitrate: 128_000, renderGroup: 1 },
    ];
    const initDataList = [{ id: 'v0', type: 'inline', data: 'AAAA' }];

    for (const version of ['draft-01', 'draft-02'] as const) {
        it(`round-trips a ${version} catalog`, () => {
            const bytes = buildCatalog({ version, tracks, initDataList });
            expect((JSON.parse(new TextDecoder().decode(bytes)) as { version: string }).version).toBe(version);
            const parsed = parseCatalogAuto(bytes) as Catalog;
            expect(parsed.tracks.map((t) => ({ ...t, namespace: undefined })))
                .toEqual(tracks.map((t) => ({ ...t, namespace: undefined })));
            expect(parsed.initDataList).toEqual(initDataList);
        });
    }
});
