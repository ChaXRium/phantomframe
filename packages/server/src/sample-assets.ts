import { PNG } from 'pngjs';
import { type AssetInfo, SRGB_U8_TO_LINEAR, createPrng } from '@phantomframe/shared';

export const SAMPLE_ASSET_WIDTH = 512;
export const SAMPLE_ASSET_HEIGHT = 320;

export interface StoredAsset {
  info: AssetInfo;
  rgba: Uint8Array;
  /** Pre-computed linear RGB buffer (`width * height * 3`) eliminating per-request sRGB->Linear decode. */
  linearRgb: Float32Array;
}

/**
 * Converts an RGBA8 buffer to a packed linear-light Float32Array (`width * height * 3`)
 * once at asset registration time using the pre-computed `SRGB_U8_TO_LINEAR` LUT.
 */
export function rgbaToLinearRgb(rgba: Uint8Array, width: number, height: number): Float32Array {
  const pixelCount = width * height;
  const linearRgb = new Float32Array(pixelCount * 3);
  const lut = SRGB_U8_TO_LINEAR;
  for (let i = 0, src = 0, dst = 0; i < pixelCount; i++, src += 4, dst += 3) {
    linearRgb[dst] = lut[rgba[src]];
    linearRgb[dst + 1] = lut[rgba[src + 1]];
    linearRgb[dst + 2] = lut[rgba[src + 2]];
  }
  return linearRgb;
}

// ============================================================================
// Minimal crisp 5x7 bitmap font for sharp procedural artwork & decoy graphics
// ============================================================================

const BITMAP_FONT_5X7: Readonly<Record<string, readonly number[]>> = {
  ' ': [0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00],
  '-': [0x00, 0x00, 0x00, 0x1f, 0x00, 0x00, 0x00],
  '.': [0x00, 0x00, 0x00, 0x00, 0x00, 0x0c, 0x0c],
  '/': [0x01, 0x01, 0x02, 0x04, 0x08, 0x10, 0x10],
  ':': [0x00, 0x0c, 0x0c, 0x00, 0x0c, 0x0c, 0x00],
  '+': [0x00, 0x04, 0x04, 0x1f, 0x04, 0x04, 0x00],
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
};

function clampByte(v: number): number {
  return v <= 0 ? 0 : v >= 255 ? 255 : Math.round(v);
}

function blendPixel(
  buf: Uint8Array,
  width: number,
  height: number,
  x: number,
  y: number,
  r: number,
  g: number,
  b: number,
  alpha: number,
): void {
  const ix = Math.round(x);
  const iy = Math.round(y);
  if (ix < 0 || ix >= width || iy < 0 || iy >= height || alpha <= 0) return;
  const a = alpha >= 1 ? 1 : alpha;
  const off = (iy * width + ix) * 4;
  buf[off] = clampByte(buf[off] * (1 - a) + r * a);
  buf[off + 1] = clampByte(buf[off + 1] * (1 - a) + g * a);
  buf[off + 2] = clampByte(buf[off + 2] * (1 - a) + b * a);
  buf[off + 3] = 255;
}

function drawRect(
  buf: Uint8Array,
  width: number,
  height: number,
  x0: number,
  y0: number,
  w: number,
  h: number,
  r: number,
  g: number,
  b: number,
  alpha = 1,
): void {
  const xStart = Math.max(0, Math.floor(x0));
  const yStart = Math.max(0, Math.floor(y0));
  const xEnd = Math.min(width, Math.ceil(x0 + w));
  const yEnd = Math.min(height, Math.ceil(y0 + h));
  for (let y = yStart; y < yEnd; y++) {
    for (let x = xStart; x < xEnd; x++) {
      blendPixel(buf, width, height, x, y, r, g, b, alpha);
    }
  }
}

function drawRectOutline(
  buf: Uint8Array,
  width: number,
  height: number,
  x: number,
  y: number,
  w: number,
  h: number,
  thickness: number,
  r: number,
  g: number,
  b: number,
  alpha = 1,
): void {
  drawRect(buf, width, height, x, y, w, thickness, r, g, b, alpha);
  drawRect(buf, width, height, x, y + h - thickness, w, thickness, r, g, b, alpha);
  drawRect(buf, width, height, x, y + thickness, thickness, Math.max(0, h - 2 * thickness), r, g, b, alpha);
  drawRect(buf, width, height, x + w - thickness, y + thickness, thickness, Math.max(0, h - 2 * thickness), r, g, b, alpha);
}

