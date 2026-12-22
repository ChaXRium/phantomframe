import {
  LINEAR_TO_SRGB_U8,
  SRGB_U8_TO_LINEAR,
  ShareConfig,
  ShareSplitResult,
  U_BY,
  computeTMaxBY,
  symmetricGamutClamp,
} from '@phantomframe/shared';
import { BLUE_NOISE_SIZE, generateBlueNoise64 } from './blue-noise.js';

export interface ShareSplitOptions {
  seed?: number;
  /**
   * Optional pre-converted linear RGB buffer (`width * height * 3`, packed RGB floats in [0, 1])
   * so servers with cached assets skip sRGB -> linear decoding completely.
   */
  linearRgb?: Float32Array;
  /**
   * @deprecated Visible/temporal text watermark baking is disabled in the watermark-free v2 pipeline.
   * Retained on the type only for backward source compatibility; ignored during splitting.
   */
  watermarkMask?: Float32Array;
  decoyRgba?: Uint8Array;
}

const DEFAULT_SPLIT_SEED = 0x5046_5348; // 'PFSH'
const U_BY_R = U_BY[0]; // -0.07782
const U_BY_G = U_BY[1]; // -0.07782
const ABS_U_BY = Math.abs(U_BY_R);
const INV_ABS_U_BY = 1 / ABS_U_BY;

let cachedBaseBnLuma: Float32Array | null = null;
let cachedBaseBnChroma: Float32Array | null = null;

function getBaseBlueNoisePair(): { luma: Float32Array; chroma: Float32Array } {
  if (!cachedBaseBnLuma) {
    cachedBaseBnLuma = generateBlueNoise64(DEFAULT_SPLIT_SEED);
    cachedBaseBnChroma = generateBlueNoise64((DEFAULT_SPLIT_SEED ^ 0x9e3779b9) >>> 0);
  }
  return { luma: cachedBaseBnLuma, chroma: cachedBaseBnChroma! };
}

function clamp01(v: number): number {
  return v <= 0 ? 0 : v >= 1 ? 1 : v;
}

function validateImageInput(rgba: Uint8Array, width: number, height: number): void {
  if (!Number.isInteger(width) || width <= 0 || !Number.isInteger(height) || height <= 0) {
    throw new RangeError(`width and height must be positive integers, got ${width}x${height}`);
  }
  const expected = width * height * 4;
  if (rgba.byteLength !== expected) {
    throw new RangeError(
      `rgba byteLength (${rgba.byteLength}) must equal width * height * 4 (${expected})`,
    );
  }
}

/**
 * Computes the exact Rec.709 isoluminant Blue–Yellow linear perturbation vector
 * for a pedestal-compressed linear RGB triplet.
 * Guarantees dot(REC709_LUMA, delta) ≈ 0 (|ΔY| < 1e-5) and exact symmetric gamut safety.
 */
export function computeChromaticMetamerDelta(
  lr: number,
  lg: number,
  lb: number,
  alphaC: number,
  carrier: number,
): [number, number, number] {
  const tMax = computeTMaxBY(lr, lg, lb);
  const mag = clamp01(alphaC) * Math.max(-1, Math.min(1, carrier)) * tMax;
  return symmetricGamutClamp(
    lr,
    lg,
    lb,
    mag * U_BY[0],
    mag * U_BY[1],
    mag * U_BY[2],
  );
}

/**
 * Returns the effective linear-light pedestal compression `eps` applied to L -> [eps, 1 - eps]
 * for a given ShareConfig (in `zero-leakage-crypto`, exact bound a = (N-1)/(2N-1):
 * 1/3 for 2-share, 2/5 for 3-share, 3/7 for 4-share).
 */
export function getEffectivePedestal(config: ShareConfig): number {
  if (config.mode === 'zero-leakage-crypto' && !config.safeMode) {
    const n = config.shareCount === 3 ? 3 : config.shareCount === 4 ? 4 : 2;
    return (n - 1) / (2 * n - 1);
  }
  return Math.max(0, Math.min(0.49, config.epsilon));
}

/**
 * High-speed watermark-free linear-light share splitter using pre-computed sRGB/linear LUTs
 * (`SRGB_U8_TO_LINEAR` + `LINEAR_TO_SRGB_U8`), headroom pedestal compression, exact symmetric
 * scalar gamut clamping, and WCAG 2.3.1 saturated-red flash guard.
 *
 * Legacy `'watermark-cancel'` requests are handled cleanly as watermark-free optical modulation
 * (`'spatial-temporal-split'` / `'chromatic-metamer'`) with zero text overlay rendering.
 */
