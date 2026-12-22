import {
  REC709_LUMA,
  createPrng,
  hashStringToSeed,
  toLinear,
  toSrgb,
} from '@phantomframe/shared';

export interface WatermarkRenderOptions {
  angleDeg?: number;
  scale?: number;
  tileSpacingX?: number;
  tileSpacingY?: number;
}

const GLYPH_WIDTH = 5;
const GLYPH_HEIGHT = 7;
const GLYPH_ADVANCE = 6; // 5px glyph + 1px spacing

/**
 * Crisp 5x7 bitmap font (each row is a 5-bit mask, MSB = leftmost pixel).
 * Zero DOM/canvas dependency so server and browser render bit-identical watermark masks.
 */
const FONT_5X7: Readonly<Record<string, readonly number[]>> = {
  ' ': [0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00],
  '!': [0x04, 0x04, 0x04, 0x04, 0x04, 0x00, 0x04],
  '#': [0x0a, 0x1f, 0x0a, 0x0a, 0x1f, 0x0a, 0x00],
  '$': [0x04, 0x0f, 0x14, 0x0e, 0x05, 0x1e, 0x04],
  '%': [0x19, 0x19, 0x02, 0x04, 0x08, 0x13, 0x13],
  '&': [0x0c, 0x12, 0x14, 0x08, 0x15, 0x12, 0x0d],
  '(': [0x02, 0x04, 0x08, 0x08, 0x08, 0x04, 0x02],
  ')': [0x08, 0x04, 0x02, 0x02, 0x02, 0x04, 0x08],
  '*': [0x00, 0x0a, 0x04, 0x1f, 0x04, 0x0a, 0x00],
  '+': [0x00, 0x04, 0x04, 0x1f, 0x04, 0x04, 0x00],
  ',': [0x00, 0x00, 0x00, 0x00, 0x04, 0x04, 0x08],
  '-': [0x00, 0x00, 0x00, 0x1f, 0x00, 0x00, 0x00],
  '.': [0x00, 0x00, 0x00, 0x00, 0x00, 0x0c, 0x0c],
  '/': [0x01, 0x01, 0x02, 0x04, 0x08, 0x10, 0x10],
  '0': [0x0e, 0x11, 0x13, 0x15, 0x19, 0x11, 0x0e],
  '1': [0x04, 0x0c, 0x04, 0x04, 0x04, 0x04, 0x0e],
  '2': [0x0e, 0x11, 0x01, 0x06, 0x08, 0x10, 0x1f],
  '3': [0x1f, 0x02, 0x04, 0x06, 0x01, 0x11, 0x0e],
  '4': [0x02, 0x06, 0x0a, 0x12, 0x1f, 0x02, 0x02],
  '5': [0x1f, 0x10, 0x1e, 0x01, 0x01, 0x11, 0x0e],
  '6': [0x06, 0x08, 0x10, 0x1e, 0x11, 0x11, 0x0e],
  '7': [0x1f, 0x01, 0x02, 0x04, 0x08, 0x08, 0x08],
  '8': [0x0e, 0x11, 0x11, 0x0e, 0x11, 0x11, 0x0e],
  '9': [0x0e, 0x11, 0x11, 0x0f, 0x01, 0x02, 0x0c],
  ':': [0x00, 0x0c, 0x0c, 0x00, 0x0c, 0x0c, 0x00],
  ';': [0x00, 0x04, 0x04, 0x00, 0x04, 0x04, 0x08],
  '=': [0x00, 0x00, 0x1f, 0x00, 0x1f, 0x00, 0x00],
  '?': [0x0e, 0x11, 0x01, 0x06, 0x04, 0x00, 0x04],
  '@': [0x0e, 0x11, 0x17, 0x15, 0x17, 0x10, 0x0e],
  A: [0x0e, 0x11, 0x11, 0x1f, 0x11, 0x11, 0x11],
  B: [0x1e, 0x11, 0x11, 0x1e, 0x11, 0x11, 0x1e],
  C: [0x0e, 0x11, 0x10, 0x10, 0x10, 0x11, 0x0e],
  D: [0x1c, 0x12, 0x11, 0x11, 0x11, 0x12, 0x1c],
  E: [0x1f, 0x10, 0x10, 0x1e, 0x10, 0x10, 0x1f],
  F: [0x1f, 0x10, 0x10, 0x1e, 0x10, 0x10, 0x10],
  G: [0x0e, 0x11, 0x10, 0x17, 0x11, 0x11, 0x0f],
  H: [0x11, 0x11, 0x11, 0x1f, 0x11, 0x11, 0x11],
  I: [0x0e, 0x04, 0x04, 0x04, 0x04, 0x04, 0x0e],
  J: [0x07, 0x02, 0x02, 0x02, 0x02, 0x12, 0x0c],
  K: [0x11, 0x12, 0x14, 0x18, 0x14, 0x12, 0x11],
  L: [0x10, 0x10, 0x10, 0x10, 0x10, 0x10, 0x1f],
  M: [0x11, 0x1b, 0x15, 0x15, 0x11, 0x11, 0x11],
  N: [0x11, 0x19, 0x15, 0x13, 0x11, 0x11, 0x11],
  O: [0x0e, 0x11, 0x11, 0x11, 0x11, 0x11, 0x0e],
  P: [0x1e, 0x11, 0x11, 0x1e, 0x10, 0x10, 0x10],
  Q: [0x0e, 0x11, 0x11, 0x11, 0x15, 0x12, 0x0d],
  R: [0x1e, 0x11, 0x11, 0x1e, 0x14, 0x12, 0x11],
  S: [0x0f, 0x10, 0x10, 0x0e, 0x01, 0x01, 0x1e],
  T: [0x1f, 0x04, 0x04, 0x04, 0x04, 0x04, 0x04],
  U: [0x11, 0x11, 0x11, 0x11, 0x11, 0x11, 0x0e],
  V: [0x11, 0x11, 0x11, 0x11, 0x11, 0x0a, 0x04],
  W: [0x11, 0x11, 0x11, 0x15, 0x15, 0x1b, 0x11],
  X: [0x11, 0x11, 0x0a, 0x04, 0x0a, 0x11, 0x11],
  Y: [0x11, 0x11, 0x0a, 0x04, 0x04, 0x04, 0x04],
  Z: [0x1f, 0x01, 0x02, 0x04, 0x08, 0x10, 0x1f],
  '[': [0x0e, 0x08, 0x08, 0x08, 0x08, 0x08, 0x0e],
  ']': [0x0e, 0x02, 0x02, 0x02, 0x02, 0x02, 0x0e],
  _: [0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x1f],
  '|': [0x04, 0x04, 0x04, 0x04, 0x04, 0x04, 0x04],
};