function drawLine(
  buf: Uint8Array,
  width: number,
  height: number,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  r: number,
  g: number,
  b: number,
  alpha = 1,
  thickness = 1,
): void {
  const dx = x1 - x0;
  const dy = y1 - y0;
  const steps = Math.max(1, Math.ceil(Math.hypot(dx, dy) * 1.5));
  const half = (thickness - 1) * 0.5;
  for (let i = 0; i <= steps; i++) {
    const t = i / steps;
    const px = x0 + dx * t;
    const py = y0 + dy * t;
    if (thickness <= 1) {
      blendPixel(buf, width, height, px, py, r, g, b, alpha);
    } else {
      for (let oy = -Math.ceil(half); oy <= Math.ceil(half); oy++) {
        for (let ox = -Math.ceil(half); ox <= Math.ceil(half); ox++) {
          if (ox * ox + oy * oy <= (half + 0.5) * (half + 0.5)) {
            blendPixel(buf, width, height, px + ox, py + oy, r, g, b, alpha);
          }
        }
      }
    }
  }
}

function drawCircleOutline(
  buf: Uint8Array,
  width: number,
  height: number,
  cx: number,
  cy: number,
  radius: number,
  r: number,
  g: number,
  b: number,
  alpha = 1,
  thickness = 1.2,
): void {
  const minX = Math.max(0, Math.floor(cx - radius - thickness - 1));
  const maxX = Math.min(width - 1, Math.ceil(cx + radius + thickness + 1));
  const minY = Math.max(0, Math.floor(cy - radius - thickness - 1));
  const maxY = Math.min(height - 1, Math.ceil(cy + radius + thickness + 1));
  for (let y = minY; y <= maxY; y++) {
    for (let x = minX; x <= maxX; x++) {
      const dist = Math.abs(Math.hypot(x - cx, y - cy) - radius);
      if (dist <= thickness) {
        const cov = Math.max(0, 1 - dist / thickness);
        blendPixel(buf, width, height, x, y, r, g, b, alpha * cov);
      }
    }
  }
}

function drawText(
  buf: Uint8Array,
  width: number,
  height: number,
  text: string,
  startX: number,
  startY: number,
  scale: number,
  r: number,
  g: number,
  b: number,
  alpha = 1,
): void {
  const upper = text.toUpperCase();
  let cursorX = startX;
  for (let i = 0; i < upper.length; i++) {
    const glyph = BITMAP_FONT_5X7[upper[i]] ?? BITMAP_FONT_5X7[' '];
    for (let gy = 0; gy < 7; gy++) {
      const rowBits = glyph[gy];
      for (let gx = 0; gx < 5; gx++) {
        if ((rowBits & (1 << (4 - gx))) !== 0) {
          drawRect(
            buf,
            width,
            height,
            cursorX + gx * scale,
            startY + gy * scale,
            scale,
            scale,
            r,
            g,
            b,
            alpha,
          );
        }
      }
    }
    cursorX += 6 * scale;
  }
}

function measureTextWidth(text: string, scale: number): number {
  if (text.length === 0) return 0;
  return (text.length * 6 - 1) * scale;
}

// ============================================================================
// Artwork 1: "Cybernetic Observatory" (512x320)
// ============================================================================

