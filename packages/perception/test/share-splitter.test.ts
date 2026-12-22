import { describe, expect, it } from 'vitest';
import {
  REC709_LUMA,
  ShareConfig,
  applyPedestal,
  toLinear,
} from '@phantomframe/shared';
import {
  computeChromaticMetamerDelta,
  generateBlueNoise64,
  getEffectivePedestal,
  reconstructLinearAverage,
  renderWatermarkMask,
  splitImageToShares,
} from '../src/index.js';

function createTestPattern(width: number, height: number): Uint8Array {
  const rgba = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const off = (y * width + x) * 4;
      const u = x / Math.max(1, width - 1);
      const v = y / Math.max(1, height - 1);
      rgba[off] = Math.round(u * 255);
      rgba[off + 1] = Math.round(v * 255);
      rgba[off + 2] = Math.round((0.5 + 0.5 * Math.sin((u + v) * Math.PI * 2)) * 255);
      rgba[off + 3] = 255;
    }
  }
  return rgba;
}

function buildPedestalTargetLinear(
  src: Uint8Array,
  eps: number,
): Float64Array {
  const pixelCount = src.byteLength / 4;
  const target = new Float64Array(pixelCount * 3);
  for (let i = 0; i < pixelCount; i++) {
    const off = i * 4;
    const tOff = i * 3;
    target[tOff] = applyPedestal(toLinear(src[off] / 255), eps);
    target[tOff + 1] = applyPedestal(toLinear(src[off + 1] / 255), eps);
    target[tOff + 2] = applyPedestal(toLinear(src[off + 2] / 255), eps);
  }
  return target;
}

function computeLinearMetrics(
  rgba: Uint8Array,
  targetLinear: Float64Array,
): { mae: number; mse: number; psnr: number } {
  const pixelCount = rgba.byteLength / 4;
  let absSum = 0;
  let sqSum = 0;
  for (let i = 0; i < pixelCount; i++) {
    const off = i * 4;
    const tOff = i * 3;
    for (let c = 0; c < 3; c++) {
      const lin = toLinear(rgba[off + c] / 255);
      const err = lin - targetLinear[tOff + c];
      absSum += Math.abs(err);
      sqSum += err * err;
    }
  }
  const n = pixelCount * 3;
  const mae = absSum / n;
  const mse = sqSum / n;
  const psnr = mse <= 1e-12 ? 99 : 10 * Math.log10(1 / mse);
  return { mae, mse, psnr };
}

function makeBaseConfig(overrides: Partial<ShareConfig> = {}): ShareConfig {
  return {
    mode: 'spatial-temporal-split',
    shareCount: 2,
    alphaL: 0.85,
    alphaC: 0.85,
    epsilon: 0.08,
    tileGrid: { cols: 4, rows: 4 },
    safeMode: false,
    redFlashGuard: true,
    ...overrides,
  };
}

