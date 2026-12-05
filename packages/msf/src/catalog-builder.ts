/**
 * Catalog builder — constructs MSF catalog JSON for publishers.
 *
 * Produces a UTF-8 encoded JSON payload conforming to draft-ietf-moq-msf-00 §5.
 * The payload is a single MoQ object published on the "catalog" track
 * (group 0, object 0).
 *
 * @see draft-ietf-moq-msf-00 §5 (Catalog)
 * @see draft-ietf-moq-msf-00 §5.1.1 (version)
 * @module
 */

import { assertFiniteBuilderInput } from './catalog-validate.js';

/**
 * Track fields that signal a LOCMAF packaging version: `locmafVersion` for 0.3
 * (LOCMAF-01), the `packagingMetadata` key `version` for 0.4 and later
 * (LOCMAF-02, which also requires `initRef`).
 * @see draft-einarsson-moq-locmaf-02 §5
 */
export function locmafVersionFields(version: string): { locmafVersion: string } | { packagingMetadata: string } {
  return version === '0.3' ? { locmafVersion: version } : { packagingMetadata: `version=${version}` };
}

/** Track definition for catalog construction. */
export interface CatalogBuilderTrack {
  /** Track name (unique within namespace). @see §5.1.11 */
  readonly name: string;
  /** Packaging format. @see §5.1.12 */
  readonly packaging: 'loc' | 'cmaf' | 'locmaf' | 'mediatimeline' | 'eventtimeline';
  /** LOCMAF-01 version field (0.3); see {@link locmafVersionFields}. @see draft-einarsson-moq-locmaf-01 §5 */
  readonly locmafVersion?: string;
  /** `key=value;…` parameters for the packaging. @see draft-ietf-moq-msf-02 §5.2.5 */
  readonly packagingMetadata?: string;
  /** Whether this is a live track. @see §5.1.15 */
  readonly isLive: boolean;
  /** Track role. @see §5.1.14 */
  readonly role?: string;
  /** Codec string (WebCodecs Codec Registry). @see §5.1.24 */
  readonly codec?: string;
  /** Encoded width in pixels. @see §5.1.29 */
  readonly width?: number;
  /** Encoded height in pixels. @see §5.1.30 */
  readonly height?: number;
  /** Frames per second. @see §5.1.26 */
  readonly framerate?: number;
  /** Bitrate in bits per second. @see §5.1.28 */
  readonly bitrate?: number;
  /** Audio sample rate in Hz. @see §5.1.31 */
  readonly samplerate?: number;
  /** Audio channel configuration. @see §5.1.32 */
  readonly channelConfig?: string;
  /** Render group for A/V sync. @see §5.1.18 */
  readonly renderGroup?: number;
  /** Playout set point in ms. Must match across a renderGroup, and must be
   *  absent when isLive is false. @see §5.1.16 */
  readonly targetLatency?: number;
  /** Alternative encoding group. @see draft-ietf-moq-msf-01 section 5.2.12 */
  readonly altGroup?: number;
  /** BCP 47 language tag. @see draft-ietf-moq-msf-01 section 5.2.32 */
  readonly lang?: string;
  /** Human-readable track label. */
  readonly label?: string;
  /** Base64-encoded initialization data (MSF-00 inline form). @see §5.1.20 */
  readonly initData?: string;
  /** Reference to a root {@link BuildCatalogOptions.initDataList} id (MSF-01 init-by-reference). @see draft-ietf-moq-msf-01 §5.2.13 */
  readonly initRef?: string;
}

/** A root Initialization Data List entry (MSF-01 §5.1.7). `data` is opaque base64. */
export interface CatalogBuilderInitDataEntry {
  readonly id: string;
  /** This spec revision defines only "inline". @see draft-ietf-moq-msf-01 §5.1.7 */
  readonly type: string;
  readonly data: string;
}

/** A publish track: one the subscriber publishes back. @see draft-ietf-moq-msf-02 §5.1.5 */
export interface CatalogBuilderPublishTrack {
  readonly name: string;
  readonly namespace?: string;
  readonly packaging: string;
  readonly isLive: boolean;
  readonly role?: string;
  readonly mimeType?: string;
  /** @see draft-ietf-moq-msf-02 §5.2.37 */
  readonly connectionURI?: string;
  /** @see draft-ietf-moq-msf-02 §5.2.42 */
  readonly authInfo?: Readonly<Record<string, unknown>>;
  /** draft-marzot-moq-analytics: metric set types requested. */
  readonly metricSets?: readonly string[];
  /** draft-marzot-moq-analytics: requested ms between reports. */
  readonly reportInterval?: number;
}