export function generateObservatoryRgba(
  width = SAMPLE_ASSET_WIDTH,
  height = SAMPLE_ASSET_HEIGHT,
): Uint8Array {
  const buf = new Uint8Array(width * height * 4);
  const cx = width * 0.52;
  const cy = height * 0.48;
  const planetR = Math.min(width, height) * 0.25;

  // Light direction (normalized)
  const lx = -0.58;
  const ly = -0.46;
  const lz = 0.67;

  // 1. Deep space gradient + nebula bloom
  for (let y = 0; y < height; y++) {
    const ny = y / height;
    for (let x = 0; x < width; x++) {
      const nx = x / width;
      const dx1 = nx - 0.25;
      const dy1 = ny - 0.35;
      const neb1 = Math.exp(-(dx1 * dx1 * 7 + dy1 * dy1 * 9));

      const dx2 = nx - 0.78;
      const dy2 = ny - 0.68;
      const neb2 = Math.exp(-(dx2 * dx2 * 6 + dy2 * dy2 * 8));

      const r = 10 + 18 * ny + 72 * neb1 + 28 * neb2;
      const g = 14 + 26 * (1 - Math.abs(ny - 0.5)) + 34 * neb1 + 78 * neb2;
      const b = 34 + 46 * (1 - ny * 0.4) + 125 * neb1 + 115 * neb2;

      const off = (y * width + x) * 4;
      buf[off] = clampByte(r);
      buf[off + 1] = clampByte(g);
      buf[off + 2] = clampByte(b);
      buf[off + 3] = 255;
    }
  }

  // 2. Starfield + bright constellation stars
  const rand = createPrng(0x0b5e_7a01);
  for (let i = 0; i < 180; i++) {
    const sx = rand() * width;
    const sy = rand() * height;
    const bright = 0.35 + rand() * 0.65;
    const tint = rand();
    const sr = tint > 0.7 ? 255 : 185;
    const sg = tint > 0.4 ? 235 : 215;
    const sb = 255;
    blendPixel(buf, width, height, sx, sy, sr, sg, sb, bright);
    if (i < 18) {
      for (let d = 1; d <= 3; d++) {
        const fa = bright * (1 - d / 4) * 0.6;
        blendPixel(buf, width, height, sx - d, sy, sr, sg, sb, fa);
        blendPixel(buf, width, height, sx + d, sy, sr, sg, sb, fa);
        blendPixel(buf, width, height, sx, sy - d, sr, sg, sb, fa);
        blendPixel(buf, width, height, sx, sy + d, sr, sg, sb, fa);
      }
    }
  }

  // 3. Constellation reticle grid & arcs
  drawCircleOutline(buf, width, height, cx, cy, planetR * 1.95, 76, 200, 240, 0.22, 1.1);
  drawCircleOutline(buf, width, height, cx, cy, planetR * 2.45, 130, 140, 255, 0.14, 1.0);
  drawLine(buf, width, height, 28, cy, width - 28, cy, 80, 210, 255, 0.15, 1);
  drawLine(buf, width, height, cx, 24, cx, height - 24, 80, 210, 255, 0.15, 1);

  const constellation: Array<[number, number]> = [
    [68, 72],
    [116, 56],
    [152, 98],
    [118, 138],
    [76, 122],
  ];
  for (let i = 0; i < constellation.length - 1; i++) {
    drawLine(
      buf,
      width,
      height,
      constellation[i][0],
      constellation[i][1],
      constellation[i + 1][0],
      constellation[i + 1][1],
      110,
      230,
      255,
      0.45,
      1,
    );
  }
  for (const [px, py] of constellation) {
    drawCircleOutline(buf, width, height, px, py, 3.2, 220, 248, 255, 0.9, 1.4);
  }

  // 4. Orbital rings (back half, then planet sphere, then front half)
  const renderRingHalf = (frontHalf: boolean): void => {
    const tilt = -0.32;
    const cosT = Math.cos(tilt);
    const sinT = Math.sin(tilt);
    const innerR = planetR * 1.28;
    const outerR = planetR * 2.05;
    const minY = Math.max(0, Math.floor(cy - outerR));
    const maxY = Math.min(height - 1, Math.ceil(cy + outerR));
    const minX = Math.max(0, Math.floor(cx - outerR * 1.1));
    const maxX = Math.min(width - 1, Math.ceil(cx + outerR * 1.1));

    for (let y = minY; y <= maxY; y++) {
      for (let x = minX; x <= maxX; x++) {
        const dx = x - cx;
        const dy = y - cy;
        const rx = dx * cosT - dy * sinT;
        const ry = (dx * sinT + dy * cosT) * 3.1; // foreshortened ellipse
        if (frontHalf ? ry < 0 : ry >= 0) continue;

        const rDist = Math.hypot(rx, ry);
        if (rDist < innerR || rDist > outerR) continue;

        const u = (rDist - innerR) / (outerR - innerR);
        const bands = 0.55 + 0.45 * Math.sin(u * Math.PI * 10);
        const edgeFade = Math.sin(u * Math.PI);
        const a = Math.min(0.88, edgeFade * (0.35 + 0.55 * bands));

        const rr = 90 + 150 * u;
        const rg = 215 - 45 * u;
        const rb = 255 - 80 * (1 - bands);
        blendPixel(buf, width, height, x, y, rr, rg, rb, a);
      }
    }
  };

  renderRingHalf(false);

  // 5. Shaded luminous planet with atmospheric rim & banded surface
  const pMinX = Math.max(0, Math.floor(cx - planetR - 14));
  const pMaxX = Math.min(width - 1, Math.ceil(cx + planetR + 14));
  const pMinY = Math.max(0, Math.floor(cy - planetR - 14));
  const pMaxY = Math.min(height - 1, Math.ceil(cy + planetR + 14));
  for (let y = pMinY; y <= pMaxY; y++) {
    for (let x = pMinX; x <= pMaxX; x++) {
      const dx = (x - cx) / planetR;
      const dy = (y - cy) / planetR;
      const r2 = dx * dx + dy * dy;

      if (r2 > 1.0) {
        const dist = Math.sqrt(r2) - 1.0;
        if (dist < 0.22) {
          const halo = Math.exp(-dist * 15) * 0.55;
          blendPixel(buf, width, height, x, y, 70, 210, 255, halo);
        }
        continue;
      }

      const nz = Math.sqrt(Math.max(0, 1.0 - r2));
      const ndotl = Math.max(0, dx * lx + dy * ly + nz * lz);
      const halfX = lx;
      const halfY = ly;
      const halfZ = lz + 1;
      const hLen = Math.hypot(halfX, halfY, halfZ);
      const ndoth = Math.max(0, (dx * halfX + dy * halfY + nz * halfZ) / hLen);
      const spec = Math.pow(ndoth, 28) * 0.85;
      const rim = Math.pow(1 - nz, 2.6);

      const latBand =
        0.5 +
        0.3 * Math.sin(dy * 11 + Math.sin(dx * 5) * 0.7) +
        0.2 * Math.cos(dy * 23 - dx * 3);

      const baseR = 48 + 145 * latBand;
      const baseG = 95 + 115 * (1 - latBand * 0.5);
      const baseB = 185 + 65 * latBand;

      const lit = 0.16 + 0.88 * ndotl;
      const rr = baseR * lit + 255 * spec + 85 * rim;
      const rg = baseG * lit + 245 * spec + 225 * rim;
      const rb = baseB * lit + 255 * spec + 255 * rim;

      blendPixel(buf, width, height, x, y, rr, rg, rb, 1);
    }
  }

  renderRingHalf(true);

  // 6. Crisp geometric HUD frame & typography
  drawRectOutline(buf, width, height, 14, 14, width - 28, height - 28, 1, 90, 215, 255, 0.5);
  drawRect(buf, width, height, 22, 22, 10, 2, 120, 235, 255, 0.9);
  drawRect(buf, width, height, 22, 22, 2, 10, 120, 235, 255, 0.9);
  drawRect(buf, width, height, width - 32, height - 24, 10, 2, 120, 235, 255, 0.9);
  drawRect(buf, width, height, width - 24, height - 32, 2, 10, 120, 235, 255, 0.9);

  drawText(buf, width, height, 'OBSERVATORY // SECTOR 07', 26, 28, 2, 195, 242, 255, 0.92);
  drawText(buf, width, height, 'RA 14H 39M   DEC -60.8', 26, height - 38, 1, 130, 220, 245, 0.85);
  drawText(buf, width, height, 'ORBITAL TELEMETRY LOCKED', width - 178, height - 38, 1, 255, 208, 120, 0.85);

  return buf;
}

