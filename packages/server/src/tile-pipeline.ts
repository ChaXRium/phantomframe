import {
  type ProtectionMode,
  type ShareConfig,
  type TileGrid,
  encodeTileLutRgba,
  generateTilePermutation,
  hashStringToSeed,
  invertTilePermutation,
} from '@phantomframe/shared';
import {
  embedForensicWatermark,
  renderWatermarkMask,
  splitImageToShares,
  watermarkMaskToRgba,
} from '@phantomframe/perception';

export interface TilePipelineSessionInput {
  sessionId?: string;
  streamSeed: number;
  forensicTag: string;
  epoch: number;
}

export interface PrepareProtectedAssetOptions {
  forensicStrength?: number;
  decoyRgba?: Uint8Array;
}

export interface PreparedProtectedAsset {
  scrambledShares: Uint8Array[];
  tileLutRgba: Uint8Array;
  watermarkRgba: Uint8Array;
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
 * Scrambles an RGBA8 buffer spatially across a `cols x rows` tile grid according to `perm`.
 *
 * Placement invariant (matches `encodeTileLutRgba(invertTilePermutation(perm), cols, rows)`):
 *   `scrambled[scrTile] = original[perm[scrTile]]`
 * Equivalently, original tile `dstTile` is stored at scrambled tile `srcTile = invPerm[dstTile]`,
 * so a GPU shader reading `tileLut(dstCol, dstRow) -> (srcCol, srcRow)` recovers the exact
 * original tile when sampling the scrambled texture at `(srcCol, srcRow)`.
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
    const scrCol = scrIdx % cols;
    const scrRow = Math.floor(scrIdx / cols);
    const origCol = origIdx % cols;
    const origRow = Math.floor(origIdx / cols);

    const srcBaseX = origCol * tileRowBytes;
    const srcBaseY = origRow * tileH;
    const dstBaseX = scrCol * tileRowBytes;
    const dstBaseY = scrRow * tileH;

    for (let ty = 0; ty < tileH; ty++) {
      const srcOff = (srcBaseY + ty) * rowStride + srcBaseX;
      const dstOff = (dstBaseY + ty) * rowStride + dstBaseX;
      out.set(rgba.subarray(srcOff, srcOff + tileRowBytes), dstOff);
    }
  }

  return out;
}

/**
 * Lossless CPU inverse of `scrambleRgbaTiles` using the exact RGBA8 `tileLutRgba`
 * produced by `encodeTileLutRgba(invPerm, cols, rows)` (identical lookup to the WebGL2 shader).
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

    const dstCol = dstIdx % cols;
    const dstRow = Math.floor(dstIdx / cols);

    const srcBaseX = srcCol * tileRowBytes;
    const srcBaseY = srcRow * tileH;
    const dstBaseX = dstCol * tileRowBytes;
    const dstBaseY = dstRow * tileH;

    for (let ty = 0; ty < tileH; ty++) {
      const srcOff = (srcBaseY + ty) * rowStride + srcBaseX;
      const dstOff = (dstBaseY + ty) * rowStride + dstBaseX;
      out.set(scrambledRgba.subarray(srcOff, srcOff + tileRowBytes), dstOff);
    }
  }

  return out;
}

/**
 * Full server-side anti-scraping & visual-cryptography preparation pipeline:
 * 1. Embeds persistent invisible spatial forensic watermark keyed by `session.forensicTag`.
 * 2. Renders session-specific diagonal temporal watermark mask.
 * 3. Splits image into N complementary linear-light shares via `@phantomframe/perception`.
 * 4. Scrambles every share spatially into `tileGrid.cols x tileGrid.rows` tiles and encodes
 *    the inverse tile lookup texture (`tileLutRgba`) for GPU unscrambling.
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

  // 1. Embed persistent spatial spread-spectrum forensic watermark
  const forensicRgba = embedForensicWatermark(
    assetRgba,
    width,
    height,
    session.forensicTag,
    opts?.forensicStrength ?? 0.022,
  );

  // 2. Render session-specific diagonal temporal watermark mask
  const watermarkText =
    config.watermarkText && config.watermarkText.trim().length > 0
      ? config.watermarkText.trim()
      : `PHANTOMFRAME ${session.forensicTag}`;
  const watermarkMask = renderWatermarkMask(width, height, watermarkText);
  const watermarkRgba = watermarkMaskToRgba(watermarkMask, width, height);

  // 3. Split into N complementary linear-light shares
  const splitSeed =
    (session.streamSeed ^ hashStringToSeed(`split:${session.forensicTag}:${session.epoch}`)) >>> 0;
  const splitResult = splitImageToShares(forensicRgba, width, height, config, {
    seed: splitSeed,
    watermarkMask,
    ...(opts?.decoyRgba ? { decoyRgba: opts.decoyRgba } : {}),
  });

  // 4. Scramble every share across the tile grid and build inverse LUT texture
  const tileSeed =
    (session.streamSeed ^ Math.imul(session.epoch + 1, 0x9e3779b1)) >>> 0;
  const permutation = generateTilePermutation(tileCount, tileSeed);
  const inversePermutation = invertTilePermutation(permutation);
  const tileLutRgba = encodeTileLutRgba(inversePermutation, cols, rows);

  const scrambledShares = splitResult.shares.map((share) =>
    scrambleRgbaTiles(share, width, height, cols, rows, permutation),
  );

  return {
    scrambledShares,
    tileLutRgba,
    watermarkRgba,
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
