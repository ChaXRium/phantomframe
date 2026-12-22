/**
 * GLSL ES 3.00 shaders and exact tile-LUT UV unscrambling math for PhantomFrame's
 * hardened WebGL2 temporal visual-cryptography renderer.
 */

export const VERTEX_SHADER_SRC = `#version 300 es
precision highp float;

out vec2 v_uv;

void main() {
  // Full-screen triangle via gl_VertexID (no VBO needed).
  // Maps NDC (-1, +1) top-left -> UV (0, 0) and (+1, -1) bottom-right -> UV (1, 1)
  // so RGBA row 0 (top) and tileGrid row 0 align directly without UNPACK_FLIP_Y.
  vec2 pos = vec2(
    (gl_VertexID == 1) ? 3.0 : -1.0,
    (gl_VertexID == 2) ? -3.0 : 1.0
  );
  v_uv = vec2(pos.x * 0.5 + 0.5, 0.5 - pos.y * 0.5);
  gl_Position = vec4(pos, 0.0, 1.0);
}
`;

export const FRAGMENT_SHADER_SRC = `#version 300 es
precision highp float;

in vec2 v_uv;

uniform sampler2D u_share0;
uniform sampler2D u_share1;
uniform sampler2D u_share2;
uniform sampler2D u_share3;
uniform sampler2D u_tileLut;
uniform sampler2D u_watermark;
uniform sampler2D u_blueNoise;

uniform int   u_shareIndex;
uniform int   u_shareCount;
uniform float u_phase;             // +1.0 or -1.0 from ExposureBalancedClock
uniform float u_alphaL;            // 0.0..1.0 luminance modulation strength
uniform float u_alphaC;            // 0.0..1.0 isoluminant Blue-Yellow strength
uniform float u_watermarkStrength; // 0.0..1.0 live temporal watermark multiplier
uniform float u_redFlashGuard;     // > 0.5 enables WCAG 2.3.1 saturated-red guard
uniform float u_hasWatermark;      // > 0.5 when a watermark texture is bound
uniform vec2  u_tileGrid;          // (cols, rows)
uniform vec2  u_uvJitter;          // LCD Vcom DC-balance offset in [0, 63]
uniform vec2  u_resolution;        // canvas resolution in pixels
uniform float u_blackout;          // > 0.5 renders solid blackout color
uniform vec3  u_blackoutColor;     // RGB blackout fill
uniform float u_bypassUnscramble;  // default 0.0; > 0.5 only for debug wire-tile inspector

out vec4 fragColor;

vec3 toLinear(vec3 c) {
  vec3 clamped = clamp(c, 0.0, 1.0);
  return mix(
    clamped / 12.92,
    pow((clamped + 0.055) / 1.055, vec3(2.4)),
    step(vec3(0.04045), clamped)
  );
}

vec3 toSrgb(vec3 l) {
  vec3 clamped = clamp(l, 0.0, 1.0);
  return mix(
    clamped * 12.92,
    1.055 * pow(max(clamped, vec3(0.0)), vec3(1.0 / 2.4)) - 0.055,
    step(vec3(0.0031308), clamped)
  );
}

vec3 sampleShare(int idx, vec2 uv) {
  if (idx == 0) return texture(u_share0, uv).rgb;
  if (idx == 1) return texture(u_share1, uv).rgb;
  if (idx == 2) return texture(u_share2, uv).rgb;
  return texture(u_share3, uv).rgb;
}

vec2 unscrambleTileUv(vec2 uv) {
  if (u_bypassUnscramble > 0.5) {
    return uv;
  }
  vec2 grid = max(u_tileGrid, vec2(1.0));
  vec2 dstTile = clamp(floor(uv * grid), vec2(0.0), grid - vec2(1.0));
  vec2 lutUv = (dstTile + 0.5) / grid;
  vec4 lut = texture(u_tileLut, lutUv);
  float bByte = floor(lut.b * 255.0 + 0.5);
  float srcCol = floor(lut.r * 255.0 + 0.5) + mod(bByte, 16.0) * 256.0;
  float srcRow = floor(lut.g * 255.0 + 0.5) + floor(bByte / 16.0) * 256.0;
  return (vec2(srcCol, srcRow) + fract(uv * grid)) / grid;
}

void main() {
  if (u_blackout > 0.5) {
    fragColor = vec4(u_blackoutColor, 1.0);
    return;
  }

  vec2 srcUv = unscrambleTileUv(v_uv);
  vec3 s = sampleShare(u_shareIndex, srcUv);

  bool applyWatermark =
    u_hasWatermark > 0.5 &&
    u_watermarkStrength > 0.0001 &&
    (u_alphaL > 0.0001 || u_alphaC > 0.0001);

  if (!applyWatermark) {
    fragColor = vec4(s, 1.0);
    return;
  }

  float wm = texture(u_watermark, v_uv).r * clamp(u_watermarkStrength, 0.0, 1.0);
  if (wm <= 0.001) {
    fragColor = vec4(s, 1.0);
    return;
  }

  vec3 L = toLinear(s);

  // Compute conservative symmetric headroom across active shares so +k*dW and -k*dW
  // cancel to exact zero in linear light with zero residual ghosting.
  vec3 maxSym = min(L, 1.0 - L);
  if (u_shareCount >= 2) {
    vec3 L0 = toLinear(texture(u_share0, srcUv).rgb);
    vec3 L1 = toLinear(texture(u_share1, srcUv).rgb);
    maxSym = min(min(L0, 1.0 - L0), min(L1, 1.0 - L1));
    if (u_shareCount >= 3) {
      vec3 L2 = toLinear(texture(u_share2, srcUv).rgb);
      maxSym = min(maxSym, min(L2, 1.0 - L2));
    }
    if (u_shareCount >= 4) {
      vec3 L3 = toLinear(texture(u_share3, srcUv).rgb);
      maxSym = min(maxSym, min(L3, 1.0 - L3));
    }
  }

  vec2 px = floor(v_uv * max(u_resolution, vec2(1.0)));
  float bn = texture(u_blueNoise, (px + u_uvJitter) / 64.0).r;
  float carrier = (bn >= 0.5) ? 1.0 : -1.0;

  // Exact Rec.709 isoluminant Blue-Yellow vector: dot((0.2126, 0.7152, 0.0722), uBY) ~= 0
  vec3 uBY = vec3(-0.07782, -0.07782, 1.0);
  float tMax = min(min(maxSym.r, maxSym.g) / 0.07782, maxSym.b);

  // WCAG 2.3.1 saturated-red flash guard in linear light
  float rRatio = L.r / (L.r + L.g + L.b + 1e-5);
  vec3 lumMask = vec3((u_redFlashGuard > 0.5 && rRatio >= 0.75) ? 0.0 : 1.0, 1.0, 1.0);

  vec3 dW = wm * (u_alphaL * carrier * maxSym * lumMask + u_alphaC * tMax * uBY);

  // Exact symmetric scalar gamut clamp (never clamp R/G/B independently)
  vec3 ratio = maxSym / (abs(dW) + 1e-6);
  float k = min(1.0, min(ratio.r, min(ratio.g, ratio.b)));
  L = L + u_phase * k * dW;

  fragColor = vec4(toSrgb(clamp(L, 0.0, 1.0)), 1.0);
}
`;