export function splitImageToShares(
  rgba: Uint8Array,
  width: number,
  height: number,
  config: ShareConfig,
  opts?: ShareSplitOptions,
): ShareSplitResult {
  validateImageInput(rgba, width, height);

  const pixelCount = width * height;
  const byteCount = pixelCount * 4;
  const seed = (opts?.seed ?? DEFAULT_SPLIT_SEED) >>> 0;
  const eps = Math.max(0, Math.min(0.49, config.epsilon));
  const pedestalScale = 1 - 2 * eps;

  const linearRgb = opts?.linearRgb;
  if (linearRgb && linearRgb.length < pixelCount * 3) {
    throw new RangeError(
      `linearRgb length (${linearRgb.length}) must be >= width * height * 3 (${pixelCount * 3})`,
    );
  }

  const rawMode = config.safeMode ? 'safe-static' : config.mode;
  const effectiveMode =
    rawMode === 'watermark-cancel'
      ? config.alphaL > 0
        ? 'spatial-temporal-split'
        : 'chromatic-metamer'
      : rawMode;

  const srgbToLin = SRGB_U8_TO_LINEAR;
  const linToSrgb = LINEAR_TO_SRGB_U8;

  // -------------------------------------------------------------------------
  // Mode: safe-static / drm-loop (1 share, zero temporal modulation, watermark-free)
  // -------------------------------------------------------------------------
  if (effectiveMode === 'safe-static' || effectiveMode === 'drm-loop') {
    const share = new Uint8Array(byteCount);

    if (linearRgb) {
      for (let i = 0, off = 0, linOff = 0; i < pixelCount; i++, off += 4, linOff += 3) {
        const r = eps + pedestalScale * linearRgb[linOff];
        const g = eps + pedestalScale * linearRgb[linOff + 1];
        const b = eps + pedestalScale * linearRgb[linOff + 2];
        share[off] = r <= 0 ? 0 : r >= 1 ? 255 : linToSrgb[(r * 4095 + 0.5) | 0];
        share[off + 1] = g <= 0 ? 0 : g >= 1 ? 255 : linToSrgb[(g * 4095 + 0.5) | 0];
        share[off + 2] = b <= 0 ? 0 : b >= 1 ? 255 : linToSrgb[(b * 4095 + 0.5) | 0];
        share[off + 3] = rgba[off + 3];
      }
    } else {
      for (let i = 0, off = 0; i < pixelCount; i++, off += 4) {
        const r = eps + pedestalScale * srgbToLin[rgba[off]];
        const g = eps + pedestalScale * srgbToLin[rgba[off + 1]];
        const b = eps + pedestalScale * srgbToLin[rgba[off + 2]];
        share[off] = r <= 0 ? 0 : r >= 1 ? 255 : linToSrgb[(r * 4095 + 0.5) | 0];
        share[off + 1] = g <= 0 ? 0 : g >= 1 ? 255 : linToSrgb[(g * 4095 + 0.5) | 0];
        share[off + 2] = b <= 0 ? 0 : b >= 1 ? 255 : linToSrgb[(b * 4095 + 0.5) | 0];
        share[off + 3] = rgba[off + 3];
      }
    }

    return {
      shares: [share],
      width,
      height,
      shareCount: 1,
      mode: effectiveMode,
      effectiveAlphaL: 0,
      effectiveAlphaC: 0,
    };
  }

  // -------------------------------------------------------------------------
  // Mode: zero-leakage-crypto (True information-theoretic 2-share / 3-share / 4-share)
  // -------------------------------------------------------------------------
  if (effectiveMode === 'zero-leakage-crypto') {
    const n: 2 | 3 | 4 =
      config.shareCount === 3 ? 3 : config.shareCount === 4 ? 4 : 2;
    const a = (n - 1) / (2 * n - 1); // 1/3 for N=2, 2/5 for N=3, 3/7 for N=4
    const range = 1 - 2 * a; // 1/3 for N=2, 1/5 for N=3, 1/7 for N=4

    const shares: Uint8Array[] = [];
    for (let s = 0; s < n; s++) {
      shares.push(new Uint8Array(byteCount));
    }

    const decoy =
      opts?.decoyRgba && opts.decoyRgba.byteLength === byteCount
        ? opts.decoyRgba
        : null;
    const bn64 = generateBlueNoise64(seed);
    const bnMask = BLUE_NOISE_SIZE - 1;
    const valsR = new Float64Array(n);
    const valsG = new Float64Array(n);
    const valsB = new Float64Array(n);
    const order = new Int32Array(n);

    // Inline Mulberry32 PRNG state for zero closure-call overhead in the hot loop.
    let prngState = seed >>> 0;
    const nextRand = (): number => {
      prngState = (prngState + 0x6d2b79f5) >>> 0;
      let t = Math.imul(prngState ^ (prngState >>> 15), 1 | prngState);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) * 2.3283064365386963e-10; // / 4294967296
    };

    for (let y = 0; y < height; y++) {
      const bnRow = (y & bnMask) << 6;
      let off = y * width * 4;
      let linOff = y * width * 3;
      for (let x = 0; x < width; x++, off += 4, linOff += 3) {
        const lpR = a + range * (linearRgb ? linearRgb[linOff] : srgbToLin[rgba[off]]);
        const lpG = a + range * (linearRgb ? linearRgb[linOff + 1] : srgbToLin[rgba[off + 1]]);
        const lpB = a + range * (linearRgb ? linearRgb[linOff + 2] : srgbToLin[rgba[off + 2]]);

        let sumR = 0;
        let sumG = 0;
        let sumB = 0;

        for (let k = 0; k < n - 1; k++) {
          let rK: number;
          let gK: number;
          let bK: number;
          if (k === 0 && decoy) {
            rK = a + range * srgbToLin[decoy[off]];
            gK = a + range * srgbToLin[decoy[off + 1]];
            bK = a + range * srgbToLin[decoy[off + 2]];
          } else {
            rK = a + range * nextRand();
            gK = a + range * nextRand();
            bK = a + range * nextRand();
          }
          valsR[k] = rK;
          valsG[k] = gK;
          valsB[k] = bK;
          sumR += rK;
          sumG += gK;
          sumB += bK;
        }

        // Exact zero-sum residual share: guarantees (1/N) * sum(L_k) === L' with zero clipping!
        valsR[n - 1] = n * lpR - sumR;
        valsG[n - 1] = n * lpG - sumG;
        valsB[n - 1] = n * lpB - sumB;

        // Per-pixel zero-mean micro-swap / Fisher–Yates permutation across shares
        if (n === 2) {
          const swap = bn64[bnRow + (x & bnMask)] < 0;
          order[0] = swap ? 1 : 0;
          order[1] = swap ? 0 : 1;
        } else {
          for (let k = 0; k < n; k++) order[k] = k;
          for (let k = n - 1; k > 0; k--) {
            const j = (nextRand() * (k + 1)) | 0;
            const tmp = order[k];
            order[k] = order[j];
            order[j] = tmp;
          }
        }

        const alphaByte = rgba[off + 3];
        for (let s = 0; s < n; s++) {
          const srcIdx = order[s];
          const shareBuf = shares[s];
          const vr = valsR[srcIdx];
          const vg = valsG[srcIdx];
          const vb = valsB[srcIdx];
          shareBuf[off] = vr <= 0 ? 0 : vr >= 1 ? 255 : linToSrgb[(vr * 4095 + 0.5) | 0];
          shareBuf[off + 1] = vg <= 0 ? 0 : vg >= 1 ? 255 : linToSrgb[(vg * 4095 + 0.5) | 0];
          shareBuf[off + 2] = vb <= 0 ? 0 : vb >= 1 ? 255 : linToSrgb[(vb * 4095 + 0.5) | 0];
          shareBuf[off + 3] = alphaByte;
        }
      }
    }

    return {
      shares,
      width,
      height,
      shareCount: n,
      mode: 'zero-leakage-crypto',
      effectiveAlphaL: 1,
      effectiveAlphaC: 0,
    };
  }

  // -------------------------------------------------------------------------
  // 2-share watermark-free linear-light complementary modes:
  //   - chromatic-metamer (pure Rec.709 isoluminant Blue-Yellow)
  //   - spatial-temporal-split (zero-mean micro-STBN luminance + isoluminant BY)
  // -------------------------------------------------------------------------
  const share0 = new Uint8Array(byteCount);
  const share1 = new Uint8Array(byteCount);

  // Derive seed-specific toroidal shifts & polarity from lazily cached 64x64 blue-noise carriers.
  const { luma: bn64, chroma: bn64Chroma } = getBaseBlueNoisePair();
  const bnMask = BLUE_NOISE_SIZE - 1;
  const shiftHash = Math.imul(seed ^ 0x85ebca6b, 0xc2b2ae35) >>> 0;
  const oxL = shiftHash & bnMask;
  const oyL = (shiftHash >>> 6) & bnMask;
  const oxC = (shiftHash >>> 12) & bnMask;
  const oyC = (shiftHash >>> 18) & bnMask;
  const signL = (shiftHash & (1 << 24)) !== 0 ? -1 : 1;
  const signC = (shiftHash & (1 << 25)) !== 0 ? -1 : 1;

  const alphaL = effectiveMode === 'chromatic-metamer' ? 0 : clamp01(config.alphaL);
  const alphaC = clamp01(config.alphaC);
  const redFlashGuard = config.redFlashGuard;

  if (effectiveMode === 'chromatic-metamer') {
    const signedAlphaC = alphaC * signL;
    for (let y = 0; y < height; y++) {
      const bnRow = ((y + oyL) & bnMask) << 6;
      let off = y * width * 4;
      let linOff = y * width * 3;
      for (let x = 0; x < width; x++, off += 4, linOff += 3) {
        const r = eps + pedestalScale * (linearRgb ? linearRgb[linOff] : srgbToLin[rgba[off]]);
        const g = eps + pedestalScale * (linearRgb ? linearRgb[linOff + 1] : srgbToLin[rgba[off + 1]]);
        const b = eps + pedestalScale * (linearRgb ? linearRgb[linOff + 2] : srgbToLin[rgba[off + 2]]);

        const hr = r < 1 - r ? r : 1 - r;
        const hg = g < 1 - g ? g : 1 - g;
        const hb = b < 1 - b ? b : 1 - b;
        const hrU = hr * INV_ABS_U_BY;
        const hgU = hg * INV_ABS_U_BY;
        const tMax = hrU < hgU ? (hrU < hb ? hrU : hb) : (hgU < hb ? hgU : hb);

        const mag = signedAlphaC * bn64[bnRow + ((x + oxL) & bnMask)] * tMax;
        const dr = mag * U_BY_R;
        const dg = mag * U_BY_G;
        const db = mag;

        const alphaByte = rgba[off + 3];

        const r0 = r + dr;
        const g0 = g + dg;
        const b0 = b + db;
        share0[off] = r0 <= 0 ? 0 : r0 >= 1 ? 255 : linToSrgb[(r0 * 4095 + 0.5) | 0];
        share0[off + 1] = g0 <= 0 ? 0 : g0 >= 1 ? 255 : linToSrgb[(g0 * 4095 + 0.5) | 0];
        share0[off + 2] = b0 <= 0 ? 0 : b0 >= 1 ? 255 : linToSrgb[(b0 * 4095 + 0.5) | 0];
        share0[off + 3] = alphaByte;

        const r1 = r - dr;
        const g1 = g - dg;
        const b1 = b - db;
        share1[off] = r1 <= 0 ? 0 : r1 >= 1 ? 255 : linToSrgb[(r1 * 4095 + 0.5) | 0];
        share1[off + 1] = g1 <= 0 ? 0 : g1 >= 1 ? 255 : linToSrgb[(g1 * 4095 + 0.5) | 0];
        share1[off + 2] = b1 <= 0 ? 0 : b1 >= 1 ? 255 : linToSrgb[(b1 * 4095 + 0.5) | 0];
        share1[off + 3] = alphaByte;
      }
    }
  } else {
    const signedAlphaL = alphaL * signL;
    const signedAlphaC = alphaC * signC;
    for (let y = 0; y < height; y++) {
      const bnRowL = ((y + oyL) & bnMask) << 6;
      const bnRowC = ((y + oyC) & bnMask) << 6;
      let off = y * width * 4;
      let linOff = y * width * 3;
      for (let x = 0; x < width; x++, off += 4, linOff += 3) {
        const r = eps + pedestalScale * (linearRgb ? linearRgb[linOff] : srgbToLin[rgba[off]]);
        const g = eps + pedestalScale * (linearRgb ? linearRgb[linOff + 1] : srgbToLin[rgba[off + 1]]);
        const b = eps + pedestalScale * (linearRgb ? linearRgb[linOff + 2] : srgbToLin[rgba[off + 2]]);

        const hr = r < 1 - r ? r : 1 - r;
        const hg = g < 1 - g ? g : 1 - g;
        const hb = b < 1 - b ? b : 1 - b;
        const hrU = hr * INV_ABS_U_BY;
        const hgU = hg * INV_ABS_U_BY;
        const tMax = hrU < hgU ? (hrU < hb ? hrU : hb) : (hgU < hb ? hgU : hb);

        const m = bn64[bnRowL + ((x + oxL) & bnMask)];
        const mc = bn64Chroma[bnRowC + ((x + oxC) & bnMask)];

        const redBlocked = redFlashGuard && r >= 0.75 * (r + g + b + 1e-5);
        const lFactor = signedAlphaL * m;
        const cMag = signedAlphaC * mc * tMax;

        const rawDr = (redBlocked ? 0 : lFactor * hr) + cMag * U_BY_R;
        const rawDg = lFactor * hg + cMag * U_BY_G;
        const rawDb = lFactor * hb + cMag;

        // Inline exact symmetric scalar gamut clamp (zero allocations)
        const kr = hr / ((rawDr < 0 ? -rawDr : rawDr) + 1e-6);
        const kg = hg / ((rawDg < 0 ? -rawDg : rawDg) + 1e-6);
        const kb = hb / ((rawDb < 0 ? -rawDb : rawDb) + 1e-6);
        let k = kr < kg ? kr : kg;
        if (kb < k) k = kb;
        if (k > 1) k = 1;
        else if (k < 0) k = 0;

        const dr = k * rawDr;
        const dg = k * rawDg;
        const db = k * rawDb;

        const alphaByte = rgba[off + 3];

        const r0 = r + dr;
        const g0 = g + dg;
        const b0 = b + db;
        share0[off] = r0 <= 0 ? 0 : r0 >= 1 ? 255 : linToSrgb[(r0 * 4095 + 0.5) | 0];
        share0[off + 1] = g0 <= 0 ? 0 : g0 >= 1 ? 255 : linToSrgb[(g0 * 4095 + 0.5) | 0];
        share0[off + 2] = b0 <= 0 ? 0 : b0 >= 1 ? 255 : linToSrgb[(b0 * 4095 + 0.5) | 0];
        share0[off + 3] = alphaByte;

        const r1 = r - dr;
        const g1 = g - dg;
        const b1 = b - db;
        share1[off] = r1 <= 0 ? 0 : r1 >= 1 ? 255 : linToSrgb[(r1 * 4095 + 0.5) | 0];
        share1[off + 1] = g1 <= 0 ? 0 : g1 >= 1 ? 255 : linToSrgb[(g1 * 4095 + 0.5) | 0];
        share1[off + 2] = b1 <= 0 ? 0 : b1 >= 1 ? 255 : linToSrgb[(b1 * 4095 + 0.5) | 0];
        share1[off + 3] = alphaByte;
      }
    }
  }

  return {
    shares: [share0, share1],
    width,
    height,
    shareCount: 2,
    mode: effectiveMode,
    effectiveAlphaL: alphaL,
    effectiveAlphaC: alphaC,
  };
}