// ============================================================================
// Artwork 2: "Classified Architectural Blueprint" (512x320)
// ============================================================================

export function generateBlueprintRgba(
  width = SAMPLE_ASSET_WIDTH,
  height = SAMPLE_ASSET_HEIGHT,
): Uint8Array {
  const buf = new Uint8Array(width * height * 4);

  // 1. Cobalt engineering paper background + fine grid
  for (let y = 0; y < height; y++) {
    const vigY = Math.abs(y / height - 0.5);
    for (let x = 0; x < width; x++) {
      const vigX = Math.abs(x / width - 0.5);
      const vig = 1 - 0.25 * (vigX * vigX + vigY * vigY);
      const isMajor = x % 32 === 0 || y % 32 === 0;
      const isMinor = x % 8 === 0 || y % 8 === 0;

      let r = 16 * vig;
      let g = 52 * vig;
      let b = 128 * vig;

      if (isMajor) {
        r += 42;
        g += 74;
        b += 92;
      } else if (isMinor) {
        r += 14;
        g += 26;
        b += 36;
      }

      const off = (y * width + x) * 4;
      buf[off] = clampByte(r);
      buf[off + 1] = clampByte(g);
      buf[off + 2] = clampByte(b);
      buf[off + 3] = 255;
    }
  }

  // 2. Outer drafting border & title block
  drawRectOutline(buf, width, height, 12, 12, width - 24, height - 24, 2, 220, 242, 255, 0.92);
  drawRectOutline(buf, width, height, 17, 17, width - 34, height - 34, 1, 150, 210, 255, 0.65);

  // Title block bottom-right
  const tbW = 196;
  const tbH = 56;
  const tbX = width - 18 - tbW;
  const tbY = height - 18 - tbH;
  drawRect(buf, width, height, tbX, tbY, tbW, tbH, 10, 36, 98, 0.85);
  drawRectOutline(buf, width, height, tbX, tbY, tbW, tbH, 1, 215, 240, 255, 0.9);
  drawLine(buf, width, height, tbX, tbY + 22, tbX + tbW, tbY + 22, 180, 225, 255, 0.75, 1);
  drawText(buf, width, height, 'OPTICAL VAULT REV 4.2', tbX + 8, tbY + 7, 1, 235, 248, 255, 0.95);
  drawText(buf, width, height, 'SCALE 1:100   SHEET 01/04', tbX + 8, tbY + 30, 1, 165, 220, 255, 0.9);
  drawText(buf, width, height, 'STATUS: CLASSIFIED', tbX + 8, tbY + 42, 1, 255, 215, 110, 0.95);

  // 3. Plan view schematic (left half) — concentric dome & radial trusses
  const planCx = 152;
  const planCy = 156;
  drawCircleOutline(buf, width, height, planCx, planCy, 86, 232, 246, 255, 0.92, 1.5);
  drawCircleOutline(buf, width, height, planCx, planCy, 72, 170, 224, 255, 0.75, 1.1);
  drawCircleOutline(buf, width, height, planCx, planCy, 44, 215, 240, 255, 0.85, 1.2);
  drawCircleOutline(buf, width, height, planCx, planCy, 18, 255, 220, 130, 0.9, 1.3);

  for (let i = 0; i < 12; i++) {
    const a = (i * Math.PI) / 6;
    const x1 = planCx + Math.cos(a) * 18;
    const y1 = planCy + Math.sin(a) * 18;
    const x2 = planCx + Math.cos(a) * 86;
    const y2 = planCy + Math.sin(a) * 86;
    drawLine(buf, width, height, x1, y1, x2, y2, 185, 232, 255, 0.72, 1);
  }
  // Crosshair extensions
  drawLine(buf, width, height, planCx - 102, planCy, planCx + 102, planCy, 130, 200, 255, 0.45, 1);
  drawLine(buf, width, height, planCx, planCy - 102, planCx, planCy + 102, 130, 200, 255, 0.45, 1);

  // 4. Elevation schematic (right half) — architectural vault cutaway
  const baseX = 286;
  const baseY = 206;
  const elevW = 184;
  // Foundation & columns
  drawRectOutline(buf, width, height, baseX, baseY, elevW, 14, 1.5, 235, 248, 255, 0.92);
  drawRectOutline(buf, width, height, baseX + 18, baseY - 68, elevW - 36, 68, 1.4, 225, 244, 255, 0.9);
  for (let c = 0; c <= 4; c++) {
    const colX = baseX + 18 + ((elevW - 36) * c) / 4;
    drawLine(buf, width, height, colX, baseY - 68, colX, baseY, 175, 225, 255, 0.8, 1);
  }
  // Parabolic dome ribs
  const domeCx = baseX + elevW * 0.5;
  const domeY = baseY - 68;
  const domeRx = (elevW - 36) * 0.5;
  const domeRy = 58;
  const segs = 36;
  for (let s = 0; s < segs; s++) {
    const a0 = Math.PI + (s / segs) * Math.PI;
    const a1 = Math.PI + ((s + 1) / segs) * Math.PI;
    drawLine(
      buf,
      width,
      height,
      domeCx + Math.cos(a0) * domeRx,
      domeY + Math.sin(a0) * domeRy,
      domeCx + Math.cos(a1) * domeRx,
      domeY + Math.sin(a1) * domeRy,
      240,
      250,
      255,
      0.95,
      1.6,
    );
    drawLine(
      buf,
      width,
      height,
      domeCx + Math.cos(a0) * (domeRx * 0.78),
      domeY + Math.sin(a0) * (domeRy * 0.78),
      domeCx + Math.cos(a1) * (domeRx * 0.78),
      domeY + Math.sin(a1) * (domeRy * 0.78),
      155,
      215,
      255,
      0.65,
      1,
    );
  }
  // Elevation dimension callouts
  drawLine(buf, width, height, baseX + elevW + 12, domeY - domeRy, baseX + elevW + 12, baseY + 14, 255, 215, 115, 0.85, 1);
  drawLine(buf, width, height, baseX + elevW + 8, domeY - domeRy, baseX + elevW + 16, domeY - domeRy, 255, 215, 115, 0.85, 1);
  drawLine(buf, width, height, baseX + elevW + 8, baseY + 14, baseX + elevW + 16, baseY + 14, 255, 215, 115, 0.85, 1);

  // 5. Crisp callout typography
  drawText(buf, width, height, 'BLUEPRINT // PHANTOMFRAME VAULT', 28, 26, 2, 238, 249, 255, 0.96);
  drawText(buf, width, height, 'FIG 1: PLAN AXIS', 96, 258, 1, 195, 235, 255, 0.9);
  drawText(buf, width, height, 'FIG 2: SECTION EL +42.0M', 302, 228, 1, 255, 222, 130, 0.95);
  drawText(buf, width, height, 'CONFIDENTIAL - DO NOT REPRODUCE', 28, height - 34, 1, 255, 188, 120, 0.92);

  return buf;
}

