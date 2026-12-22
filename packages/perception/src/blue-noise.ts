import { createPrng } from '@phantomframe/shared';

export const BLUE_NOISE_SIZE = 64;
const BLOCK_SIZE = 4;
const DEFAULT_BLUE_NOISE_SEED = 0x5046_424e; // 'PFBN'

/**
 * 16 symmetric strictly-nonzero levels spanning [-1, +1] with exact sum 0:
 *   8 strictly negative (< 0) and 8 strictly positive (> 0).
 * When quantized to 8-bit [0, 255] via round((v * 0.5 + 0.5) * 255),
 * every pair (-v, +v) maps to (b, 255 - b), preserving exact mean 127.5
 * and exact 8-below-128 / 8-at-or-above-128 balance in every 4x4 block.
 */
const BLOCK_LEVELS: readonly number[] = [
  -15 / 15,
  -13 / 15,
  -11 / 15,
  -9 / 15,
  -7 / 15,
  -5 / 15,
  -3 / 15,
  -1 / 15,
  1 / 15,
  3 / 15,
  5 / 15,
  7 / 15,
  9 / 15,
  11 / 15,
  13 / 15,
  15 / 15,
];

const KERNEL_DX = [-1, 0, 1, -1, 0, 1, -1, 0, 1] as const;
const KERNEL_DY = [-1, -1, -1, 0, 0, 0, 1, 1, 1] as const;
const KERNEL_W = [1, 2, 1, 2, 4, 2, 1, 2, 1] as const;

/**
 * Computes local 3x3 toroidal Gaussian low-pass weighted sum around (x, y).
 * Lower sum of squares across all pixels corresponds to higher-frequency blue-noise spectrum.
 */
function localBlurAt(grid: Float32Array, x: number, y: number): number {
  const mask = BLUE_NOISE_SIZE - 1;
  const xm = (x - 1) & mask;
  const xp = (x + 1) & mask;
  const ym = ((y - 1) & mask) * BLUE_NOISE_SIZE;
  const y0 = (y & mask) * BLUE_NOISE_SIZE;
  const yp = ((y + 1) & mask) * BLUE_NOISE_SIZE;

  return (
    grid[ym + xm] +
    2 * grid[ym + x] +
    grid[ym + xp] +
    2 * grid[y0 + xm] +
    4 * grid[y0 + x] +
    2 * grid[y0 + xp] +
    grid[yp + xm] +
    2 * grid[yp + x] +
    grid[yp + xp]
  );
}

/**
 * Generates a deterministic, tileable 64x64 blue-noise spatial carrier in [-1, +1]
 * where EVERY aligned 4x4 block is strictly zero-mean (sum === 0, mean === 0).
 *
 * Uses intra-block Fisher–Yates initialization followed by incremental O(1)-per-swap
 * toroidal Gaussian low-pass energy minimization (preserving exact 4x4 block multiset
 * and zero-mean invariant while suppressing low-frequency clumping across 64x64 wraps).
 */
