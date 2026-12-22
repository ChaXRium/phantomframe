import { describe, expect, it } from 'vitest';
import {
  FRAME_HEADER_BYTES,
  FrameOpcode,
  PROTOCOL_MAGIC_0,
  PROTOCOL_MAGIC_1,
  REC709_LUMA,
  U_BY,
  applyPedestal,
  applyStreamMask,
  base64UrlToBytes,
  bytesToBase64Url,
  computeTMaxBY,
  createPrng,
  decodeFrame,
  encodeFrame,
  encodeTileLutRgba,
  generateTilePermutation,
  hashStringToSeed,
  invertTilePermutation,
  isSaturatedRed,
  symmetricGamutClamp,
  toLinear,
  toLinearRgb,
  toSrgb,
  toSrgbRgb,
} from '../src/index.js';

describe('@phantomframe/shared color-math', () => {
  it('round-trips sRGB <-> Linear EOTF accurately across [0, 1]', () => {
    const samples = [0, 0.01, 0.04045, 0.05, 0.18, 0.5, 0.73, 0.99, 1];
    for (const s of samples) {
      const lin = toLinear(s);
      const back = toSrgb(lin);
      expect(back).toBeCloseTo(s, 6);
    }
    const [lr, lg, lb] = toLinearRgb(0.2, 0.5, 0.8);
    const [sr, sg, sb] = toSrgbRgb(lr, lg, lb);
    expect(sr).toBeCloseTo(0.2, 6);
    expect(sg).toBeCloseTo(0.5, 6);
    expect(sb).toBeCloseTo(0.8, 6);
  });

  it('verifies U_BY is isoluminant under Rec.709 luminance weights', () => {
    const dot =
      REC709_LUMA[0] * U_BY[0] +
      REC709_LUMA[1] * U_BY[1] +
      REC709_LUMA[2] * U_BY[2];
    expect(Math.abs(dot)).toBeLessThan(1e-5);
  });

  it('enforces exact zero-ghosting invariant in symmetricGamutClamp', () => {
    const colors: Array<[number, number, number]> = [
      [0.06, 0.06, 0.06],
      [0.12, 0.5, 0.94],
      [0.5, 0.5, 0.5],
      [0.98, 0.02, 0.5],
      [0.0, 1.0, 0.5],
    ];
    const deltas: Array<[number, number, number]> = [
      [0.8, -0.4, 0.6],
      [-0.5, 0.9, -0.7],
      [0.0, 0.0, 0.0],
      [-0.07782 * 0.9, -0.07782 * 0.9, 0.9],
    ];

    for (const [lr, lg, lb] of colors) {
      for (const [dr, dg, db] of deltas) {
        const [sr, sg, sb] = symmetricGamutClamp(lr, lg, lb, dr, dg, db);
        const pos = [lr + sr, lg + sg, lb + sb];
        const neg = [lr - sr, lg - sg, lb - sb];
        const base = [lr, lg, lb];

        for (let c = 0; c < 3; c++) {
          expect(pos[c]).toBeGreaterThanOrEqual(-1e-9);
          expect(pos[c]).toBeLessThanOrEqual(1 + 1e-9);
          expect(neg[c]).toBeGreaterThanOrEqual(-1e-9);
          expect(neg[c]).toBeLessThanOrEqual(1 + 1e-9);
          expect(0.5 * (pos[c] + neg[c])).toBeCloseTo(base[c], 12);
        }
      }
    }
  });

  it('computes safe pedestal, BY excursion, and saturated-red guard', () => {
    expect(applyPedestal(0, 0.06)).toBeCloseTo(0.06, 8);
    expect(applyPedestal(1, 0.06)).toBeCloseTo(0.94, 8);
    expect(applyPedestal(0.5, 0.06)).toBeCloseTo(0.5, 8);

    const tMax = computeTMaxBY(0.5, 0.5, 0.5);
    expect(tMax).toBeCloseTo(0.5, 6);
    expect(0.5 + tMax * U_BY[2]).toBeLessThanOrEqual(1);
    expect(0.5 - tMax * U_BY[2]).toBeGreaterThanOrEqual(0);

    expect(isSaturatedRed(0.9, 0.05, 0.05)).toBe(true);
    expect(isSaturatedRed(0.5, 0.5, 0.5)).toBe(false);
    expect(isSaturatedRed(0.0, 0.0, 0.0)).toBe(false);
  });
});

