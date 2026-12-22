import { describe, expect, it } from 'vitest';
import type { ShareConfig } from '@phantomframe/shared';
import {
  detectForensicWatermarkScore,
  embedForensicWatermark,
  reconstructLinearAverage,
  renderWatermarkMask,
  splitImageToShares,
  watermarkMaskToRgba,
} from '../src/index.js';

function createSyntheticImage(width: number, height: number): Uint8Array {
  const rgba = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const off = (y * width + x) * 4;
      const u = x / Math.max(1, width - 1);
      const v = y / Math.max(1, height - 1);
      // Mix of smooth gradients, sinusoidal texture, and a high-contrast central rectangle.
      const inBox = x > width * 0.35 && x < width * 0.65 && y > height * 0.35 && y < height * 0.65;
      const r = inBox ? 220 : Math.round((0.15 + 0.7 * u + 0.1 * Math.sin(x * 0.25)) * 255);
      const g = inBox ? 70 : Math.round((0.15 + 0.65 * v + 0.1 * Math.cos(y * 0.2)) * 255);
      const b = inBox ? 160 : Math.round((0.2 + 0.55 * (1 - u * v)) * 255);
      rgba[off] = Math.max(0, Math.min(255, r));
      rgba[off + 1] = Math.max(0, Math.min(255, g));
      rgba[off + 2] = Math.max(0, Math.min(255, b));
      rgba[off + 3] = 255;
    }
  }
  return rgba;
}

describe('@phantomframe/perception watermark', () => {
  it('renders a crisp tiled diagonal 5x7 bitmap mask without DOM dependencies', () => {
    const w = 160;
    const h = 120;
    const mask = renderWatermarkMask(w, h, 'DO NOT SCREENSHOT', {
      angleDeg: -28,
      scale: 2,
    });
    expect(mask.length).toBe(w * h);

    let ones = 0;
    const quadrantHits = [0, 0, 0, 0];
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const v = mask[y * w + x];
        expect(v === 0 || v === 1).toBe(true);
        if (v > 0) {
          ones++;
          const q = (y >= h / 2 ? 2 : 0) + (x >= w / 2 ? 1 : 0);
          quadrantHits[q]++;
        }
      }
    }

    // Should have meaningful coverage across all 4 quadrants without flooding the image.
    expect(ones).toBeGreaterThan(200);
    expect(ones).toBeLessThan(w * h * 0.5);
    for (const qHits of quadrantHits) {
      expect(qHits).toBeGreaterThan(20);
    }

    // Empty text produces an empty mask.
    const empty = renderWatermarkMask(w, h, '   ');
    expect(empty.every((v) => v === 0)).toBe(true);

    // Different text produces a distinct mask.
    const other = renderWatermarkMask(w, h, 'SESSION-9999', { angleDeg: -28, scale: 2 });
    let diffs = 0;
    for (let i = 0; i < mask.length; i++) {
      if (mask[i] !== other[i]) diffs++;
    }
    expect(diffs).toBeGreaterThan(100);
  });

  it('packs watermark mask cleanly into RGBA8 for WebGL texture upload', () => {
    const mask = new Float32Array([0, 0.5, 1, 0.25]);
    const rgba = watermarkMaskToRgba(mask, 2, 2);
    expect(rgba.byteLength).toBe(16);
    expect(Array.from(rgba)).toEqual([
      0, 0, 0, 255,
      128, 128, 128, 255,
      255, 255, 255, 255,
      64, 64, 64, 255,
    ]);
  });

  it('embeds invisible forensic watermark detectable both directly and after share averaging', () => {
    const w = 128;
    const h = 128;
    const src = createSyntheticImage(w, h);
    const sessionId = 'sess-forensic-alpha-2026';
    const wrongSessionA = 'sess-forensic-beta-2026';
    const wrongSessionB = 'sess-unrelated-user-999';

    const marked = embedForensicWatermark(src, w, h, sessionId, 0.016);
    expect(marked.byteLength).toBe(src.byteLength);

    // Visual imperceptibility check: mean absolute sRGB channel error should be very small.
    let absDiffSum = 0;
    for (let i = 0; i < src.length; i += 4) {
      absDiffSum += Math.abs(marked[i] - src[i]);
      absDiffSum += Math.abs(marked[i + 1] - src[i + 1]);
      absDiffSum += Math.abs(marked[i + 2] - src[i + 2]);
      expect(marked[i + 3]).toBe(src[i + 3]);
    }
    const maeSrgb = absDiffSum / (w * h * 3);
    expect(maeSrgb).toBeLessThan(6.5);

    // Direct detection on watermarked image.
    const directTrue = detectForensicWatermarkScore(marked, w, h, sessionId);
    const directWrongA = detectForensicWatermarkScore(marked, w, h, wrongSessionA);
    const directWrongB = detectForensicWatermarkScore(marked, w, h, wrongSessionB);
    expect(directTrue).toBeGreaterThan(0.45);
    expect(Math.abs(directWrongA)).toBeLessThan(0.08);
    expect(Math.abs(directWrongB)).toBeLessThan(0.08);

    // Must survive temporal share splitting + multi-frame linear averaging across all temporal modes!
    const configs: ShareConfig[] = [
      {
        mode: 'chromatic-metamer',
        shareCount: 2,
        alphaL: 0,
        alphaC: 0.85,
        epsilon: 0.06,
        tileGrid: { cols: 4, rows: 4 },
        safeMode: false,
        redFlashGuard: true,
      },
      {
        mode: 'spatial-temporal-split',
        shareCount: 2,
        alphaL: 0.85,
        alphaC: 0.85,
        epsilon: 0.06,
        tileGrid: { cols: 4, rows: 4 },
        safeMode: false,
        redFlashGuard: true,
      },
      {
        mode: 'watermark-cancel',
        shareCount: 2,
        alphaL: 0.6,
        alphaC: 0.85,
        epsilon: 0.06,
        tileGrid: { cols: 4, rows: 4 },
        watermarkText: 'TRACE ME',
        safeMode: false,
        redFlashGuard: true,
      },
      {
        mode: 'zero-leakage-crypto',
        shareCount: 2,
        alphaL: 1.0,
        alphaC: 0,
        epsilon: 0.06,
        tileGrid: { cols: 4, rows: 4 },
        safeMode: false,
        redFlashGuard: true,
      },
    ];

    for (const cfg of configs) {
      const split = splitImageToShares(marked, w, h, cfg, { seed: 4242 });
      const averaged = reconstructLinearAverage(split.shares, w, h);

      const trueScore = detectForensicWatermarkScore(averaged, w, h, sessionId);
      const wrongScore = detectForensicWatermarkScore(averaged, w, h, wrongSessionA);
      expect(trueScore).toBeGreaterThan(0.25);
      expect(trueScore).toBeGreaterThan(Math.abs(wrongScore) + 0.18);
    }
  });
});