// ============================================================================
// Artwork 3: "Neon Botanical Specimen" (512x320)
// ============================================================================

export function generateBotanicalRgba(
  width = SAMPLE_ASSET_WIDTH,
  height = SAMPLE_ASSET_HEIGHT,
): Uint8Array {
  const buf = new Uint8Array(width * height * 4);
  const cx = width * 0.5;
  const cy = height * 0.49;
  const maxR = Math.min(width, height) * 0.42;

  for (let y = 0; y < height; y++) {
    const ny = (y - cy) / maxR;
    for (let x = 0; x < width; x++) {
      const nx = (x - cx) / maxR;
      const r = Math.hypot(nx, ny);
      const theta = Math.atan2(ny, nx);

      // Deep emerald-obsidian backdrop
      const bgGlow = Math.exp(-r * r * 1.1);
      let cr = 12 + 22 * bgGlow;
      let cg = 24 + 46 * bgGlow;
      let cb = 28 + 54 * bgGlow;

      // Outer luminous teal/emerald leaves (7-fold symmetry)
      const outerWave = 0.72 + 0.28 * Math.cos(7 * theta + 0.4);
      if (r < outerWave) {
        const u = r / outerWave;
        const vein = 0.5 + 0.5 * Math.sin(7 * theta * 4 + u * 8);
        const shade = Math.pow(1 - u, 0.45) * (0.65 + 0.35 * vein);
        cr = cr * 0.3 + (24 + 55 * u) * shade;
        cg = cg * 0.3 + (165 + 80 * (1 - u)) * shade;
        cb = cb * 0.3 + (195 + 55 * vein) * shade;
      }

      // Mid vibrant neon magenta-violet petals (5-fold symmetry)
      const midWave = 0.52 + 0.24 * Math.cos(5 * theta - 0.3);
      if (r < midWave) {
        const u = r / midWave;
        const edge = Math.pow(Math.sin(u * Math.PI), 0.55);
        const rib = 0.5 + 0.5 * Math.cos(5 * theta * 3);
        const blend = Math.min(1, 0.85 * edge + 0.15);
        const pr = 225 * (0.55 + 0.45 * rib) + 30 * u;
        const pg = 42 + 95 * (1 - u) * rib;
        const pb = 185 + 65 * (1 - u);
        cr = cr * (1 - blend) + pr * blend;
        cg = cg * (1 - blend) + pg * blend;
        cb = cb * (1 - blend) + pb * blend;
      }

      // Inner warm amber & saturated-crimson stamen core (tests red-flash guard!)
      const coreWave = 0.26 + 0.08 * Math.cos(9 * theta);
      if (r < coreWave) {
        const u = r / coreWave;
        const coreR = 242;
        const coreG = 38 + 165 * Math.pow(1 - u, 1.3);
        const coreB = 46 + 40 * (1 - u);
        const blend = Math.min(1, 1 - u * 0.2);
        cr = cr * (1 - blend) + coreR * blend;
        cg = cg * (1 - blend) + coreG * blend;
        cb = cb * (1 - blend) + coreB * blend;
      }

      // Central golden pistil glow
      if (r < 0.09) {
        const gGlow = 1 - r / 0.09;
        cr = cr * (1 - gGlow) + 255 * gGlow;
        cg = cg * (1 - gGlow) + 235 * gGlow;
        cb = cb * (1 - gGlow) + 120 * gGlow;
      }

      const off = (y * width + x) * 4;
      buf[off] = clampByte(cr);
      buf[off + 1] = clampByte(cg);
      buf[off + 2] = clampByte(cb);
      buf[off + 3] = 255;
    }
  }

  // Specular botanical dewdrop accents & frame
  const drops: Array<[number, number, number]> = [
    [cx - 72, cy - 42, 4.5],
    [cx + 68, cy - 34, 3.8],
    [cx + 42, cy + 58, 4.2],
    [cx - 56, cy + 52, 3.5],
  ];
  for (const [dx, dy, dr] of drops) {
    drawCircleOutline(buf, width, height, dx, dy, dr, 240, 255, 252, 0.85, 1.3);
    blendPixel(buf, width, height, dx - 1, dy - 1, 255, 255, 255, 0.95);
  }

  drawRectOutline(buf, width, height, 14, 14, width - 28, height - 28, 1, 110, 235, 200, 0.55);
  drawText(buf, width, height, 'BOTANICAL // SPECIMEN 09', 26, 26, 2, 205, 255, 235, 0.92);
  drawText(buf, width, height, 'CHROMATIC METAMER & RED-FLASH GUARD TEST', 26, height - 34, 1, 255, 215, 165, 0.88);

  return buf;
}

