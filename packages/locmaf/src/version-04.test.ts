/**
 * LOCMAF version 0.4 (draft-einarsson-moq-locmaf-02) against version 0.3
 * (draft-einarsson-moq-locmaf-01): sequence-number fields 18 and 20, the
 * track-level canonical trun version, and boxes after the mdat.
 */
import { describe, it, expect } from 'vitest';
import { LocmafEncoder } from './encoder.js';
import { LocmafReconstructor } from './reconstruct.js';
import { LocmafGroupState } from './group-state.js';
import { deserializeLocmafObject } from './deserializer.js';
import { serializeLocmafObject } from './serializer.js';
import { LocmafTrackDecoder } from './track-decoder.js';
import { parseLocmafTrackContext, type LocmafTrackContext } from './track-context.js';
import { LOCMAF_VERSION, LocmafFieldId as F, fieldKind, isSupportedLocmafVersion, type LocmafVersion } from './fields.js';
import { LocmafFormatError } from './errors.js';
import { LocmafHeader, type LocmafObject } from './model.js';
import { NON_SYNC_FLAGS, SYNC_FLAGS, audioInit, buildChunk, buildInit, stypBox, videoInit } from '../test-support/cmaf.js';
import { inspectChunk } from '../test-support/inspect.js';
import { fullHeader, setScalar, zz } from '../test-support/locmaf.js';
import { concat, hex, isoBox, prng, vi } from '../test-support/bytes.js';

const encoder = new LocmafEncoder();
const reconstructor = new LocmafReconstructor();
const video = (version: LocmafVersion): LocmafTrackContext => parseLocmafTrackContext(videoInit(), version);

function header(object: LocmafObject): LocmafHeader {
    if (object.kind !== 'moof') throw new Error(`expected a moof-carrying object, got ${object.kind}`);
    return object.header;
}

function sectionOf(fn: () => unknown): string {
    try {
        fn();
    } catch (e) {
        expect(e).toBeInstanceOf(LocmafFormatError);
        return (e as LocmafFormatError).section;
    }
    throw new Error('expected a LocmafFormatError');
}

/** One chunk per sequence number, consecutive BMDTs, one sample each. */
function sequenceGroup(sequenceNumbers: readonly number[]): Uint8Array[] {
    return sequenceNumbers.map((sequenceNumber, i) => buildChunk({
        bmdt: 90000 + 3000 * i,
        sequenceNumber,
        samples: [{ duration: 3000, size: 10 + i, flags: i === 0 ? SYNC_FLAGS : NON_SYNC_FLAGS }],
    }));
}

/** Encode a group, then serialize, parse and reconstruct each Object. */
function roundTrip(group: readonly Uint8Array[], context: LocmafTrackContext) {
    const encodeState = new LocmafGroupState();
    const decodeState = new LocmafGroupState();
    return group.map((source, i) => {
        const object = encoder.encode(source, encodeState, context, i === 0, BigInt(i));
        const wire = serializeLocmafObject(object);
        const out = reconstructor.reconstruct(deserializeLocmafObject(wire, context.version), decodeState, context, BigInt(i));
        return { object, wire, bytes: out.bytes };
    });
}

describe('LOCMAF versions', () => {
    it('defaults to 0.4 and supports 0.3 and 0.4', () => {
        expect(LOCMAF_VERSION).toBe('0.4');
        expect(isSupportedLocmafVersion('0.3')).toBe(true);
        expect(isSupportedLocmafVersion('0.4')).toBe(true);
        expect(isSupportedLocmafVersion('0.5')).toBe(false);
        expect(isSupportedLocmafVersion(0.4)).toBe(false);
    });

    it('defines fields 18 and 20 in 0.4 only', () => {
        expect(fieldKind(F.MFHD_SEQUENCE_NUMBER)).toBe('scalar');
        expect(fieldKind(F.MFHD_SEQUENCE_NUMBER_STEP, '0.4')).toBe('scalar');
        expect(fieldKind(F.MFHD_SEQUENCE_NUMBER, '0.3')).toBeUndefined();
        expect(fieldKind(F.MFHD_SEQUENCE_NUMBER_STEP, '0.3')).toBeUndefined();
    });

    it('reads the edit list and version into the track context', () => {
        expect(video('0.3').version).toBe('0.3');
        expect(parseLocmafTrackContext(videoInit()).version).toBe('0.4');
        expect(parseLocmafTrackContext(videoInit()).hasEditList).toBe(false);
        expect(parseLocmafTrackContext(buildInit({ trackId: 1, timescale: 90000, handler: 'vide', editList: true })).hasEditList).toBe(true);
    });
});