export function generateBlueNoise64(seed: number = DEFAULT_BLUE_NOISE_SEED): Float32Array {
  const rand = createPrng(seed >>> 0);
  const grid = new Float32Array(BLUE_NOISE_SIZE * BLUE_NOISE_SIZE);
  const blocksPerAxis = BLUE_NOISE_SIZE / BLOCK_SIZE;
  const scratch = new Float32Array(BLOCK_SIZE * BLOCK_SIZE);

  // 1. Initialize each 4x4 block with a random permutation of the exact zero-mean 16 levels.
  for (let by = 0; by < blocksPerAxis; by++) {
    for (let bx = 0; bx < blocksPerAxis; bx++) {
      for (let i = 0; i < 16; i++) {
        scratch[i] = BLOCK_LEVELS[i];
      }
      for (let i = 15; i > 0; i--) {
        const j = Math.floor(rand() * (i + 1));
        const tmp = scratch[i];
        scratch[i] = scratch[j];
        scratch[j] = tmp;
      }
      const baseX = bx * BLOCK_SIZE;
      const baseY = by * BLOCK_SIZE;
      for (let ly = 0; ly < BLOCK_SIZE; ly++) {
        const rowOff = (baseY + ly) * BLUE_NOISE_SIZE + baseX;
        for (let lx = 0; lx < BLOCK_SIZE; lx++) {
          grid[rowOff + lx] = scratch[ly * BLOCK_SIZE + lx];
        }
      }
    }
  }

  // Precompute 3x3 toroidal Gaussian blur buffer once for O(9) incremental swap energy updates.
  const blur = new Float32Array(BLUE_NOISE_SIZE * BLUE_NOISE_SIZE);
  for (let y = 0; y < BLUE_NOISE_SIZE; y++) {
    const rowOff = y * BLUE_NOISE_SIZE;
    for (let x = 0; x < BLUE_NOISE_SIZE; x++) {
      blur[rowOff + x] = localBlurAt(grid, x, y);
    }
  }

  // 2. Toroidal blue-noise relaxation via intra-block swaps.
  const mask = BLUE_NOISE_SIZE - 1;
  const passes = 3;
  for (let pass = 0; pass < passes; pass++) {
    for (let by = 0; by < blocksPerAxis; by++) {
      const baseY = by * BLOCK_SIZE;
      for (let bx = 0; bx < blocksPerAxis; bx++) {
        const baseX = bx * BLOCK_SIZE;
        for (let attempt = 0; attempt < 16; attempt++) {
          const i1 = (rand() * 16) | 0;
          const i2 = (rand() * 16) | 0;
          if (i1 === i2) continue;

          const x1 = baseX + (i1 & 3);
          const y1 = baseY + (i1 >>> 2);
          const x2 = baseX + (i2 & 3);
          const y2 = baseY + (i2 >>> 2);
          const idx1 = (y1 << 6) | x1;
          const idx2 = (y2 << 6) | x2;

          const v1 = grid[idx1];
          const v2 = grid[idx2];
          const dv = v2 - v1;

          // Compute exact global energy change via telescoping blur updates over both 3x3 neighborhoods.
          let deltaE = 0;
          for (let k = 0; k < 9; k++) {
            const p = (((y1 + KERNEL_DY[k]) & mask) << 6) | ((x1 + KERNEL_DX[k]) & mask);
            const oldB = blur[p];
            const newB = oldB + dv * KERNEL_W[k];
            deltaE += newB * newB - oldB * oldB;
            blur[p] = newB;
          }
          for (let k = 0; k < 9; k++) {
            const p = (((y2 + KERNEL_DY[k]) & mask) << 6) | ((x2 + KERNEL_DX[k]) & mask);
            const oldB = blur[p];
            const newB = oldB - dv * KERNEL_W[k];
            deltaE += newB * newB - oldB * oldB;
            blur[p] = newB;
          }

          if (deltaE > 0) {
            // Revert blur if swap increased low-frequency energy.
            for (let k = 0; k < 9; k++) {
              const p1 = (((y1 + KERNEL_DY[k]) & mask) << 6) | ((x1 + KERNEL_DX[k]) & mask);
              blur[p1] -= dv * KERNEL_W[k];
              const p2 = (((y2 + KERNEL_DY[k]) & mask) << 6) | ((x2 + KERNEL_DX[k]) & mask);
              blur[p2] += dv * KERNEL_W[k];
            }
          } else {
            grid[idx1] = v2;
            grid[idx2] = v1;
          }
        }
      }
    }
  }

  return grid;
}

/**
 * Encodes the deterministic 64x64 zero-local-mean blue-noise carrier into an RGBA8
 * texture (16,384 bytes) ready for WebGL2 upload.
 *
 * Values in [-1, +1] map linearly to [0, 255] in R, G, B with A = 255.
 * In GLSL: `float bn = texture(u_blueNoise, uv).r; float carrier = (bn >= 0.5) ? 1.0 : -1.0;`
 */
export function generateBlueNoiseRgba64(seed: number = DEFAULT_BLUE_NOISE_SEED): Uint8Array {
  const noise = generateBlueNoise64(seed);
  const rgba = new Uint8Array(BLUE_NOISE_SIZE * BLUE_NOISE_SIZE * 4);
  for (let i = 0; i < noise.length; i++) {
    const encoded = Math.max(0, Math.min(255, Math.round((noise[i] * 0.5 + 0.5) * 255)));
    const off = i * 4;
    rgba[off] = encoded;
    rgba[off + 1] = encoded;
    rgba[off + 2] = encoded;
    rgba[off + 3] = 255;
  }
  return rgba;
}