describe('@phantomframe/perception share-splitter', () => {
  it('reconstructs pedestal target L\' with near-zero MAE across all modes (zero ghosting)', () => {
    const w = 64;
    const h = 64;
    const src = createTestPattern(w, h);
    const decoy = createTestPattern(w, h).reverse(); // inverted pattern as decoy
    for (let i = 3; i < decoy.length; i += 4) decoy[i] = 255;

    const modes: Array<{ name: string; cfg: ShareConfig; decoyRgba?: Uint8Array }> = [
      {
        name: 'chromatic-metamer',
        cfg: makeBaseConfig({ mode: 'chromatic-metamer', alphaL: 0, alphaC: 0.95 }),
      },
      {
        name: 'spatial-temporal-split',
        cfg: makeBaseConfig({ mode: 'spatial-temporal-split', alphaL: 0.9, alphaC: 0.85 }),
      },
      {
        name: 'watermark-cancel',
        cfg: makeBaseConfig({
          mode: 'watermark-cancel',
          alphaL: 0.8,
          alphaC: 0.85,
          watermarkText: 'CONFIDENTIAL',
        }),
      },
      {
        name: 'zero-leakage-crypto-2share',
        cfg: makeBaseConfig({ mode: 'zero-leakage-crypto', shareCount: 2, alphaL: 1, alphaC: 0 }),
      },
      {
        name: 'zero-leakage-crypto-2share-decoy',
        cfg: makeBaseConfig({ mode: 'zero-leakage-crypto', shareCount: 2, alphaL: 1, alphaC: 0 }),
        decoyRgba: decoy,
      },
      {
        name: 'zero-leakage-crypto-3share',
        cfg: makeBaseConfig({ mode: 'zero-leakage-crypto', shareCount: 3, alphaL: 1, alphaC: 0 }),
      },
      {
        name: 'safe-static',
        cfg: makeBaseConfig({ mode: 'safe-static', safeMode: true }),
      },
    ];

    for (const { cfg, decoyRgba } of modes) {
      const result = splitImageToShares(src, w, h, cfg, { seed: 2026, decoyRgba });
      const expectedShares =
        cfg.mode === 'safe-static' ? 1 : cfg.mode === 'zero-leakage-crypto' ? cfg.shareCount : 2;
      expect(result.shares.length).toBe(expectedShares);
      expect(result.shareCount).toBe(expectedShares);

      const eps = getEffectivePedestal(cfg);
      const targetLinear = buildPedestalTargetLinear(src, eps);
      const reconstructed = reconstructLinearAverage(result.shares, w, h);
      const reconMetrics = computeLinearMetrics(reconstructed, targetLinear);

      // Exact symmetric gamut clamp guarantees zero ghosting; error is solely <= 1-LSB 8-bit quantization.
      expect(reconMetrics.mae).toBeLessThan(0.004);
      expect(reconMetrics.psnr).toBeGreaterThan(45);

      // Every temporal protection mode must significantly degrade any single share!
      if (cfg.mode !== 'safe-static') {
        const singleMetrics = computeLinearMetrics(result.shares[0], targetLinear);
        expect(singleMetrics.mse).toBeGreaterThan(reconMetrics.mse * 25);
        expect(singleMetrics.psnr).toBeLessThan(28);
      }
    }
  });

  it('guarantees strict Rec.709 isoluminance (|ΔY| < 1e-4 per pixel) in chromatic-metamer', () => {
    // 1. Exact linear-light delta check across the full RGB cube.
    const steps = [0.06, 0.2, 0.4, 0.5, 0.7, 0.94];
    const carriers = [-1, -0.5, 0, 0.5, 1];
    for (const r of steps) {
      for (const g of steps) {
        for (const b of steps) {
          for (const c of carriers) {
            const [dr, dg, db] = computeChromaticMetamerDelta(r, g, b, 1.0, c);
            const deltaY =
              REC709_LUMA[0] * dr + REC709_LUMA[1] * dg + REC709_LUMA[2] * db;
            expect(Math.abs(deltaY)).toBeLessThan(1e-4);

            // Both shares remain strictly in [0, 1]^3.
            expect(r + dr).toBeGreaterThanOrEqual(-1e-9);
            expect(r - dr).toBeGreaterThanOrEqual(-1e-9);
            expect(g + dg).toBeGreaterThanOrEqual(-1e-9);
            expect(g - dg).toBeGreaterThanOrEqual(-1e-9);
            expect(b + db).toBeGreaterThanOrEqual(-1e-9);
            expect(b - db).toBeGreaterThanOrEqual(-1e-9);
            expect(r + dr).toBeLessThanOrEqual(1 + 1e-9);
            expect(b + db).toBeLessThanOrEqual(1 + 1e-9);
          }
        }
      }
    }

    // 2. End-to-end 8-bit share split: strong B-channel shift with near-zero macro ΔY.
    const w = 64;
    const h = 64;
    const src = createTestPattern(w, h);
    const result = splitImageToShares(
      src,
      w,
      h,
      makeBaseConfig({ mode: 'chromatic-metamer', alphaL: 0.9, alphaC: 0.95 }),
      { seed: 77 },
    );
    expect(result.effectiveAlphaL).toBe(0);

    const [s0, s1] = result.shares;
    let sumDeltaY = 0;
    let sumAbsDeltaB = 0;
    const pixels = w * h;
    for (let i = 0; i < pixels; i++) {
      const off = i * 4;
      const y0 =
        REC709_LUMA[0] * toLinear(s0[off] / 255) +
        REC709_LUMA[1] * toLinear(s0[off + 1] / 255) +
        REC709_LUMA[2] * toLinear(s0[off + 2] / 255);
      const y1 =
        REC709_LUMA[0] * toLinear(s1[off] / 255) +
        REC709_LUMA[1] * toLinear(s1[off + 1] / 255) +
        REC709_LUMA[2] * toLinear(s1[off + 2] / 255);
      sumDeltaY += y0 - y1;
      sumAbsDeltaB += Math.abs(toLinear(s0[off + 2] / 255) - toLinear(s1[off + 2] / 255));
    }
    expect(Math.abs(sumDeltaY / pixels)).toBeLessThan(1e-3);
    expect(sumAbsDeltaB / pixels).toBeGreaterThan(0.15);
  });

  it('reveals high-contrast watermark in single share while cancelling cleanly in linear average', () => {
    const w = 128;
    const h = 96;
    const src = createTestPattern(w, h);
    const wmMask = renderWatermarkMask(w, h, 'DO NOT LEAK', { scale: 2, angleDeg: -25 });
    const cfg = makeBaseConfig({
      mode: 'watermark-cancel',
      alphaL: 0.85,
      alphaC: 0.85,
      epsilon: 0.08,
    });

    const result = splitImageToShares(src, w, h, cfg, { seed: 314, watermarkMask: wmMask });
    const [s0, s1] = result.shares;
    const avg = reconstructLinearAverage(result.shares, w, h);
    const targetLinear = buildPedestalTargetLinear(src, cfg.epsilon);

    let wmSingleErrSum = 0;
    let wmAvgErrSum = 0;
    let bgSingleErrSum = 0;
    let wmCount = 0;
    let bgCount = 0;

    for (let i = 0; i < w * h; i++) {
      const off = i * 4;
      const tOff = i * 3;
      const s0Diff =
        (Math.abs(toLinear(s0[off] / 255) - targetLinear[tOff]) +
          Math.abs(toLinear(s0[off + 1] / 255) - targetLinear[tOff + 1]) +
          Math.abs(toLinear(s0[off + 2] / 255) - targetLinear[tOff + 2])) /
        3;
      const avgDiff =
        (Math.abs(toLinear(avg[off] / 255) - targetLinear[tOff]) +
          Math.abs(toLinear(avg[off + 1] / 255) - targetLinear[tOff + 1]) +
          Math.abs(toLinear(avg[off + 2] / 255) - targetLinear[tOff + 2])) /
        3;

      // Also verify s0 and s1 are visibly different on watermark pixels.
      if (wmMask[i] > 0.5) {
        wmSingleErrSum += s0Diff;
        wmAvgErrSum += avgDiff;
        wmCount++;
      } else {
        bgSingleErrSum += s0Diff;
        bgCount++;
      }
    }

    expect(wmCount).toBeGreaterThan(100);
    expect(bgCount).toBeGreaterThan(100);
    // Single share reveals strong watermark contrast inside glyph strokes vs clean background.
    expect(wmSingleErrSum / wmCount).toBeGreaterThan(0.1);
    expect(bgSingleErrSum / bgCount).toBeLessThan(0.005);
    // Averaged shares cancel the watermark completely.
    expect(wmAvgErrSum / wmCount).toBeLessThan(0.004);

    // Ensure s0 and s1 differ strongly on watermark pixels.
    let shareDiffOnWm = 0;
    for (let i = 0; i < w * h; i++) {
      if (wmMask[i] > 0.5) {
        const off = i * 4;
        shareDiffOnWm += Math.abs(s0[off + 2] - s1[off + 2]);
      }
    }
    expect(shareDiffOnWm / wmCount).toBeGreaterThan(40);
  });

  it('suppresses R-channel luminance flash on saturated red pixels when redFlashGuard is enabled', () => {
    const w = 32;
    const h = 32;
    const redImg = new Uint8Array(w * h * 4);
    for (let i = 0; i < w * h; i++) {
      const off = i * 4;
      redImg[off] = 240;
      redImg[off + 1] = 10;
      redImg[off + 2] = 10;
      redImg[off + 3] = 255;
    }

    const guarded = splitImageToShares(
      redImg,
      w,
      h,
      makeBaseConfig({
        mode: 'spatial-temporal-split',
        alphaL: 0.9,
        alphaC: 0,
        epsilon: 0.06,
        redFlashGuard: true,
      }),
      { seed: 55 },
    );

    const unguarded = splitImageToShares(
      redImg,
      w,
      h,
      makeBaseConfig({
        mode: 'spatial-temporal-split',
        alphaL: 0.9,
        alphaC: 0,
        epsilon: 0.06,
        redFlashGuard: false,
      }),
      { seed: 55 },
    );

    let guardedRedDiff = 0;
    let unguardedRedDiff = 0;
    for (let i = 0; i < w * h; i++) {
      const off = i * 4;
      guardedRedDiff += Math.abs(guarded.shares[0][off] - guarded.shares[1][off]);
      unguardedRedDiff += Math.abs(unguarded.shares[0][off] - unguarded.shares[1][off]);
    }
    expect(guardedRedDiff / (w * h)).toBeLessThan(1.5);
    expect(unguardedRedDiff / (w * h)).toBeGreaterThan(10);
  });

  it('produces zero-leakage-crypto shares with zero mutual information on R0 pixels and symmetric single-share degradation', () => {
    const w = 64;
    const h = 64;
    const src = createTestPattern(w, h);
    const seed = 9876;
    const cfg = makeBaseConfig({
      mode: 'zero-leakage-crypto',
      shareCount: 2,
      alphaL: 1,
      alphaC: 0,
    });
    const result = splitImageToShares(src, w, h, cfg, { seed });
    const target = buildPedestalTargetLinear(src, getEffectivePedestal(cfg));
    const recon = reconstructLinearAverage(result.shares, w, h);

    const pearsonCorr = (xs: number[], ys: number[]): number => {
      const m = xs.length;
      let mx = 0;
      let my = 0;
      for (let i = 0; i < m; i++) {
        mx += xs[i];
        my += ys[i];
      }
      mx /= m;
      my /= m;
      let num = 0;
      let dx2 = 0;
      let dy2 = 0;
      for (let i = 0; i < m; i++) {
        const dx = xs[i] - mx;
        const dy = ys[i] - my;
        num += dx * dy;
        dx2 += dx * dx;
        dy2 += dy * dy;
      }
      return num / Math.sqrt(dx2 * dy2);
    };

    // 1. On the unswapped R0 pixels (where share0 holds uniform R0 in [1/3, 2/3]),
    //    correlation with target L' must be ~0 (proving I(L; R0) = 0).
    //    We identify R0 pixels cleanly by checking the exact blue-noise swap mask for the same seed.
    const bn64 = generateBlueNoise64(seed);
    const r0ShareVals: number[] = [];
    const r0TargetVals: number[] = [];
    const fullS0Vals: number[] = [];
    const fullS1Vals: number[] = [];
    const fullReconVals: number[] = [];
    const fullTargetVals: number[] = [];

    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const idx = y * w + x;
        const off = idx * 4;
        const s0g = toLinear(result.shares[0][off + 1] / 255);
        const s1g = toLinear(result.shares[1][off + 1] / 255);
        const rg = toLinear(recon[off + 1] / 255);
        const tg = target[idx * 3 + 1];

        fullS0Vals.push(s0g);
        fullS1Vals.push(s1g);
        fullReconVals.push(rg);
        fullTargetVals.push(tg);

        if (bn64[(y & 63) * 64 + (x & 63)] >= 0) {
          r0ShareVals.push(s0g);
          r0TargetVals.push(tg);
        }
      }
    }

    // Zero-leakage subset correlation ~ 0.
    expect(Math.abs(pearsonCorr(r0ShareVals, r0TargetVals))).toBeLessThan(0.08);
    // Symmetric micro-swap balances both shares (theoretical 1/sqrt(3) ≈ 0.577 on uniform gradient).
    expect(Math.abs(pearsonCorr(fullS0Vals, fullTargetVals))).toBeLessThan(0.65);
    expect(Math.abs(pearsonCorr(fullS1Vals, fullTargetVals))).toBeLessThan(0.65);
    // Reconstructed linear average recovers target near-perfectly (> 0.999 correlation).
    expect(pearsonCorr(fullReconVals, fullTargetVals)).toBeGreaterThan(0.999);
  });
});