const FALLBACK_GLYPH: readonly number[] = [0x1f, 0x11, 0x15, 0x15, 0x11, 0x11, 0x1f];

/**
 * Six zero-mean 2x2 bipolar patterns used for persistent spatial spread-spectrum
 * forensic watermarking. Every 2x2 cell sums strictly to 0, cancelling smooth
 * image content during local-mean-subtracted detection while surviving linear
 * pedestal compression and Talbot–Plateau share averaging.
 */
const ZERO_MEAN_2X2_PATTERNS: readonly (readonly [number, number, number, number])[] = [
  [1, -1, -1, 1],
  [-1, 1, 1, -1],
  [1, 1, -1, -1],
  [-1, -1, 1, 1],
  [1, -1, 1, -1],
  [-1, 1, -1, 1],
];

function validateDimensions(width: number, height: number): void {
  if (!Number.isInteger(width) || width <= 0 || !Number.isInteger(height) || height <= 0) {
    throw new RangeError(`width and height must be positive integers, got ${width}x${height}`);
  }
}

function clamp01(v: number): number {
  return v <= 0 ? 0 : v >= 1 ? 1 : v;
}

/**
 * Pure-TS procedural crisp 5x7 bitmap font renderer tiled diagonally across the frame.
 * Stroke thickness equals `scale` pixels (default 2px, keeping within <= 2-3px WCAG budget).
 * Returns a Float32Array of length `width * height` with values in [0, 1].
 */
export function renderWatermarkMask(
  width: number,
  height: number,
  text: string,
  opts?: WatermarkRenderOptions,
): Float32Array {
  validateDimensions(width, height);
  const mask = new Float32Array(width * height);
  const normalized = text.trim().toUpperCase();
  if (normalized.length === 0) {
    return mask;
  }

  const scale = Math.max(1, Math.min(3, Math.round(opts?.scale ?? 2)));
  const angleDeg = opts?.angleDeg ?? -28;
  const angleRad = (angleDeg * Math.PI) / 180;
  const cosA = Math.cos(angleRad);
  const sinA = Math.sin(angleRad);

  const glyphs: Array<readonly number[]> = [];
  for (let i = 0; i < normalized.length; i++) {
    const ch = normalized[i];
    glyphs.push(FONT_5X7[ch] ?? FALLBACK_GLYPH);
  }

  const rawTextW = glyphs.length * GLYPH_ADVANCE - 1;
  const textW = rawTextW * scale;
  const textH = GLYPH_HEIGHT * scale;

  const tileW = Math.max(
    textW + 4 * scale,
    Math.round(opts?.tileSpacingX ?? textW + 16 * scale),
  );
  const tileH = Math.max(
    textH + 4 * scale,
    Math.round(opts?.tileSpacingY ?? textH + 22 * scale),
  );

  const cx = width * 0.5;
  const cy = height * 0.5;

  for (let y = 0; y < height; y++) {
    const dy = y - cy;
    const rowOff = y * width;
    for (let x = 0; x < width; x++) {
      const dx = x - cx;
      // Rotate into text-aligned coordinates (text appears rotated by angleDeg in screen space).
      const u = dx * cosA + dy * sinA;
      const v = -dx * sinA + dy * cosA;

      const tileRow = Math.floor(v / tileH);
      const ty = v - tileRow * tileH;
      if (ty < 0 || ty >= textH) continue;

      const uStaggered = u + ((tileRow & 1) !== 0 ? tileW * 0.5 : 0);
      const tx = ((uStaggered % tileW) + tileW) % tileW;
      if (tx < 0 || tx >= textW) continue;

      const gx = Math.floor(tx / scale);
      const gy = Math.floor(ty / scale);
      const charIdx = Math.floor(gx / GLYPH_ADVANCE);
      const charCol = gx - charIdx * GLYPH_ADVANCE;
      if (charCol >= GLYPH_WIDTH || charIdx >= glyphs.length) continue;

      const rowBits = glyphs[charIdx][gy];
      const bitMask = 1 << (GLYPH_WIDTH - 1 - charCol);
      if ((rowBits & bitMask) !== 0) {
        mask[rowOff + x] = 1.0;
      }
    }
  }

  return mask;
}

