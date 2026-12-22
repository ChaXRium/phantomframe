import {
  ShareConfig,
  ShareSplitResult,
  U_BY,
  applyPedestal,
  computeTMaxBY,
  createPrng,
  isSaturatedRed,
  symmetricGamutClamp,
  toLinear,
  toSrgb,
} from '@phantomframe/shared';
import { BLUE_NOISE_SIZE, generateBlueNoise64 } from './blue-noise.js';
import { renderWatermarkMask } from './watermark.js';

export interface ShareSplitOptions {
  seed?: number;
  watermarkMask?: Float32Array;
  decoyRgba?: Uint8Array;
}

const DEFAULT_SPLIT_SEED = 0x5046_5348; // 'PFSH'
const DEFAULT_WATERMARK_TEXT = 'PHANTOMFRAME PROTECTED';

const SRGB_TO_LINEAR_U8 = new Float32Array(256);
for (let i = 0; i < 256; i++) {
  SRGB_TO_LINEAR_U8[i] = toLinear(i / 255);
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
 * Encodes a linear-light value in [0, 1] into 8-bit sRGB with 1-LSB triangular
 * probability density function (TPDF) dithering to prevent shadow/midtone banding.
 */
function encodeLinearSrgbDithered(lin: number, rand: () => number): number {
  const srgb = toSrgb(clamp01(lin));
  const dither = (rand() - rand()) * (0.5 / 255);
  return Math.max(0, Math.min(255, Math.round(clamp01(srgb + dither) * 255)));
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
 * Splits an RGBA8 image into temporal visual-cryptography shares in exact linear light
 * using sRGB EOTF, headroom pedestal compression, exact symmetric scalar gamut clamping,
 * WCAG 2.3.1 saturated-red flash guard, and 1-LSB triangular dithering.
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
  const rand = createPrng(seed);
  const eps = Math.max(0, Math.min(0.49, config.epsilon));

  const effectiveMode = config.safeMode ? 'safe-static' : config.mode;

  // Resolve optional watermark mask for modes that use or compose with it.
  let wmMask: Float32Array | null = null;
  if (opts?.watermarkMask) {
    if (opts.watermarkMask.length < pixelCount) {
      throw new RangeError(
        `watermarkMask length (${opts.watermarkMask.length}) must be >= width * height (${pixelCount})`,
      );
    }
    wmMask = opts.watermarkMask;
  } else if (config.watermarkText && config.watermarkText.trim().length > 0) {
    wmMask = renderWatermarkMask(width, height, config.watermarkText);
  } else if (effectiveMode === 'watermark-cancel') {
    wmMask = renderWatermarkMask(width, height, DEFAULT_WATERMARK_TEXT);
  }

  // -------------------------------------------------------------------------
  // Mode: safe-static / drm-loop (1 share, zero temporal modulation)
  // -------------------------------------------------------------------------
  if (effectiveMode === 'safe-static' || effectiveMode === 'drm-loop') {
    const share = new Uint8Array(byteCount);
    const wmStrength = Math.max(0, Math.min(0.15, config.watermarkStrength ?? 0.04));

    for (let i = 0; i < pixelCount; i++) {
      const off = i * 4;
      let r = applyPedestal(SRGB_TO_LINEAR_U8[rgba[off]], eps);
      let g = applyPedestal(SRGB_TO_LINEAR_U8[rgba[off + 1]], eps);
      let b = applyPedestal(SRGB_TO_LINEAR_U8[rgba[off + 2]], eps);

      if (wmMask && wmMask[i] > 0 && wmStrength > 0) {
        const w = clamp01(wmMask[i]) * wmStrength;
        const shift = r + g + b > 1.5 ? -w : w;
        r = clamp01(r + shift);
        g = clamp01(g + shift);
        b = clamp01(b + shift);
      }

      share[off] = encodeLinearSrgbDithered(r, rand);
      share[off + 1] = encodeLinearSrgbDithered(g, rand);
      share[off + 2] = encodeLinearSrgbDithered(b, rand);
      share[off + 3] = rgba[off + 3];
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

    for (let y = 0; y < height; y++) {
      const bnRow = (y & bnMask) * BLUE_NOISE_SIZE;
      for (let x = 0; x < width; x++) {
        const idx = y * width + x;
        const off = idx * 4;

        const lpR = a + range * SRGB_TO_LINEAR_U8[rgba[off]];
        const lpG = a + range * SRGB_TO_LINEAR_U8[rgba[off + 1]];
        const lpB = a + range * SRGB_TO_LINEAR_U8[rgba[off + 2]];

        let sumR = 0;
        let sumG = 0;
        let sumB = 0;

        for (let k = 0; k < n - 1; k++) {
          let rK: number;
          let gK: number;
          let bK: number;
          if (k === 0 && decoy) {
            rK = a + range * SRGB_TO_LINEAR_U8[decoy[off]];
            gK = a + range * SRGB_TO_LINEAR_U8[decoy[off + 1]];
            bK = a + range * SRGB_TO_LINEAR_U8[decoy[off + 2]];
          } else {
            rK = a + range * rand();
            gK = a + range * rand();
            bK = a + range * rand();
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
            const j = Math.floor(rand() * (k + 1));
            const tmp = order[k];
            order[k] = order[j];
            order[j] = tmp;
          }
        }

        const alphaByte = rgba[off + 3];
        for (let s = 0; s < n; s++) {
          const srcIdx = order[s];
          const shareBuf = shares[s];
          shareBuf[off] = encodeLinearSrgbDithered(valsR[srcIdx], rand);
          shareBuf[off + 1] = encodeLinearSrgbDithered(valsG[srcIdx], rand);
          shareBuf[off + 2] = encodeLinearSrgbDithered(valsB[srcIdx], rand);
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
  // 2-share linear-light complementary modes:
  //   - chromatic-metamer
  //   - spatial-temporal-split
  //   - watermark-cancel
  // -------------------------------------------------------------------------
  const share0 = new Uint8Array(byteCount);
  const share1 = new Uint8Array(byteCount);
  const bn64 = generateBlueNoise64(seed);
  const bn64Chroma = generateBlueNoise64((seed ^ 0x9e3779b9) >>> 0);
  const bnMask = BLUE_NOISE_SIZE - 1;

  const alphaL =
    effectiveMode === 'chromatic-metamer' ? 0 : clamp01(config.alphaL);
  const alphaC = clamp01(config.alphaC);
  const wmStrength = clamp01(config.watermarkStrength ?? 1.0);

  for (let y = 0; y < height; y++) {
    const bnRow = (y & bnMask) * BLUE_NOISE_SIZE;
    for (let x = 0; x < width; x++) {
      const idx = y * width + x;
      const off = idx * 4;

      const r = applyPedestal(SRGB_TO_LINEAR_U8[rgba[off]], eps);
      const g = applyPedestal(SRGB_TO_LINEAR_U8[rgba[off + 1]], eps);
      const b = applyPedestal(SRGB_TO_LINEAR_U8[rgba[off + 2]], eps);

      const m = bn64[bnRow + (x & bnMask)];
      const mc = bn64Chroma[bnRow + (x & bnMask)];
      const w = wmMask ? clamp01(wmMask[idx]) * wmStrength : 0;

      let dr = 0;
      let dg = 0;
      let db = 0;

      if (effectiveMode === 'chromatic-metamer') {
        // Pure Rec.709 isoluminant Blue-Yellow modulation (zero ΔY).
        // Composable with optional watermark mask along the same isoluminant axis.
        const mEff = w > 0 ? Math.max(-1, Math.min(1, m * (1 - w) + w)) : m;
        [dr, dg, db] = computeChromaticMetamerDelta(r, g, b, alphaC, mEff);
      } else if (effectiveMode === 'watermark-cancel') {
        // Positive/negative micro-hatched temporal watermark directly baked into shares.
        if (w > 0) {
          const carrier = m >= 0 ? 1 : -1;
          const hr = Math.min(r, 1 - r);
          const hg = Math.min(g, 1 - g);
          const hb = Math.min(b, 1 - b);
          const tMax = computeTMaxBY(r, g, b);
          const redBlocked = config.redFlashGuard && isSaturatedRed(r, g, b);

          const rawDr =
            w * (alphaL * carrier * hr * (redBlocked ? 0 : 1) + alphaC * tMax * U_BY[0]);
          const rawDg = w * (alphaL * carrier * hg + alphaC * tMax * U_BY[1]);
          const rawDb = w * (alphaL * carrier * hb + alphaC * tMax * U_BY[2]);
          [dr, dg, db] = symmetricGamutClamp(r, g, b, rawDr, rawDg, rawDb);
        }
      } else {
        // spatial-temporal-split: Zero-local-mean micro-STBN luminance + isoluminant BY
        // + optional composable temporal watermark cancellation.
        const hr = Math.min(r, 1 - r);
        const hg = Math.min(g, 1 - g);
        const hb = Math.min(b, 1 - b);
        const tMax = computeTMaxBY(r, g, b);
        const redBlocked = config.redFlashGuard && isSaturatedRed(r, g, b);

        const dLr = redBlocked ? 0 : alphaL * hr * m;
        const dLg = alphaL * hg * m;
        const dLb = alphaL * hb * m;

        const cMag = alphaC * mc * tMax;
        const dCr = cMag * U_BY[0];
        const dCg = cMag * U_BY[1];
        const dCb = cMag * U_BY[2];

        let rawDr = dLr + dCr;
        let rawDg = dLg + dCg;
        let rawDb = dLb + dCb;

        if (w > 0) {
          const carrier = m >= 0 ? 1 : -1;
          const dWr =
            w * (alphaL * carrier * hr * (redBlocked ? 0 : 1) + alphaC * tMax * U_BY[0]);
          const dWg = w * (alphaL * carrier * hg + alphaC * tMax * U_BY[1]);
          const dWb = w * (alphaL * carrier * hb + alphaC * tMax * U_BY[2]);
          rawDr = (1 - w) * rawDr + dWr;
          rawDg = (1 - w) * rawDg + dWg;
          rawDb = (1 - w) * rawDb + dWb;
        }

        [dr, dg, db] = symmetricGamutClamp(r, g, b, rawDr, rawDg, rawDb);
      }

      const alphaByte = rgba[off + 3];
      share0[off] = encodeLinearSrgbDithered(r + dr, rand);
      share0[off + 1] = encodeLinearSrgbDithered(g + dg, rand);
      share0[off + 2] = encodeLinearSrgbDithered(b + db, rand);
      share0[off + 3] = alphaByte;

      share1[off] = encodeLinearSrgbDithered(r - dr, rand);
      share1[off + 1] = encodeLinearSrgbDithered(g - dg, rand);
      share1[off + 2] = encodeLinearSrgbDithered(b - db, rand);
      share1[off + 3] = alphaByte;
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
 * Averages N shares in exact linear light (sRGB -> Linear -> mean -> sRGB) to simulate
 * human retinal Talbot–Plateau temporal fusion.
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

  for (let i = 0; i < pixelCount; i++) {
    const off = i * 4;
    let sumR = 0;
    let sumG = 0;
    let sumB = 0;
    let sumA = 0;

    for (let s = 0; s < n; s++) {
      const buf = shares[s];
      sumR += SRGB_TO_LINEAR_U8[buf[off]];
      sumG += SRGB_TO_LINEAR_U8[buf[off + 1]];
      sumB += SRGB_TO_LINEAR_U8[buf[off + 2]];
      sumA += buf[off + 3];
    }

    out[off] = Math.round(toSrgb(sumR * invN) * 255);
    out[off + 1] = Math.round(toSrgb(sumG * invN) * 255);
    out[off + 2] = Math.round(toSrgb(sumB * invN) * 255);
    out[off + 3] = Math.round(sumA * invN);
  }

  return out;
}