// ============================================================================
// Procedural Decoy PNG ("PROTECTED BY PHANTOMFRAME — SCRAPING BLOCKED")
// ============================================================================

export function generateDecoyRgba(
  width = SAMPLE_ASSET_WIDTH,
  height = SAMPLE_ASSET_HEIGHT,
  label = 'PROTECTED BY PHANTOMFRAME',
): Uint8Array {
  const buf = new Uint8Array(width * height * 4);

  // Dark slate-crimson background with diagonal caution stripes in outer border
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const inBorder = x < 18 || x >= width - 18 || y < 18 || y >= height - 18;
      let r = 18;
      let g = 14;
      let b = 24;

      if (inBorder) {
        const stripe = ((x + y) >> 4) & 1;
        if (stripe === 0) {
          r = 185;
          g = 34;
          b = 46;
        } else {
          r = 28;
          g = 22;
          b = 30;
        }
      } else {
        const dx = (x - width * 0.5) / width;
        const dy = (y - height * 0.5) / height;
        const glow = Math.exp(-(dx * dx * 6 + dy * dy * 8));
        r = 22 + 52 * glow;
        g = 14 + 12 * glow;
        b = 26 + 22 * glow;
      }

      const off = (y * width + x) * 4;
      buf[off] = clampByte(r);
      buf[off + 1] = clampByte(g);
      buf[off + 2] = clampByte(b);
      buf[off + 3] = 255;
    }
  }

  // Inner frame
  drawRectOutline(buf, width, height, 26, 26, width - 52, height - 52, 2, 235, 70, 82, 0.9);

  // Central shield / prohibition emblem
  const emX = width * 0.5;
  const emY = 92;
  drawCircleOutline(buf, width, height, emX, emY, 32, 245, 82, 92, 0.95, 3.2);
  drawLine(buf, width, height, emX - 22, emY - 22, emX + 22, emY + 22, 245, 82, 92, 0.95, 3.2);
  drawRectOutline(buf, width, height, emX - 14, emY - 9, 28, 18, 2, 245, 225, 225, 0.85);
  drawCircleOutline(buf, width, height, emX, emY, 5, 245, 225, 225, 0.85, 1.5);

  // Bold centered text lines
  const line1 = label.toUpperCase();
  const scale1 = 2;
  const w1 = measureTextWidth(line1, scale1);
  drawText(
    buf,
    width,
    height,
    line1,
    Math.max(32, Math.floor((width - w1) / 2)),
    152,
    scale1,
    255,
    244,
    246,
    0.98,
  );

  const line2 = 'SCRAPING BLOCKED';
  const scale2 = 3;
  const w2 = measureTextWidth(line2, scale2);
  drawText(
    buf,
    width,
    height,
    line2,
    Math.max(32, Math.floor((width - w2) / 2)),
    184,
    scale2,
    255,
    92,
    98,
    0.98,
  );

  const line3 = 'DECOY PAYLOAD - DIRECT IMAGE ACCESS DENIED';
  const scale3 = 1;
  const w3 = measureTextWidth(line3, scale3);
  drawText(
    buf,
    width,
    height,
    line3,
    Math.max(32, Math.floor((width - w3) / 2)),
    236,
    scale3,
    225,
    185,
    190,
    0.9,
  );

  return buf;
}