/**
 * Packs a [0..1] Float32Array watermark mask into an RGBA8 Uint8Array
 * (R = G = B = round(mask * 255), A = 255) for WebGL2 texture upload.
 */
export function watermarkMaskToRgba(
  mask: Float32Array,
  width: number,
  height: number,
): Uint8Array {
  validateDimensions(width, height);
  const expected = width * height;
  if (mask.length < expected) {
    throw new RangeError(
      `watermark mask length (${mask.length}) is smaller than width * height (${expected})`,
    );
  }
  const rgba = new Uint8Array(expected * 4);
  for (let i = 0; i < expected; i++) {
    const v = Math.round(clamp01(mask[i]) * 255);
    const off = i * 4;
    rgba[off] = v;
    rgba[off + 1] = v;
    rgba[off + 2] = v;
    rgba[off + 3] = 255;
  }
  return rgba;
}

const SRGB_TO_LINEAR_U8 = new Float32Array(256);
for (let i = 0; i < 256; i++) {
  SRGB_TO_LINEAR_U8[i] = toLinear(i / 255);
}

function getForensicSeed(sessionId: string): number {
  return hashStringToSeed(`phantomframe:forensic:v1:${sessionId}`);
}

/**
 * Embeds a persistent, visually imperceptible spatial spread-spectrum forensic watermark
 * into linear light keyed by `sessionId`.
 *
 * Uses zero-mean 2x2 bipolar chips so the forensic signal survives linear-light pedestal
 * compression, temporal share splitting, and multi-frame Talbot–Plateau linear averaging.
 */
export function embedForensicWatermark(
  rgba: Uint8Array,
  width: number,
  height: number,
  sessionId: string,
  strength: number = 0.016,
): Uint8Array {
  validateDimensions(width, height);
  const expectedBytes = width * height * 4;
  if (rgba.byteLength !== expectedBytes) {
    throw new RangeError(
      `rgba byteLength (${rgba.byteLength}) must equal width * height * 4 (${expectedBytes})`,
    );
  }
  const out = new Uint8Array(rgba);
  const amp = Math.max(0, Math.min(0.15, strength));
  if (amp === 0 || sessionId.length === 0) {
    return out;
  }

  const blocksX = Math.floor(width / 2);
  const blocksY = Math.floor(height / 2);
  const rand = createPrng(getForensicSeed(sessionId));

  for (let by = 0; by < blocksY; by++) {
    const y0 = by * 2;
    for (let bx = 0; bx < blocksX; bx++) {
      const x0 = bx * 2;
      const patternIdx = Math.floor(rand() * ZERO_MEAN_2X2_PATTERNS.length);
      const pat = ZERO_MEAN_2X2_PATTERNS[patternIdx];

      const coords: readonly [number, number, number][] = [
        [x0, y0, pat[0]],
        [x0 + 1, y0, pat[1]],
        [x0, y0 + 1, pat[2]],
        [x0 + 1, y0 + 1, pat[3]],
      ];

      for (let k = 0; k < 4; k++) {
        const [px, py, sign] = coords[k];
        const off = (py * width + px) * 4;
        const lr = SRGB_TO_LINEAR_U8[rgba[off]];
        const lg = SRGB_TO_LINEAR_U8[rgba[off + 1]];
        const lb = SRGB_TO_LINEAR_U8[rgba[off + 2]];

        const yLin = REC709_LUMA[0] * lr + REC709_LUMA[1] * lg + REC709_LUMA[2] * lb;
        // Scale gently near pure black/white to avoid visible speckle while preserving detectability.
        const headroomScale = Math.max(0.18, Math.min(1.0, 2.0 * Math.min(yLin, 1.0 - yLin) + 0.18));
        const delta = sign * amp * headroomScale;

        out[off] = Math.round(toSrgb(clamp01(lr + delta)) * 255);
        out[off + 1] = Math.round(toSrgb(clamp01(lg + delta)) * 255);
        out[off + 2] = Math.round(toSrgb(clamp01(lb + delta)) * 255);
        out[off + 3] = rgba[off + 3];
      }
    }
  }

  return out;
}

