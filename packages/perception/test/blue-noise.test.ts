import { describe, expect, it } from 'vitest';
import {
  BLUE_NOISE_SIZE,
  generateBlueNoise64,
  generateBlueNoiseRgba64,
} from '../src/index.js';

describe('@phantomframe/perception blue-noise', () => {
  it('generates a deterministic 64x64 carrier in [-1, +1] with strict zero-mean 4x4 blocks', () => {
    const a = generateBlueNoise64(12345);
    const b = generateBlueNoise64(12345);
    const c = generateBlueNoise64(99999);

    expect(a.length).toBe(BLUE_NOISE_SIZE * BLUE_NOISE_SIZE);
    expect(Array.from(a)).toEqual(Array.from(b));
    expect(Array.from(a)).not.toEqual(Array.from(c));

    let min = Infinity;
    let max = -Infinity;
    for (let i = 0; i < a.length; i++) {
      if (a[i] < min) min = a[i];
      if (a[i] > max) max = a[i];
    }
    expect(min).toBeCloseTo(-1, 6);
    expect(max).toBeCloseTo(1, 6);

    // Every aligned 4x4 block must have strictly zero mean and balanced +/- sign counts.
    for (let by = 0; by < BLUE_NOISE_SIZE; by += 4) {
      for (let bx = 0; bx < BLUE_NOISE_SIZE; bx += 4) {
        let sum = 0;
        let posCount = 0;
        let negCount = 0;
        for (let dy = 0; dy < 4; dy++) {
          for (let dx = 0; dx < 4; dx++) {
            const v = a[(by + dy) * BLUE_NOISE_SIZE + (bx + dx)];
            sum += v;
            if (v > 0) posCount++;
            if (v < 0) negCount++;
          }
        }
        expect(Math.abs(sum / 16)).toBeLessThan(1e-6);
        expect(posCount).toBe(8);
        expect(negCount).toBe(8);
      }
    }
  });

  it('exhibits high-frequency blue-noise energy suppression across toroidal boundaries', () => {
    const bn = generateBlueNoise64(42);
    const mask = BLUE_NOISE_SIZE - 1;

    // Measure 3x3 toroidal Gaussian low-pass energy (lower = better blue-noise dispersion).
    let lowPassEnergy = 0;
    for (let y = 0; y < BLUE_NOISE_SIZE; y++) {
      const ym = ((y - 1) & mask) * BLUE_NOISE_SIZE;
      const y0 = y * BLUE_NOISE_SIZE;
      const yp = ((y + 1) & mask) * BLUE_NOISE_SIZE;
      for (let x = 0; x < BLUE_NOISE_SIZE; x++) {
        const xm = (x - 1) & mask;
        const xp = (x + 1) & mask;
        const blur =
          (bn[ym + xm] +
            2 * bn[ym + x] +
            bn[ym + xp] +
            2 * bn[y0 + xm] +
            4 * bn[y0 + x] +
            2 * bn[y0 + xp] +
            bn[yp + xm] +
            2 * bn[yp + x] +
            bn[yp + xp]) /
          16;
        lowPassEnergy += blur * blur;
      }
    }
    const meanLowPassEnergy = lowPassEnergy / (BLUE_NOISE_SIZE * BLUE_NOISE_SIZE);
    // Unoptimized white noise of this variance (~0.378) has 3x3 Gaussian blur energy ~0.053;
    // toroidal blue-noise relaxation suppresses low-frequency energy well below 0.015.
    expect(meanLowPassEnergy).toBeLessThan(0.015);
  });

  it('encodes RGBA8 64x64 texture with balanced 4x4 shader thresholds', () => {
    const rgba = generateBlueNoiseRgba64(777);
    expect(rgba.byteLength).toBe(BLUE_NOISE_SIZE * BLUE_NOISE_SIZE * 4);

    for (let i = 0; i < BLUE_NOISE_SIZE * BLUE_NOISE_SIZE; i++) {
      const off = i * 4;
      expect(rgba[off]).toBe(rgba[off + 1]);
      expect(rgba[off]).toBe(rgba[off + 2]);
      expect(rgba[off + 3]).toBe(255);
    }

    for (let by = 0; by < BLUE_NOISE_SIZE; by += 4) {
      for (let bx = 0; bx < BLUE_NOISE_SIZE; bx += 4) {
        let sum = 0;
        let geHalf = 0;
        for (let dy = 0; dy < 4; dy++) {
          for (let dx = 0; dx < 4; dx++) {
            const r = rgba[((by + dy) * BLUE_NOISE_SIZE + (bx + dx)) * 4];
            sum += r;
            if (r >= 128) geHalf++;
          }
        }
        expect(sum / 16).toBeCloseTo(127.5, 5);
        expect(geHalf).toBe(8);
      }
    }
  });
});