describe('fields 18 and 20 on the wire (sections 7.3, 10.1)', () => {
    const fullWith = (id: number, value: number | bigint) =>
        concat(vi(2), vi(6), vi(F.TRUN_SAMPLE_COUNT, 0, F.TFDT_BASE_MEDIA_DECODE_TIME, 0, id), vi(value));
    const deltaWith = (id: number, value: number) => concat(vi(3), vi(2), vi(id, value));

    it('0.4 parses field 18 in a full header; 0.3 skips it as unknown', () => {
        expect(header(deserializeLocmafObject(fullWith(18, 7))).scalar(F.MFHD_SEQUENCE_NUMBER)).toBe(7n);
        expect(header(deserializeLocmafObject(fullWith(18, 7), '0.3')).has(F.MFHD_SEQUENCE_NUMBER)).toBe(false);
    });

    it('0.4 rejects field 20 in a full header and field 18 in a delta header; 0.3 ignores both', () => {
        expect(sectionOf(() => deserializeLocmafObject(fullWith(20, 2)))).toBe('10.1');
        expect(sectionOf(() => deserializeLocmafObject(deltaWith(18, 2)))).toBe('10.1');
        expect(header(deserializeLocmafObject(fullWith(20, 2), '0.3')).size).toBe(2);
        expect(header(deserializeLocmafObject(deltaWith(18, 2), '0.3')).size).toBe(0);
    });

    it('rejects a full-header sequence number above 0xFFFFFFFF', () => {
        const h = setScalar(fullHeader(0, 0), F.MFHD_SEQUENCE_NUMBER, 0x1_0000_0000n);
        expect(sectionOf(() => reconstructor.reconstruct({ kind: 'moof', genBoxes: [], header: h, mdat: new Uint8Array(0) },
            new LocmafGroupState(), video('0.4'), 0n))).toBe('10.1');
    });

    it('rejects a delta that takes the step outside the signed 32-bit range', () => {
        const state = new LocmafGroupState();
        const context = video('0.4');
        reconstructor.reconstruct({ kind: 'moof', genBoxes: [], header: fullHeader(0, 0), mdat: new Uint8Array(0) }, state, context, 0n);
        const delta = new LocmafHeader(false);
        delta.set(F.MFHD_SEQUENCE_NUMBER_STEP, { kind: 'scalar', value: zz(1n << 31n)[0]! });
        expect(sectionOf(() => reconstructor.reconstruct({ kind: 'moof', genBoxes: [], header: delta, mdat: new Uint8Array(0) },
            state, context, 1n))).toBe('12.3');
    });
});