export function encodeRgbaToPng(rgba: Uint8Array, width: number, height: number): Buffer {
  const png = new PNG({ width, height });
  png.data = Buffer.from(rgba.buffer, rgba.byteOffset, rgba.byteLength);
  return PNG.sync.write(png, { colorType: 6 });
}

// ============================================================================
// Sample Asset Registry
// ============================================================================

export class AssetRegistry {
  private readonly assets = new Map<string, StoredAsset>();
  private decoyPngCache: Buffer | null = null;
  private decoyRgbaCache: Uint8Array | null = null;

  constructor() {
    this.registerBuiltInSamples();
  }

  private registerBuiltInSamples(): void {
    this.registerAsset(
      {
        id: 'observatory',
        title: 'Cybernetic Observatory',
        width: SAMPLE_ASSET_WIDTH,
        height: SAMPLE_ASSET_HEIGHT,
        description:
          'Deep space orbital observatory with luminous ringed planet, constellation grid, and specular shading.',
      },
      generateObservatoryRgba(SAMPLE_ASSET_WIDTH, SAMPLE_ASSET_HEIGHT),
    );

    this.registerAsset(
      {
        id: 'blueprint',
        title: 'Classified Architectural Blueprint',
        width: SAMPLE_ASSET_WIDTH,
        height: SAMPLE_ASSET_HEIGHT,
        description:
          'High-contrast cobalt technical blueprint with fine wireframe schematics and crisp typography.',
      },
      generateBlueprintRgba(SAMPLE_ASSET_WIDTH, SAMPLE_ASSET_HEIGHT),
    );

    this.registerAsset(
      {
        id: 'botanical',
        title: 'Neon Botanical Specimen',
        width: SAMPLE_ASSET_WIDTH,
        height: SAMPLE_ASSET_HEIGHT,
        description:
          'Vibrant neon organic petals with high-saturation highlights to validate chromatic metamers and red-flash guards.',
      },
      generateBotanicalRgba(SAMPLE_ASSET_WIDTH, SAMPLE_ASSET_HEIGHT),
    );
  }

