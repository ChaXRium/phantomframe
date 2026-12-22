import { performance } from 'node:perf_hooks';
import {
  type ProtectionMode,
  type ShareConfig,
  type TileGrid,
  type WirePerformanceStats,
  encodeTileLutRgba,
  generateTilePermutation,
  hashStringToSeed,
  invertTilePermutation,
} from '@phantomframe/shared';
import { splitImageToShares } from '@phantomframe/perception';

export interface TilePipelineSessionInput {
  sessionId?: string;
  streamSeed: number;
  forensicTag: string;
  epoch: number;
}

export interface PrepareProtectedAssetOptions {
  /** Pre-converted linear-light RGB buffer (`width * height * 3`) to skip sRGB->Linear decode. */
  linearRgb?: Float32Array;
  /** @deprecated Forensic watermark CPU pass is disabled on the fast hot path. */
  forensicStrength?: number;
  decoyRgba?: Uint8Array;
}

export interface PreparedProtectedAsset {
  scrambledShares: Uint8Array[];
  tileLutRgba: Uint8Array;
  /** Empty 0-byte buffer in watermark-free v2 pipeline (no watermark allocation or transfer). */
  watermarkRgba: Uint8Array;
  /** Server-side share splitting + tile scrambling duration in milliseconds. */
  serverSplitMs: number;
  effectiveAlphaL: number;
  effectiveAlphaC: number;
  shareCount: number;
  mode: ProtectionMode;
  width: number;
  height: number;
  tileGrid: TileGrid;
  permutation: Uint16Array;
  inversePermutation: Uint16Array;
}

export interface CachedWireShares {
  compressed: boolean;
  maskedShares: Uint8Array[];
  stats: WirePerformanceStats;
}

export interface SessionShareCacheEntry {
  sessionId: string;
  epoch: number;
  prepared: PreparedProtectedAsset;
  wireRaw?: CachedWireShares;
  wireCompressed?: CachedWireShares;
}

const EMPTY_WATERMARK_RGBA = new Uint8Array(0);

/**
 * Fast bounded O(1) LRU cache keyed by `(sessionId, epoch)` so WebSocket streaming and
 * HTTP chunk fallback never re-split or re-compress the same session epoch twice.
 */
export class SessionShareCache {
  private readonly maxEntries: number;
  private readonly entries = new Map<string, SessionShareCacheEntry>();

  constructor(maxEntries = 128) {
    this.maxEntries = Math.max(1, Math.floor(maxEntries));
  }

  private static makeKey(sessionId: string, epoch: number): string {
    return `${sessionId}:${epoch}`;
  }

  get(sessionId: string, epoch: number): SessionShareCacheEntry | undefined {
    const key = SessionShareCache.makeKey(sessionId, epoch);
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    // Promote to most-recently-used tail in O(1)
    this.entries.delete(key);
    this.entries.set(key, entry);
    return entry;
  }

  set(sessionId: string, epoch: number, prepared: PreparedProtectedAsset): SessionShareCacheEntry {
    const key = SessionShareCache.makeKey(sessionId, epoch);
    const entry: SessionShareCacheEntry = { sessionId, epoch, prepared };
    if (this.entries.has(key)) {
      this.entries.delete(key);
    }
    this.entries.set(key, entry);
    while (this.entries.size > this.maxEntries) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey === undefined) break;
      this.entries.delete(oldestKey);
    }
    return entry;
  }

  evictSession(sessionId: string): number {
    const prefix = `${sessionId}:`;
    let removed = 0;
    for (const key of Array.from(this.entries.keys())) {
      if (key.startsWith(prefix)) {
        this.entries.delete(key);
        removed++;
      }
    }
    return removed;
  }

  clear(): void {
    this.entries.clear();
  }

  get size(): number {
    return this.entries.size;
  }
}

