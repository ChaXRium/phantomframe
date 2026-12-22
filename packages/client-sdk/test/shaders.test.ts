import { describe, expect, it } from 'vitest';
import {
  encodeTileLutRgba,
  generateTilePermutation,
  invertTilePermutation,
} from '@phantomframe/shared';
import {
  FRAGMENT_SHADER_SRC,
  SHADER_UNIFORM_NAMES,
  VERTEX_SHADER_SRC,
  computeUnscrambledTileUv,
} from '../src/shaders.js';

describe('GLSL ES 3.00 shaders & tile-LUT UV math', () => {
  it('defines watermark-free GLSL ES 3.00 shaders with optical aperture uniforms', () => {
    expect(VERTEX_SHADER_SRC.trimStart().startsWith('#version 300 es')).toBe(true);
    expect(FRAGMENT_SHADER_SRC.trimStart().startsWith('#version 300 es')).toBe(true);
    expect(VERTEX_SHADER_SRC).toContain('gl_VertexID');
    expect(VERTEX_SHADER_SRC).toContain('out vec2 v_uv;');

    for (const uniformName of SHADER_UNIFORM_NAMES) {
      expect(FRAGMENT_SHADER_SRC).toContain(uniformName);
    }

    // Zero watermark uniforms or watermark-cancellation code in v2 shader
    expect(FRAGMENT_SHADER_SRC).not.toContain('u_watermark');
    expect(FRAGMENT_SHADER_SRC).not.toContain('u_watermarkStrength');
    expect(FRAGMENT_SHADER_SRC).not.toContain('u_hasWatermark');
    expect(FRAGMENT_SHADER_SRC).not.toContain('u_blueNoise');

    // Optical Aperture ("Spotlight Lens") uniforms & radial fade math present
    expect(FRAGMENT_SHADER_SRC).toContain('u_apertureEnabled');
    expect(FRAGMENT_SHADER_SRC).toContain('u_aperturePos');
    expect(FRAGMENT_SHADER_SRC).toContain('u_apertureRadius');
    expect(FRAGMENT_SHADER_SRC).toContain('u_aspect');
    expect(FRAGMENT_SHADER_SRC).toContain('smoothstep');

    // Core tile-LUT unscrambling & security blackout guards present
    expect(FRAGMENT_SHADER_SRC).toContain('floor(lut.r * 255.0 + 0.5)');
    expect(FRAGMENT_SHADER_SRC).toContain('floor(lut.g * 255.0 + 0.5)');
    expect(FRAGMENT_SHADER_SRC).toContain('fract(uv * grid)');
    expect(FRAGMENT_SHADER_SRC).toContain('u_blackout > 0.5');
    expect(FRAGMENT_SHADER_SRC).toContain('u_bypassUnscramble > 0.5');
  });

  it('losslessly unscrambles every pixel across an 8x8 tile-permuted image', () => {
    const width = 64;
    const height = 48;
    const cols = 8;
    const rows = 8;
    const tileW = width / cols;
    const tileH = height / rows;

    // Create source image with unique (x, y) color encoding per pixel.
    const original = new Uint8Array(width * height * 4);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const off = (y * width + x) * 4;
        original[off] = (x * 4) & 0xff;
        original[off + 1] = (y * 5) & 0xff;
        original[off + 2] = ((x + y) * 3) & 0xff;
        original[off + 3] = 255;
      }
    }

    const tileCount = cols * rows;
    const perm = generateTilePermutation(tileCount, 0x1234abcd);
    const invPerm = invertTilePermutation(perm);

    const scrambled = new Uint8Array(width * height * 4);
    for (let wireIdx = 0; wireIdx < tileCount; wireIdx++) {
      const origIdx = invPerm[wireIdx];
      const origCol = origIdx % cols;
      const origRow = Math.floor(origIdx / cols);
      const wireCol = wireIdx % cols;
      const wireRow = Math.floor(wireIdx / cols);

      for (let ly = 0; ly < tileH; ly++) {
        for (let lx = 0; lx < tileW; lx++) {
          const srcOff = ((origRow * tileH + ly) * width + (origCol * tileW + lx)) * 4;
          const dstOff = ((wireRow * tileH + ly) * width + (wireCol * tileW + lx)) * 4;
          scrambled[dstOff] = original[srcOff];
          scrambled[dstOff + 1] = original[srcOff + 1];
          scrambled[dstOff + 2] = original[srcOff + 2];
          scrambled[dstOff + 3] = original[srcOff + 3];
        }
      }
    }

    const lutRgba = encodeTileLutRgba(perm, cols, rows);

    let diffCount = 0;
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const u = (x + 0.5) / width;
        const v = (y + 0.5) / height;
        const [srcU, srcV] = computeUnscrambledTileUv(u, v, lutRgba, cols, rows, false);
        const sx = Math.floor(srcU * width);
        const sy = Math.floor(srcV * height);
        const wireOff = (sy * width + sx) * 4;
        const origOff = (y * width + x) * 4;

        if (
          scrambled[wireOff] !== original[origOff] ||
          scrambled[wireOff + 1] !== original[origOff + 1] ||
          scrambled[wireOff + 2] !== original[origOff + 2]
        ) {
          diffCount++;
        }
      }
    }
    expect(diffCount).toBe(0);

    // Verify bypassUnscramble returns raw UVs unchanged.
    const [rawU, rawV] = computeUnscrambledTileUv(0.37, 0.61, lutRgba, cols, rows, true);
    expect(rawU).toBe(0.37);
    expect(rawV).toBe(0.61);
  });
});