/**
 * Computes the normalized spread-spectrum correlation score in [-1, +1] between an RGBA
 * image (original, single share, or multi-frame linear average) and `candidateSessionId`.
 *
 * Uses 2x2 local-mean-subtracted linear luminance residuals with soft edge clamping so
 * strong image edges cannot drown out the embedded forensic carrier.
 * Positive values significantly above 0 (typically > 0.20) indicate a match; unrelated
 * session IDs cluster tightly around 0.
 */
export function detectForensicWatermarkScore(
  rgba: Uint8Array,
  width: number,
  height: number,
  candidateSessionId: string,
): number {
  validateDimensions(width, height);
  const expectedBytes = width * height * 4;
  if (rgba.byteLength !== expectedBytes) {
    throw new RangeError(
      `rgba byteLength (${rgba.byteLength}) must equal width * height * 4 (${expectedBytes})`,
    );
  }
  if (candidateSessionId.length === 0) {
    return 0;
  }

  const blocksX = Math.floor(width / 2);
  const blocksY = Math.floor(height / 2);
  if (blocksX === 0 || blocksY === 0) {
    return 0;
  }

  const rand = createPrng(getForensicSeed(candidateSessionId));
  const clipLimit = 0.04;
  let dot = 0;
  let energy = 0;
  let sampleCount = 0;

  for (let by = 0; by < blocksY; by++) {
    const y0 = by * 2;
    const row0 = y0 * width;
    const row1 = (y0 + 1) * width;
    for (let bx = 0; bx < blocksX; bx++) {
      const x0 = bx * 2;
      const patternIdx = Math.floor(rand() * ZERO_MEAN_2X2_PATTERNS.length);
      const pat = ZERO_MEAN_2X2_PATTERNS[patternIdx];

      const o0 = (row0 + x0) * 4;
      const o1 = (row0 + x0 + 1) * 4;
      const o2 = (row1 + x0) * 4;
      const o3 = (row1 + x0 + 1) * 4;

      const y00 =
        REC709_LUMA[0] * SRGB_TO_LINEAR_U8[rgba[o0]] +
        REC709_LUMA[1] * SRGB_TO_LINEAR_U8[rgba[o0 + 1]] +
        REC709_LUMA[2] * SRGB_TO_LINEAR_U8[rgba[o0 + 2]];
      const y01 =
        REC709_LUMA[0] * SRGB_TO_LINEAR_U8[rgba[o1]] +
        REC709_LUMA[1] * SRGB_TO_LINEAR_U8[rgba[o1 + 1]] +
        REC709_LUMA[2] * SRGB_TO_LINEAR_U8[rgba[o1 + 2]];
      const y10 =
        REC709_LUMA[0] * SRGB_TO_LINEAR_U8[rgba[o2]] +
        REC709_LUMA[1] * SRGB_TO_LINEAR_U8[rgba[o2 + 1]] +
        REC709_LUMA[2] * SRGB_TO_LINEAR_U8[rgba[o2 + 2]];
      const y11 =
        REC709_LUMA[0] * SRGB_TO_LINEAR_U8[rgba[o3]] +
        REC709_LUMA[1] * SRGB_TO_LINEAR_U8[rgba[o3 + 1]] +
        REC709_LUMA[2] * SRGB_TO_LINEAR_U8[rgba[o3 + 2]];

      const mean = 0.25 * (y00 + y01 + y10 + y11);
      const r0 = Math.max(-clipLimit, Math.min(clipLimit, y00 - mean));
      const r1 = Math.max(-clipLimit, Math.min(clipLimit, y01 - mean));
      const r2 = Math.max(-clipLimit, Math.min(clipLimit, y10 - mean));
      const r3 = Math.max(-clipLimit, Math.min(clipLimit, y11 - mean));

      dot += r0 * pat[0] + r1 * pat[1] + r2 * pat[2] + r3 * pat[3];
      energy += r0 * r0 + r1 * r1 + r2 * r2 + r3 * r3;
      sampleCount += 4;
    }
  }

  if (energy <= 1e-12 || sampleCount === 0) {
    return 0;
  }
  return dot / Math.sqrt(energy * sampleCount);
}