describe('sequence-number encoding (sections 11.1, 12.3)', () => {
    const steps = (group: readonly Uint8Array[]) => roundTrip(group, video('0.4')).map(({ object }) => {
        const h = header(object);
        return h.full
            ? { full: h.has(F.MFHD_SEQUENCE_NUMBER) ? h.scalar(F.MFHD_SEQUENCE_NUMBER) : null }
            : { step: h.has(F.MFHD_SEQUENCE_NUMBER_STEP) ? h.scalar(F.MFHD_SEQUENCE_NUMBER_STEP) : null };
    });

    it('a value that increments by one costs one step in the first delta header', () => {
        expect(steps(sequenceGroup([5, 6, 7, 8]))).toEqual([{ full: 5n }, { step: zz(1)[0] }, { step: null }, { step: null }]);
    });

    it('a repeated value costs nothing after the full header; 0 is not emitted', () => {
        expect(steps(sequenceGroup([9, 9, 9]))).toEqual([{ full: 9n }, { step: null }, { step: null }]);
        expect(steps(sequenceGroup([0, 0]))).toEqual([{ full: null }, { step: null }]);
    });

    it('a reset is a step change, then another as the pattern resumes; never a deletion', () => {
        const out = steps(sequenceGroup([10, 11, 3, 4, 4]));
        expect(out).toEqual([{ full: 10n }, { step: zz(1)[0] }, { step: zz(-9)[0] }, { step: zz(9)[0] }, { step: zz(-1)[0] }]);
        for (const { object } of roundTrip(sequenceGroup([10, 11, 3, 4, 4]), video('0.4'))) {
            expect(header(object).has(F.DELTA_DELETED_LOCMAF_IDS)).toBe(false);
        }
    });

    it('a wrap from 0xFFFFFFFF to 0 is a step of +1', () => {
        const group = sequenceGroup([0xfffffffe, 0xffffffff, 0, 1]);
        expect(steps(group)).toEqual([{ full: 0xfffffffen }, { step: zz(1)[0] }, { step: null }, { step: null }]);
        expect(roundTrip(group, video('0.4')).map(({ bytes }) => inspectChunk(bytes).mfhdSequence)).toEqual([0xfffffffe, 0xffffffff, 0, 1]);
    });

    it('0.4 restores every source sequence number; 0.3 emits neither field and reconstructs 0', () => {
        const group = sequenceGroup([1, 2, 3, 7, 7]);
        expect(roundTrip(group, video('0.4')).map(({ bytes }) => inspectChunk(bytes).mfhdSequence)).toEqual([1, 2, 3, 7, 7]);
        const v03 = roundTrip(group, video('0.3'));
        expect(v03.map(({ bytes }) => inspectChunk(bytes).mfhdSequence)).toEqual([0, 0, 0, 0, 0]);
        for (const { object } of v03) {
            expect(header(object).has(F.MFHD_SEQUENCE_NUMBER) || header(object).has(F.MFHD_SEQUENCE_NUMBER_STEP)).toBe(false);
        }
    });
});