  registerAsset(info: AssetInfo, rgba: Uint8Array): void {
    const expected = info.width * info.height * 4;
    if (rgba.byteLength !== expected) {
      throw new RangeError(
        `Asset "${info.id}" RGBA buffer length (${rgba.byteLength}) must equal width*height*4 (${expected})`,
      );
    }
    const linearRgb = rgbaToLinearRgb(rgba, info.width, info.height);
    this.assets.set(info.id, { info: { ...info }, rgba, linearRgb });
  }

  getAsset(id: string): StoredAsset | undefined {
    return this.assets.get(id);
  }

  listAssets(): AssetInfo[] {
    return Array.from(this.assets.values(), (entry) => ({ ...entry.info }));
  }

  getDecoyRgba(): Uint8Array {
    if (!this.decoyRgbaCache) {
      this.decoyRgbaCache = generateDecoyRgba(SAMPLE_ASSET_WIDTH, SAMPLE_ASSET_HEIGHT);
    }
    return this.decoyRgbaCache;
  }

  getDecoyPng(): Buffer {
    if (!this.decoyPngCache) {
      this.decoyPngCache = encodeRgbaToPng(
        this.getDecoyRgba(),
        SAMPLE_ASSET_WIDTH,
        SAMPLE_ASSET_HEIGHT,
      );
    }
    return this.decoyPngCache;
  }
}
