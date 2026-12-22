/**
 * GLSL ES 3.00 shaders and exact tile-LUT UV unscrambling math for PhantomFrame's
 * hardened WebGL2 temporal visual-cryptography renderer.
 *
 * v2 Watermark-Free Pipeline + GLSL Optical Aperture ("Spotlight Lens"):
 * - Zero watermark texture sampling or per-pixel sRGB<->Linear cancellation overhead.
 * - Optional aspect-corrected radial optical aperture that renders active temporal shares
 *   only inside the user's live pointer/touch spotlight and fades everything outside to pure black.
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

uniform int   u_shareIndex;
uniform vec2  u_tileGrid;          // (cols, rows)
uniform float u_blackout;          // > 0.5 renders solid blackout color
uniform vec3  u_blackoutColor;     // RGB blackout fill
uniform float u_bypassUnscramble;  // default 0.0; > 0.5 only for debug wire-tile inspector

// GLSL Optical Aperture ("Spotlight Lens")
uniform float u_apertureEnabled;   // 0.0 = full frame, 1.0 = spotlight lens active
uniform vec2  u_aperturePos;       // normalized UV [0..1]
uniform float u_apertureRadius;    // spotlight radius in normalized height units (e.g. 0.26)
uniform float u_aspect;            // canvas width / height

out vec4 fragColor;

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

  if (u_apertureEnabled > 0.5) {
    vec2 delta = v_uv - u_aperturePos;
    delta.x *= max(u_aspect, 0.0001);
    float dist = length(delta);
    float radius = max(u_apertureRadius, 0.01);
    float feather = max(radius * 0.28, 0.02);
    float lensMask = 1.0 - smoothstep(radius - feather, radius, dist);
    s = mix(vec3(0.0), s, lensMask);
  }

  fragColor = vec4(s, 1.0);
}
`;

export const SHADER_UNIFORM_NAMES = [
  'u_share0',
  'u_share1',
  'u_share2',
  'u_share3',
  'u_tileLut',
  'u_shareIndex',
  'u_tileGrid',
  'u_blackout',
  'u_blackoutColor',
  'u_bypassUnscramble',
  'u_apertureEnabled',
  'u_aperturePos',
  'u_apertureRadius',
  'u_aspect',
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