describe('canonical trun version (section 15.6)', () => {
    const trunVersion = (context: LocmafTrackContext, cto: number) => {
        const chunk = buildChunk({ trackId: context.trackId, bmdt: 0, samples: [{ duration: 3000, size: 4, flags: SYNC_FLAGS, cto }] });
        const wire = serializeLocmafObject(encoder.encode(chunk, new LocmafGroupState(), context, true, 0n));
        const out = reconstructor.reconstruct(deserializeLocmafObject(wire, context.version), new LocmafGroupState(), context, 0n);
        return inspectChunk(out.bytes).trun.version;
    };
    const elst = (version: LocmafVersion) =>
        parseLocmafTrackContext(buildInit({ trackId: 1, timescale: 90000, handler: 'vide', editList: true }), version);

    it('0.4 video without an edit list gets version 1 in every chunk, offsets zero or not', () => {
        expect(trunVersion(video('0.4'), 0)).toBe(1);
        expect(trunVersion(video('0.4'), 3000)).toBe(1);
        expect(trunVersion(video('0.4'), -3000)).toBe(1);
    });

    it('0.4 video with an edit list and 0.4 audio get version 1 only for a negative offset', () => {
        expect(trunVersion(elst('0.4'), 3000)).toBe(0);
        expect(trunVersion(elst('0.4'), -3000)).toBe(1);
        const audio = parseLocmafTrackContext(audioInit(), '0.4');
        expect(trunVersion(audio, 0)).toBe(0);
        expect(trunVersion(audio, -1024)).toBe(1);
    });

    it('0.3 keeps the per-chunk rule', () => {
        expect(trunVersion(video('0.3'), 0)).toBe(0);
        expect(trunVersion(video('0.3'), 3000)).toBe(0);
        expect(trunVersion(video('0.3'), -3000)).toBe(1);
    });

    it('0.4 video rejects an offset that a version 1 trun cannot carry', () => {
        const h = fullHeader(1, 0);
        h.set(F.TRUN_SAMPLE_COMPOSITION_TIME_OFFSETS, { kind: 'list', values: zz(0x80000000) });
        const object: LocmafObject = { kind: 'moof', genBoxes: [], header: h, mdat: new Uint8Array(1) };
        expect(sectionOf(() => reconstructor.reconstruct(object, new LocmafGroupState(), video('0.4'), 0n))).toBe('18');
        expect(reconstructor.reconstruct(object, new LocmafGroupState(), video('0.3'), 0n).kind).toBe('chunk');
    });

    it('0.4 audio and 0.4 video with an edit list reject an offset above 0x7FFFFFFF; 0.3 accepts it', () => {
        const h = fullHeader(1, 0);
        h.set(F.TRUN_SAMPLE_COMPOSITION_TIME_OFFSETS, { kind: 'list', values: zz(0x80000000) });
        const object: LocmafObject = { kind: 'moof', genBoxes: [], header: h, mdat: new Uint8Array(1) };
        const audio = (version: LocmafVersion) => parseLocmafTrackContext(audioInit(), version);
        for (const context of [audio('0.4'), elst('0.4')]) {
            expect(sectionOf(() => reconstructor.reconstruct(object, new LocmafGroupState(), context, 0n))).toBe('18');
        }
        for (const context of [audio('0.3'), elst('0.3')]) {
            expect(reconstructor.reconstruct(object, new LocmafGroupState(), context, 0n).kind).toBe('chunk');
        }
    });

    it('0.4 does not compress a version 0 trun with an offset above 0x7FFFFFFF; 0.3 does', () => {
        const kind = (context: LocmafTrackContext) => {
            const chunk = buildChunk({ trackId: context.trackId, bmdt: 0, trunVersion: 0, samples: [{ duration: 1024, size: 4, flags: SYNC_FLAGS, cto: 0x80000000 }] });
            return encoder.encode(chunk, new LocmafGroupState(), context, true, 0n).kind;
        };
        const audio = (version: LocmafVersion) => parseLocmafTrackContext(audioInit(), version);
        expect(kind(audio('0.4'))).toBe('rawBoxes');
        expect(kind(elst('0.4'))).toBe('rawBoxes');
        expect(kind(audio('0.3'))).toBe('moof');
        expect(kind(elst('0.3'))).toBe('moof');
    });
});

describe('boxes after or inside the moof/mdat pair (section 8)', () => {
    const samples = [{ duration: 3000, size: 3, flags: SYNC_FLAGS }];

    it('0.4 does not carry a box after the last mdat; 0.3 rides the chunk as rawBoxes', () => {
        const chunk = buildChunk({ bmdt: 0, samples, preMoof: [stypBox()], trailing: [isoBox('free')] });
        const v04 = encoder.encode(chunk, new LocmafGroupState(), video('0.4'), true, 0n);
        expect(v04.kind).toBe('moof');
        const rebuilt = reconstructor.reconstruct(deserializeLocmafObject(serializeLocmafObject(v04)), new LocmafGroupState(), video('0.4'), 0n);
        expect(inspectChunk(rebuilt.bytes).boxes).toEqual(['styp', 'moof', 'mdat']);
        expect(encoder.encode(chunk, new LocmafGroupState(), video('0.3'), true, 0n).kind).toBe('rawBoxes');
    });

    it('a trailing mdat is never dropped', () => {
        const chunk = buildChunk({ bmdt: 0, samples, trailing: [isoBox('mdat', Uint8Array.of(1))] });
        expect(encoder.encode(chunk, new LocmafGroupState(), video('0.4'), true, 0n).kind).toBe('rawBoxes');
    });

    it('a chunk with a box between moof and mdat rides whole as rawBoxes and resets the reference', () => {
        const regular = buildChunk({ bmdt: 0, samples, sequenceNumber: 0 });
        const moofEnd = new DataView(regular.buffer, regular.byteOffset).getUint32(0);
        const between = concat(stypBox(), regular.subarray(0, moofEnd), isoBox('free'), regular.subarray(moofEnd));
        for (const version of ['0.3', '0.4'] as const) {
            const state = new LocmafGroupState();
            encoder.encode(regular, state, video(version), true, 0n);
            const object = encoder.encode(between, state, video(version), false, 1n);
            expect(object).toEqual({ kind: 'rawBoxes', boxes: between });
            expect(state.hasReference).toBe(false);
        }
    });
});