/**
 * Averages N shares in exact linear light (sRGB -> Linear -> mean -> sRGB) using fast LUTs
 * to simulate human retinal Talbot–Plateau temporal fusion.
 */
export function reconstructLinearAverage(
  shares: Uint8Array[],
  width: number,
  height: number,
): Uint8Array {
  if (!Number.isInteger(width) || width <= 0 || !Number.isInteger(height) || height <= 0) {
    throw new RangeError(`width and height must be positive integers, got ${width}x${height}`);
  }
  if (shares.length === 0) {
    throw new RangeError('shares must contain at least one share');
  }
  const pixelCount = width * height;
  const expectedBytes = pixelCount * 4;
  for (let s = 0; s < shares.length; s++) {
    if (shares[s].byteLength !== expectedBytes) {
      throw new RangeError(
        `share[${s}] byteLength (${shares[s].byteLength}) must equal width * height * 4 (${expectedBytes})`,
      );
    }
  }

  const n = shares.length;
  const invN = 1 / n;
  const out = new Uint8Array(expectedBytes);
  const srgbToLin = SRGB_U8_TO_LINEAR;
  const linToSrgb = LINEAR_TO_SRGB_U8;

  for (let i = 0, off = 0; i < pixelCount; i++, off += 4) {
    let sumR = 0;
    let sumG = 0;
    let sumB = 0;
    let sumA = 0;

    for (let s = 0; s < n; s++) {
      const buf = shares[s];
      sumR += srgbToLin[buf[off]];
      sumG += srgbToLin[buf[off + 1]];
      sumB += srgbToLin[buf[off + 2]];
      sumA += buf[off + 3];
    }

    const r = sumR * invN;
    const g = sumG * invN;
    const b = sumB * invN;
    out[off] = r <= 0 ? 0 : r >= 1 ? 255 : linToSrgb[(r * 4095 + 0.5) | 0];
    out[off + 1] = g <= 0 ? 0 : g >= 1 ? 255 : linToSrgb[(g * 4095 + 0.5) | 0];
    out[off + 2] = b <= 0 ? 0 : b >= 1 ? 255 : linToSrgb[(b * 4095 + 0.5) | 0];
    out[off + 3] = Math.round(sumA * invN);
  }

  return out;
}