function validateTileGrid(
  width: number,
  height: number,
  cols: number,
  rows: number,
): { tileW: number; tileH: number; tileCount: number } {
  if (!Number.isInteger(width) || width <= 0 || !Number.isInteger(height) || height <= 0) {
    throw new RangeError(`Image dimensions must be positive integers, got ${width}x${height}`);
  }
  if (!Number.isInteger(cols) || cols <= 0 || !Number.isInteger(rows) || rows <= 0) {
    throw new RangeError(`Tile grid must be positive integers, got ${cols}x${rows}`);
  }
  if (width % cols !== 0 || height % rows !== 0) {
    throw new RangeError(
      `Image dimensions (${width}x${height}) must divide evenly by tile grid (${cols}x${rows})`,
    );
  }
  const tileCount = cols * rows;
  if (tileCount > 65535) {
    throw new RangeError(`Tile count (${tileCount}) exceeds 65535 maximum`);
  }
  return {
    tileW: width / cols,
    tileH: height / rows,
    tileCount,
  };
}

/**
 * Scrambles an RGBA8 buffer spatially across a `cols x rows` tile grid according to `perm`
 * using row-by-row `TypedArray.set(subarray)` native memcpy slices (`tileW * 4` bytes/row).
 *
 * Placement invariant (matches `encodeTileLutRgba(invertTilePermutation(perm), cols, rows)`):
 *   `scrambled[scrTile] = original[perm[scrTile]]`
 */
export function scrambleRgbaTiles(
  rgba: Uint8Array,
  width: number,
  height: number,
  cols: number,
  rows: number,
  perm: Uint16Array,
): Uint8Array {
  const { tileW, tileH, tileCount } = validateTileGrid(width, height, cols, rows);
  const expectedBytes = width * height * 4;
  if (rgba.byteLength !== expectedBytes) {
    throw new RangeError(
      `rgba byteLength (${rgba.byteLength}) must equal width * height * 4 (${expectedBytes})`,
    );
  }
  if (perm.length !== tileCount) {
    throw new RangeError(`perm length (${perm.length}) must equal cols * rows (${tileCount})`);
  }

  const out = new Uint8Array(expectedBytes);
  const rowStride = width * 4;
  const tileRowBytes = tileW * 4;

  for (let scrIdx = 0; scrIdx < tileCount; scrIdx++) {
    const origIdx = perm[scrIdx];
    const scrRow = (scrIdx / cols) | 0;
    const scrCol = scrIdx - scrRow * cols;
    const origRow = (origIdx / cols) | 0;
    const origCol = origIdx - origRow * cols;

    let srcOff = origRow * tileH * rowStride + origCol * tileRowBytes;
    let dstOff = scrRow * tileH * rowStride + scrCol * tileRowBytes;

    for (let ty = 0; ty < tileH; ty++) {
      out.set(rgba.subarray(srcOff, srcOff + tileRowBytes), dstOff);
      srcOff += rowStride;
      dstOff += rowStride;
    }
  }

  return out;
}

/**
 * Lossless CPU inverse of `scrambleRgbaTiles` using the exact RGBA8 `tileLutRgba`
 * produced by `encodeTileLutRgba(invPerm, cols, rows)` via row-by-row `TypedArray.set(subarray)`.
 */
