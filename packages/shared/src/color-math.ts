export const REC709_LUMA = [0.2126, 0.7152, 0.0722] as const;

/**
 * Exact Rec.709 isoluminant Blue–Yellow opponent-color vector:
 * dot(REC709_LUMA, U_BY) ≈ 0 (zero net luminance change per pixel).
 */
export const U_BY = [-0.07782, -0.07782, 1.0] as const;

function clamp01(v: number): number {
  return v <= 0 ? 0 : v >= 1 ? 1 : v;
}

/**
 * Exact IEC 61966-2-1 sRGB -> Linear-light EOTF.
 */
export function toLinear(c: number): number {
  const x = clamp01(c);
  return x <= 0.04045 ? x / 12.92 : Math.pow((x + 0.055) / 1.055, 2.4);
}

/**
 * Exact IEC 61966-2-1 Linear-light -> sRGB inverse EOTF.
 */
export function toSrgb(l: number): number {
  const x = clamp01(l);
  return x <= 0.0031308 ? 12.92 * x : 1.055 * Math.pow(x, 1.0 / 2.4) - 0.055;
}

export function toLinearRgb(r: number, g: number, b: number): [number, number, number] {
  return [toLinear(r), toLinear(g), toLinear(b)];
}

export function toSrgbRgb(r: number, g: number, b: number): [number, number, number] {
  return [toSrgb(r), toSrgb(g), toSrgb(b)];
}

/**
 * Pre-computed 256-entry sRGB u8 -> Linear-light lookup table.
 * Matches exact IEC 61966-2-1 EOTF within Float32 precision (< 1e-6) with zero Math.pow() calls.
 */
export const SRGB_U8_TO_LINEAR = new Float32Array(256);
for (let i = 0; i < 256; i++) {
  SRGB_U8_TO_LINEAR[i] = toLinear(i / 255);
}

/**
 * Pre-computed 4096-entry Linear-light [0, 1] -> sRGB u8 [0, 255] lookup table.
 * Max slope of sRGB inverse EOTF is 12.92 near 0, so step 1/4095 yields <= 0.402 LSB
 * table spacing error, guaranteeing |fastToSrgbU8(L) - Math.round(toSrgb(L) * 255)| <= 1
 * across the entire [0, 1] domain.
 */
export const LINEAR_TO_SRGB_U8 = new Uint8Array(4096);
for (let i = 0; i < 4096; i++) {
  LINEAR_TO_SRGB_U8[i] = Math.round(toSrgb(i / 4095) * 255);
}

/**
 * Fast O(1) lookup converting an 8-bit sRGB channel [0..255] to linear light [0..1].
 */
export function fastToLinearU8(u8: number): number {
  if (u8 <= 0) return SRGB_U8_TO_LINEAR[0];
  if (u8 >= 255) return SRGB_U8_TO_LINEAR[255];
  return SRGB_U8_TO_LINEAR[u8 | 0];
}

/**
 * Fast O(1) lookup converting a linear-light value [0..1] to 8-bit sRGB [0..255]
 * within ±1 LSB of exact IEC 61966-2-1 inverse EOTF.
 */
export function fastToSrgbU8(linear: number): number {
  if (linear <= 0) return 0;
  if (linear >= 1) return 255;
  return LINEAR_TO_SRGB_U8[(linear * 4095 + 0.5) | 0];
}

/**
 * Compresses linear luminance into [eps, 1 - eps] to guarantee symmetric headroom
 * near pure black and pure white.
 */
export function applyPedestal(l: number, eps: number): number {
  const e = Math.max(0, Math.min(0.49, eps));
  return e + (1 - 2 * e) * clamp01(l);
}

/**
 * Computes maximum symmetric excursion t >= 0 along U_BY = (-0.07782, -0.07782, +1.0)
 * such that L ± t * U_BY stays within [0, 1]^3.
 */
export function computeTMaxBY(r: number, g: number, b: number): number {
  const hr = Math.min(clamp01(r), 1 - clamp01(r));
  const hg = Math.min(clamp01(g), 1 - clamp01(g));
  const hb = Math.min(clamp01(b), 1 - clamp01(b));
  const absU = Math.abs(U_BY[0]);
  return Math.max(0, Math.min(hr / absU, hg / absU, hb));
}

/**
 * Exact symmetric gamut clamp: scales perturbation vector (dr, dg, db) by a single
 * scalar k in [0, 1] so both (L + k*d) and (L - k*d) stay in [0, 1]^3.
 * Guarantees 0.5 * ((L + d_safe) + (L - d_safe)) === L with zero ghosting.
 */
export function symmetricGamutClamp(
  lr: number,
  lg: number,
  lb: number,
  dr: number,
  dg: number,
  db: number,
): [number, number, number] {
  const hr = Math.min(clamp01(lr), 1 - clamp01(lr));
  const hg = Math.min(clamp01(lg), 1 - clamp01(lg));
  const hb = Math.min(clamp01(lb), 1 - clamp01(lb));

  const kr = hr / (Math.abs(dr) + 1e-6);
  const kg = hg / (Math.abs(dg) + 1e-6);
  const kb = hb / (Math.abs(db) + 1e-6);

  const k = Math.max(0, Math.min(1, kr, kg, kb));
  return [k * dr, k * dg, k * db];
}

/**
 * WCAG 2.3.1 saturated-red guard check in linear light.
 */
export function isSaturatedRed(r: number, g: number, b: number): boolean {
  const lr = clamp01(r);
  const lg = clamp01(g);
  const lb = clamp01(b);
  return lr / (lr + lg + lb + 1e-5) >= 0.75;
}