export const SHADER_UNIFORM_NAMES = [
  'u_share0',
  'u_share1',
  'u_share2',
  'u_share3',
  'u_tileLut',
  'u_watermark',
  'u_blueNoise',
  'u_shareIndex',
  'u_shareCount',
  'u_phase',
  'u_alphaL',
  'u_alphaC',
  'u_watermarkStrength',
  'u_redFlashGuard',
  'u_hasWatermark',
  'u_tileGrid',
  'u_uvJitter',
  'u_resolution',
  'u_blackout',
  'u_blackoutColor',
  'u_bypassUnscramble',
] as const;

export type ShaderUniformName = (typeof SHADER_UNIFORM_NAMES)[number];

/**
 * Pure TypeScript reference implementation mirroring `unscrambleTileUv` in `FRAGMENT_SHADER_SRC`.
 * Given a destination screen UV `(u, v)` in `[0, 1)` and an RGBA8 tile LUT (encoded via
 * `encodeTileLutRgba`), returns the exact source UV `(srcU, srcV)` in the scrambled texture.
 */
export function computeUnscrambledTileUv(
  u: number,
  v: number,
  tileLutRgba: Uint8Array,
  cols: number,
  rows: number,
  bypassUnscramble = false,
): [number, number] {
  if (bypassUnscramble || cols <= 0 || rows <= 0) {
    return [u, v];
  }
  const dstCol = Math.max(0, Math.min(cols - 1, Math.floor(u * cols)));
  const dstRow = Math.max(0, Math.min(rows - 1, Math.floor(v * rows)));
  const lutIdx = (dstRow * cols + dstCol) * 4;

  const rNorm = tileLutRgba[lutIdx] / 255;
  const gNorm = tileLutRgba[lutIdx + 1] / 255;
  const bNorm = tileLutRgba[lutIdx + 2] / 255;

  const bByte = Math.floor(bNorm * 255 + 0.5);
  const srcCol = Math.floor(rNorm * 255 + 0.5) + (bByte % 16) * 256;
  const srcRow = Math.floor(gNorm * 255 + 0.5) + Math.floor(bByte / 16) * 256;

  const fracU = u * cols - Math.floor(u * cols);
  const fracV = v * rows - Math.floor(v * rows);

  return [(srcCol + fracU) / cols, (srcRow + fracV) / rows];
}