/** Options for buildCatalog. */
export interface BuildCatalogOptions {
  readonly tracks: readonly CatalogBuilderTrack[];
  /**
   * Catalog version to emit. `1` (default) writes the numeric MSF-00 form; the
   * string `"1"` writes the MSF-01/CMSF-01 form, which a compliant parser reads
   * identically but which pairs with the init-by-reference fields below.
   * `"draft-01"` and `"draft-02"` name those MSF draft releases.
   * @see draft-ietf-moq-msf-00 §5.1.1 / draft-ietf-moq-msf-02 §5.1.1
   */
  readonly version?: 1 | '1' | 'draft-01' | 'draft-02';
  /**
   * Root Initialization Data List (MSF-01/CMSF-01). When present it is emitted at
   * the catalog root and tracks reference entries by `initRef` instead of
   * carrying inline `initData`.
   * @see draft-ietf-moq-msf-01 §5.1.7
   */
  readonly initDataList?: readonly CatalogBuilderInitDataEntry[];
  /** Root publishTracks array. @see draft-ietf-moq-msf-02 §5.1.5 */
  readonly publishTracks?: readonly CatalogBuilderPublishTrack[];
}

/**
 * Build an MSF catalog as a UTF-8 encoded JSON payload.
 *
 * @param options Catalog options with track definitions
 * @returns Uint8Array containing UTF-8 JSON
 * @see draft-ietf-moq-msf-00 §5
 */
export function buildCatalog(options: BuildCatalogOptions): Uint8Array {
  const catalog: Record<string, unknown> = {
    version: options.version ?? 1,
  };

  const tracks: Record<string, unknown>[] = [];

  for (const t of options.tracks) {
    const track: Record<string, unknown> = {
      name: t.name,
      packaging: t.packaging,
      isLive: t.isLive,
    };
    if (t.locmafVersion !== undefined) track.locmafVersion = t.locmafVersion;
    if (t.packagingMetadata !== undefined) track.packagingMetadata = t.packagingMetadata;
    if (t.role !== undefined) track.role = t.role;
    if (t.codec !== undefined) track.codec = t.codec;
    if (t.width !== undefined) track.width = t.width;
    if (t.height !== undefined) track.height = t.height;
    if (t.framerate !== undefined) track.framerate = t.framerate;
    if (t.bitrate !== undefined) track.bitrate = t.bitrate;
    if (t.samplerate !== undefined) track.samplerate = t.samplerate;
    if (t.channelConfig !== undefined) track.channelConfig = t.channelConfig;
    if (t.renderGroup !== undefined) track.renderGroup = t.renderGroup;
    if (t.targetLatency !== undefined) track.targetLatency = t.targetLatency;
    if (t.altGroup !== undefined) track.altGroup = t.altGroup;
    if (t.lang !== undefined) track.lang = t.lang;
    if (t.label !== undefined) track.label = t.label;
    if (t.initData !== undefined) track.initData = t.initData;
    if (t.initRef !== undefined) track.initRef = t.initRef;
    tracks.push(track);
  }

  catalog.tracks = tracks;

  if (options.publishTracks !== undefined) {
    catalog.publishTracks = options.publishTracks.map((t) => {
      const out: Record<string, unknown> = {};
      if (t.namespace !== undefined) out.namespace = t.namespace;
      out.name = t.name;
      out.packaging = t.packaging;
      out.isLive = t.isLive;
      if (t.role !== undefined) out.role = t.role;
      if (t.mimeType !== undefined) out.mimeType = t.mimeType;
      if (t.connectionURI !== undefined) out.connectionURI = t.connectionURI;
      if (t.authInfo !== undefined) out.authInfo = t.authInfo;
      if (t.metricSets !== undefined) out.metricSets = [...t.metricSets];
      if (t.reportInterval !== undefined) out.reportInterval = t.reportInterval;
      return out;
    });
  }

  // MSF-01/CMSF-01 root Initialization Data List (§5.1.7), emitted after tracks
  // so verbose init blobs sit toward the end of the document.
  if (options.initDataList !== undefined) {
    catalog.initDataList = options.initDataList.map((e) => ({ id: e.id, type: e.type, data: e.data }));
  }

  // `JSON.stringify(Infinity)` is `"null"`, so a non-finite numeric field would
  // be silently emitted as `null` in the payload. Reject before serializing.
  assertFiniteBuilderInput(catalog);

  return new TextEncoder().encode(JSON.stringify(catalog));
}