describe('@phantomframe/shared protocol', () => {
  it('encodes and decodes binary frames cleanly', () => {
    const payload = new Uint8Array([1, 2, 3, 4, 250, 255]);
    const encoded = encodeFrame(FrameOpcode.SHARE_CHUNK, payload, 42, 0x03);

    expect(encoded.byteLength).toBe(FRAME_HEADER_BYTES + payload.byteLength);
    expect(encoded[0]).toBe(PROTOCOL_MAGIC_0);
    expect(encoded[1]).toBe(PROTOCOL_MAGIC_1);

    const decoded = decodeFrame(encoded);
    expect(decoded.opcode).toBe(FrameOpcode.SHARE_CHUNK);
    expect(decoded.flags).toBe(0x03);
    expect(decoded.seq).toBe(42);
    expect(Array.from(decoded.payload)).toEqual(Array.from(payload));
  });

  it('rejects invalid magic, truncated frames, and unknown opcodes', () => {
    expect(() => decodeFrame(new Uint8Array(4))).toThrow();

    const badMagic = encodeFrame(FrameOpcode.REVOKE, new Uint8Array([9]));
    badMagic[0] = 0x00;
    expect(() => decodeFrame(badMagic)).toThrow(/magic/i);

    const truncated = encodeFrame(FrameOpcode.TILE_LUT, new Uint8Array([1, 2, 3, 4])).subarray(0, 14);
    expect(() => decodeFrame(truncated)).toThrow(/mismatch/i);

    const badOpcode = encodeFrame(FrameOpcode.TILE_LUT, new Uint8Array([1]));
    badOpcode[2] = 0xff;
    expect(() => decodeFrame(badOpcode)).toThrow(/opcode/i);
  });
});

describe('@phantomframe/shared crypto-utils', () => {
  it('generates deterministic invertible tile permutations and RGBA LUTs', () => {
    const seed = hashStringToSeed('phantomframe-session-42');
    const cols = 8;
    const rows = 6;
    const count = cols * rows;

    const perm = generateTilePermutation(count, seed);
    const perm2 = generateTilePermutation(count, seed);
    expect(Array.from(perm)).toEqual(Array.from(perm2));

    const inv = invertTilePermutation(perm);
    for (let i = 0; i < count; i++) {
      expect(inv[perm[i]]).toBe(i);
      expect(perm[inv[i]]).toBe(i);
    }

    const lut = encodeTileLutRgba(inv, cols, rows);
    expect(lut.byteLength).toBe(count * 4);
    for (let dstIdx = 0; dstIdx < count; dstIdx++) {
      const srcIdx = inv[dstIdx];
      const off = dstIdx * 4;
      expect(lut[off]).toBe(srcIdx % cols);
      expect(lut[off + 1]).toBe(Math.floor(srcIdx / cols));
      expect(lut[off + 2]).toBe(0);
      expect(lut[off + 3]).toBe(255);
    }
  });

  it('round-trips stream masking and base64url encoding', () => {
    const rand = createPrng(123456);
    const original = new Uint8Array(257);
    for (let i = 0; i < original.length; i++) {
      original[i] = Math.floor(rand() * 256);
    }

    const masked = applyStreamMask(original, 0xdeadbeef);
    expect(Array.from(masked)).not.toEqual(Array.from(original));
    const unmasked = applyStreamMask(masked, 0xdeadbeef);
    expect(Array.from(unmasked)).toEqual(Array.from(original));

    for (const sample of [new Uint8Array([]), new Uint8Array([0]), new Uint8Array([1, 2]), original]) {
      const b64 = bytesToBase64Url(sample);
      expect(b64).not.toMatch(/[+/=]/);
      expect(Array.from(base64UrlToBytes(b64))).toEqual(Array.from(sample));
    }
  });
});