export function unscrambleRgbaTiles(
  scrambledRgba: Uint8Array,
  width: number,
  height: number,
  cols: number,
  rows: number,
  tileLutRgba: Uint8Array,
): Uint8Array {
  const { tileW, tileH, tileCount } = validateTileGrid(width, height, cols, rows);
  const expectedBytes = width * height * 4;
  if (scrambledRgba.byteLength !== expectedBytes) {
    throw new RangeError(
      `scrambledRgba byteLength (${scrambledRgba.byteLength}) must equal width * height * 4 (${expectedBytes})`,
    );
  }
  if (tileLutRgba.byteLength !== tileCount * 4) {
    throw new RangeError(
      `tileLutRgba byteLength (${tileLutRgba.byteLength}) must equal cols * rows * 4 (${tileCount * 4})`,
    );
  }

  const out = new Uint8Array(expectedBytes);
  const rowStride = width * 4;
  const tileRowBytes = tileW * 4;

  for (let dstIdx = 0; dstIdx < tileCount; dstIdx++) {
    const lutOff = dstIdx * 4;
    const r = tileLutRgba[lutOff];
    const g = tileLutRgba[lutOff + 1];
    const b = tileLutRgba[lutOff + 2];

    const srcCol = r | ((b & 0x0f) << 8);
    const srcRow = g | (((b >>> 4) & 0x0f) << 8);
    if (srcCol >= cols || srcRow >= rows) {
      throw new RangeError(
        `Tile LUT entry ${dstIdx} references out-of-bounds tile (${srcCol}, ${srcRow}) for grid ${cols}x${rows}`,
      );
    }

    const dstRow = (dstIdx / cols) | 0;
    const dstCol = dstIdx - dstRow * cols;

    let srcOff = srcRow * tileH * rowStride + srcCol * tileRowBytes;
    let dstOff = dstRow * tileH * rowStride + dstCol * tileRowBytes;

    for (let ty = 0; ty < tileH; ty++) {
      out.set(scrambledRgba.subarray(srcOff, srcOff + tileRowBytes), dstOff);
      srcOff += rowStride;
      dstOff += rowStride;
    }
  }

  return out;
}

/**
 * High-speed watermark-free server-side protection pipeline:
 * 1. Splits image directly into N complementary linear-light shares via `@phantomframe/perception`
 *    (optionally reusing pre-decoded `linearRgb`, zero watermark rendering or forensic CPU passes).
 * 2. Scrambles every share spatially into `tileGrid.cols x tileGrid.rows` tiles via native row
 *    memcpy and encodes the inverse tile lookup texture (`tileLutRgba`) for GPU unscrambling.
 * 3. Records high-resolution `serverSplitMs` timing.
 */
export function prepareProtectedAsset(
  assetRgba: Uint8Array,
  width: number,
  height: number,
  config: ShareConfig,
  session: TilePipelineSessionInput,
  opts?: PrepareProtectedAssetOptions,
): PreparedProtectedAsset {
  const { cols, rows } = config.tileGrid;
  const { tileCount } = validateTileGrid(width, height, cols, rows);

  const t0 = performance.now();

  // 1. Split directly into N complementary linear-light shares (zero watermark passes)
  const splitSeed =
    (session.streamSeed ^ hashStringToSeed(`split:${session.forensicTag}:${session.epoch}`)) >>> 0;
  const splitResult = splitImageToShares(assetRgba, width, height, config, {
    seed: splitSeed,
    ...(opts?.linearRgb ? { linearRgb: opts.linearRgb } : {}),
    ...(opts?.decoyRgba ? { decoyRgba: opts.decoyRgba } : {}),
  });

  // 2. Scramble every share across the tile grid and build inverse LUT texture
  const tileSeed =
    (session.streamSeed ^ Math.imul(session.epoch + 1, 0x9e3779b1)) >>> 0;
  const permutation = generateTilePermutation(tileCount, tileSeed);
  const inversePermutation = invertTilePermutation(permutation);
  const tileLutRgba = encodeTileLutRgba(inversePermutation, cols, rows);

  const scrambledShares = splitResult.shares.map((share) =>
    scrambleRgbaTiles(share, width, height, cols, rows, permutation),
  );

  const serverSplitMs = Math.round((performance.now() - t0) * 1000) / 1000;

  return {
    scrambledShares,
    tileLutRgba,
    watermarkRgba: EMPTY_WATERMARK_RGBA,
    serverSplitMs,
    effectiveAlphaL: splitResult.effectiveAlphaL,
    effectiveAlphaC: splitResult.effectiveAlphaC,
    shareCount: splitResult.shareCount,
    mode: splitResult.mode,
    width,
    height,
    tileGrid: { cols, rows },
    permutation,
    inversePermutation,
  };
}