describe('fixed bytes per version', () => {
    // One sample, 3000 ticks, sync flags, offset 3000, sequence number 42, 4-byte payload.
    const props = vi(
        F.TFHD_DEFAULT_SAMPLE_DURATION, 3000,
        F.TRUN_SAMPLE_COMPOSITION_TIME_OFFSETS, 2, ...zz(3000),
        F.TFHD_DEFAULT_SAMPLE_FLAGS, SYNC_FLAGS,
        F.TFDT_BASE_MEDIA_DECODE_TIME, 90000,
        F.TRUN_SAMPLE_COUNT, 1,
        F.MFHD_SEQUENCE_NUMBER, 42,
    );
    const mdat = Uint8Array.of(0xde, 0xad, 0xbe, 0xef);
    const wire = concat(vi(2, props.length), props, mdat);
    const source = (version: LocmafVersion) => buildChunk({
        bmdt: 90000,
        sequenceNumber: version === '0.3' ? 0 : 42,
        trunVersion: version === '0.3' ? 0 : 1,
        tfhd: { duration: 3000, size: 4, flags: SYNC_FLAGS },
        trun: { cto: true },
        samples: [{ duration: 3000, size: 4, flags: SYNC_FLAGS, cto: 3000 }],
        mdat,
    });

    it('pins the wire bytes', () => {
        expect(hex(wire)).toBe('0214' + '048bb8' + '05029770' + '08e2000000' + '0ac15f90' + '0e01' + '122a' + 'deadbeef');
    });

    it.each(['0.3', '0.4'] as const)('%s reconstructs the canonical chunk byte for byte and encodes back to the same wire', (version) => {
        const context = video(version);
        const out = new LocmafTrackDecoder(videoInit(), version).push(0n, 0n, wire);
        expect(out.kind).toBe('chunk');
        expect(out.kind === 'chunk' && out.bytes).toEqual(source(version));
        const reencoded = serializeLocmafObject(encoder.encode(source(version), new LocmafGroupState(), context, true, 0n));
        if (version === '0.4') expect(reencoded).toEqual(wire);
        else expect(header(deserializeLocmafObject(reencoded, '0.3')).has(F.MFHD_SEQUENCE_NUMBER)).toBe(false);
    });

    it('round-trips a random video group byte for byte under both versions', () => {
        const random = prng(5);
        // Already canonical for 0.4: one sample, tfhd defaults, trun v1 with offsets only when non-zero.
        const group = Array.from({ length: 12 }, (_, i) => {
            const size = 50 + random.int(500);
            const flags = i === 0 ? SYNC_FLAGS : NON_SYNC_FLAGS;
            const cto = [0, 6000, -3000][i % 3]!;
            return buildChunk({
                bmdt: 3000 * i,
                sequenceNumber: 100 + i,
                trunVersion: 1,
                tfhd: { duration: 3000, size, flags },
                trun: { cto: cto !== 0 },
                samples: [{ duration: 3000, size, flags, cto }],
                mdat: random.fill(new Uint8Array(size)),
            });
        });
        expect(roundTrip(group, video('0.4')).map(({ bytes }) => bytes)).toEqual(group);
        const v03 = roundTrip(group, video('0.3')).map(({ bytes }) => inspectChunk(bytes));
        expect(v03.map((c) => c.mfhdSequence)).toEqual(group.map(() => 0));
        expect(v03.map((c) => c.trun.version)).toEqual(group.map((_, i) => (i % 3 === 2 ? 1 : 0)));
    });
});
