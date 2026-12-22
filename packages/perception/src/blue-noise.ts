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
 * Computes sum of squared 3x3 toroidal Gaussian low-pass energy over a small
 * neighborhood around (x, y) (radius 1 affects blur values within radius 1).
 */
function neighborhoodEnergy(grid: Float32Array, x: number, y: number): number {
  const mask = BLUE_NOISE_SIZE - 1;
  let energy = 0;
  for (let dy = -1; dy <= 1; dy++) {
    const ny = (y + dy) & mask;
    for (let dx = -1; dx <= 1; dx++) {
      const nx = (x + dx) & mask;
      const b = localBlurAt(grid, nx, ny);
      energy += b * b;
    }
  }
  return energy;
}

/**
 * Generates a deterministic, tileable 64x64 blue-noise spatial carrier in [-1, +1]
 * where EVERY aligned 4x4 block is strictly zero-mean (sum === 0, mean === 0).
 *
 * Uses intra-block Fisher–Yates initialization followed by toroidal Gaussian
 * low-pass energy minimization (preserving exact 4x4 block multiset and zero-mean
 * invariant while suppressing low-frequency clumping across 64x64 tile boundaries).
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

  // 2. Toroidal blue-noise relaxation via intra-block swaps.
  // Swapping two elements within the same 4x4 block preserves the exact zero-mean invariant
  // of every 4x4 block while pushing spectral energy into high frequencies seamlessly across
  // 64x64 wrap boundaries.
  const passes = 3;
  for (let pass = 0; pass < passes; pass++) {
    for (let by = 0; by < blocksPerAxis; by++) {
      const baseY = by * BLOCK_SIZE;
      for (let bx = 0; bx < blocksPerAxis; bx++) {
        const baseX = bx * BLOCK_SIZE;
        for (let attempt = 0; attempt < 16; attempt++) {
          const i1 = Math.floor(rand() * 16);
          const i2 = Math.floor(rand() * 16);
          if (i1 === i2) continue;

          const x1 = baseX + (i1 & 3);
          const y1 = baseY + (i1 >>> 2);
          const x2 = baseX + (i2 & 3);
          const y2 = baseY + (i2 >>> 2);
          const idx1 = y1 * BLUE_NOISE_SIZE + x1;
          const idx2 = y2 * BLUE_NOISE_SIZE + x2;

          const before = neighborhoodEnergy(grid, x1, y1) + neighborhoodEnergy(grid, x2, y2);
          const v1 = grid[idx1];
          const v2 = grid[idx2];
          grid[idx1] = v2;
          grid[idx2] = v1;
          const after = neighborhoodEnergy(grid, x1, y1) + neighborhoodEnergy(grid, x2, y2);

          if (after > before) {
            // Revert swap if it increased low-frequency energy.
            grid[idx1] = v1;
            grid[idx2] = v2;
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
