import { createCipheriv } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  aes128CtrCrypt,
  createEncryptedLoopFmp4,
  extractBoxPayload,
  findIsoBoxes,
  inspectIsoBoxes,
  W3C_COMMON_PSSH_SYSTEM_ID,
} from '../src/fmp4-cenc.js';

function hexToBytes(hex: string): Uint8Array {
  const clean = hex.replace(/\s+/g, '');
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

describe('aes128CtrCrypt (pure-TS AES-128-CTR)', () => {
  it('matches the official NIST SP 800-38A Section F.5.1 AES-128 CTR test vector', () => {
    const key = hexToBytes('2b7e151628aed2a6abf7158809cf4f3c');
    const iv = hexToBytes('f0f1f2f3f4f5f6f7f8f9fafbfcfdfeff');
    const plaintext = hexToBytes(
      '6bc1bee22e409f96e93d7e117393172a' +
        'ae2d8a571e03ac9c9eb76fac45af8e51' +
        '30c81c46a35ce411e5fbc1191a0a52ef' +
        'f69f2445df4f9b17ad2b417be66c3710',
    );
    const expectedCiphertext = hexToBytes(
      '874d6191b620e3261bef6864990db6ce' +
        '9806f66b7970fdff8617187bb9fffdff' +
        '5ae4df3edbd5d35e5b4f09020db03eab' +
        '1e031dda2fbe03d1792170a0f3009cee',
    );

    const encrypted = aes128CtrCrypt(key, iv, plaintext);
    expect(bytesToHex(encrypted)).toBe(bytesToHex(expectedCiphertext));

    const decrypted = aes128CtrCrypt(key, iv, encrypted);
    expect(bytesToHex(decrypted)).toBe(bytesToHex(plaintext));
  });

  it('round-trips arbitrary lengths and matches Node OpenSSL aes-128-ctr', () => {
    const key = hexToBytes('00112233445566778899aabbccddeeff');
    const iv16 = hexToBytes('0102030405060708090a0b0c0d0e0f10');

    for (const len of [0, 1, 7, 15, 16, 17, 31, 32, 33, 257]) {
      const data = new Uint8Array(len);
      for (let i = 0; i < len; i++) {
        data[i] = (i * 37 + 13) & 0xff;
      }

      const pureEncrypted = aes128CtrCrypt(key, iv16, data);
      const nodeCipher = createCipheriv('aes-128-ctr', key, iv16);
      const nodeEncrypted = new Uint8Array(
        Buffer.concat([nodeCipher.update(data), nodeCipher.final()]),
      );

      expect(bytesToHex(pureEncrypted)).toBe(bytesToHex(nodeEncrypted));

      const pureDecrypted = aes128CtrCrypt(key, iv16, pureEncrypted);
      expect(bytesToHex(pureDecrypted)).toBe(bytesToHex(data));
    }
  });

  it('supports 8-byte CENC IVs with zero-initialized 64-bit big-endian block counter', () => {
    const key = hexToBytes('00112233445566778899aabbccddeeff');
    const iv8 = hexToBytes('a1b2c3d4e5f60718');
    const iv16Equivalent = hexToBytes('a1b2c3d4e5f607180000000000000000');
    const data = new Uint8Array(100).map((_, i) => (i * 11) & 0xff);

    const enc8 = aes128CtrCrypt(key, iv8, data);
    const enc16 = aes128CtrCrypt(key, iv16Equivalent, data);
    expect(bytesToHex(enc8)).toBe(bytesToHex(enc16));
    expect(bytesToHex(aes128CtrCrypt(key, iv8, enc8))).toBe(bytesToHex(data));
  });

  it('rejects invalid key or iv sizes', () => {
    expect(() =>
      aes128CtrCrypt(new Uint8Array(15), new Uint8Array(16), new Uint8Array(4)),
    ).toThrow(RangeError);
    expect(() =>
      aes128CtrCrypt(new Uint8Array(16), new Uint8Array(12), new Uint8Array(4)),
    ).toThrow(RangeError);
  });
});

describe('createEncryptedLoopFmp4 & inspectIsoBoxes', () => {
  const kid = hexToBytes('11223344556677889900aabbccddeeff');
  const key = hexToBytes('fedcba98765432100123456789abcdef');
  const iv = hexToBytes('0f1e2d3c4b5a69788796a5b4c3d2e1f0');

  it('produces valid top-level boxes (ftyp, moov, moof, mdat) and required CENC boxes', () => {
    const result = createEncryptedLoopFmp4({
      kid,
      key,
      iv,
      width: 64,
      height: 64,
      durationMs: 1000,
    });

    expect(result.mimeType).toBe('video/mp4; codecs="avc1.42E01E"');
    expect(result.kidHex).toBe('11223344556677889900aabbccddeeff');
    expect(result.combined.byteLength).toBe(
      result.initSegment.byteLength + result.mediaSegment.byteLength,
    );

    const topBoxes = inspectIsoBoxes(result.combined);
    expect(topBoxes.map((b) => b.type)).toEqual(['ftyp', 'moov', 'moof', 'mdat']);

    const initBoxes = inspectIsoBoxes(result.initSegment);
    expect(initBoxes.map((b) => b.type)).toEqual(['ftyp', 'moov']);

    const mediaBoxes = inspectIsoBoxes(result.mediaSegment);
    expect(mediaBoxes.map((b) => b.type)).toEqual(['moof', 'mdat']);

    // Verify all required encryption & media boxes exist inside the hierarchy
    for (const requiredType of [
      'mvhd',
      'trak',
      'tkhd',
      'mdia',
      'mdhd',
      'hdlr',
      'minf',
      'vmhd',
      'dinf',
      'stbl',
      'stsd',
      'encv',
      'avcC',
      'sinf',
      'frma',
      'schm',
      'schi',
      'tenc',
      'mvex',
      'trex',
      'pssh',
      'mfhd',
      'traf',
      'tfhd',
      'tfdt',
      'trun',
      'saiz',
      'saio',
      'senc',
    ]) {
      expect(
        findIsoBoxes(topBoxes, requiredType).length,
        `expected box "${requiredType}" to be present`,
      ).toBeGreaterThanOrEqual(1);
    }

    // Verify PSSH v1 carries W3C Common SystemID + our exact KID
    const psshBox = findIsoBoxes(topBoxes, 'pssh')[0];
    const psshPayload = extractBoxPayload(result.combined, psshBox);
    expect(psshPayload[0]).toBe(1); // version 1
    expect(bytesToHex(psshPayload.subarray(4, 20))).toBe(
      bytesToHex(W3C_COMMON_PSSH_SYSTEM_ID),
    );
    const psshView = new DataView(
      psshPayload.buffer,
      psshPayload.byteOffset,
      psshPayload.byteLength,
    );
    expect(psshView.getUint32(20, false)).toBe(1); // KID count = 1
    expect(bytesToHex(psshPayload.subarray(24, 40))).toBe(bytesToHex(kid));

    // Verify schm scheme_type === 'cenc'
    const schmBox = findIsoBoxes(topBoxes, 'schm')[0];
    const schmPayload = extractBoxPayload(result.combined, schmBox);
    const schemeType = String.fromCharCode(...schmPayload.subarray(4, 8));
    expect(schemeType).toBe('cenc');

    // Verify tenc sets isProtected=1, ivSize=16, default_KID=kid
    const tencBox = findIsoBoxes(topBoxes, 'tenc')[0];
    const tencPayload = extractBoxPayload(result.combined, tencBox);
    expect(tencPayload[6]).toBe(1); // default_isProtected
    expect(tencPayload[7]).toBe(16); // default_Per_Sample_IV_Size
    expect(bytesToHex(tencPayload.subarray(8, 24))).toBe(bytesToHex(kid));

    // Verify trun data_offset points exactly from moof start to mdat payload
    const moofBox = topBoxes[2];
    const mdatBox = topBoxes[3];
    const trunBox = findIsoBoxes(topBoxes, 'trun')[0];
    const trunPayload = extractBoxPayload(result.combined, trunBox);
    const trunView = new DataView(
      trunPayload.buffer,
      trunPayload.byteOffset,
      trunPayload.byteLength,
    );
    const trunDataOffset = trunView.getInt32(8, false);
    expect(moofBox.offset + trunDataOffset).toBe(mdatBox.offset + mdatBox.headerSize);

    // Verify saio offset points directly to IV bytes inside senc
    const saioBox = findIsoBoxes(topBoxes, 'saio')[0];
    const saioPayload = extractBoxPayload(result.combined, saioBox);
    const saioView = new DataView(
      saioPayload.buffer,
      saioPayload.byteOffset,
      saioPayload.byteLength,
    );
    const saioOffsetFromMoof = saioView.getUint32(8, false);
    const ivAtSaio = result.combined.subarray(
      moofBox.offset + saioOffsetFromMoof,
      moofBox.offset + saioOffsetFromMoof + 16,
    );
    expect(bytesToHex(ivAtSaio)).toBe(bytesToHex(iv));
  });

  it('encrypts mdat payload so it differs from plaintext and decrypts cleanly with (key, iv)', () => {
    const result = createEncryptedLoopFmp4({
      kid,
      key,
      iv,
      width: 64,
      height: 64,
    });

    const topBoxes = inspectIsoBoxes(result.combined);
    const mdatBox = findIsoBoxes(topBoxes, 'mdat')[0];
    const encryptedMdat = extractBoxPayload(result.combined, mdatBox);

    expect(encryptedMdat.byteLength).toBe(result.plaintextSample.byteLength);
    // Ciphertext must differ from plaintext
    expect(bytesToHex(encryptedMdat)).not.toBe(bytesToHex(result.plaintextSample));

    // Decrypting mdat payload with (key, iv) recovers exact plaintext H.264 AVCC IDR frame
    const decrypted = aes128CtrCrypt(key, iv, encryptedMdat);
    expect(bytesToHex(decrypted)).toBe(bytesToHex(result.plaintextSample));

    // Verify plaintext starts with valid 4-byte AVCC NAL length + H.264 IDR NAL header (0x65)
    const nalView = new DataView(
      decrypted.buffer,
      decrypted.byteOffset,
      decrypted.byteLength,
    );
    const nalLen = nalView.getUint32(0, false);
    expect(nalLen).toBe(decrypted.byteLength - 4);
    expect(decrypted[4]).toBe(0x65);
  });

  it('supports non-multiple-of-16 dimensions, 8-byte IVs, and auto-generated default IVs', () => {
    const iv8 = hexToBytes('0102030405060708');
    const r1 = createEncryptedLoopFmp4({
      kid,
      key,
      iv: iv8,
      width: 100,
      height: 70,
      durationMs: 2500,
    });
    const mdat1 = extractBoxPayload(
      r1.combined,
      findIsoBoxes(inspectIsoBoxes(r1.combined), 'mdat')[0],
    );
    expect(bytesToHex(aes128CtrCrypt(key, iv8, mdat1))).toBe(
      bytesToHex(r1.plaintextSample),
    );

    const r2 = createEncryptedLoopFmp4({ kid, key });
    expect(r2.iv.byteLength).toBe(16);
    const mdat2 = extractBoxPayload(
      r2.combined,
      findIsoBoxes(inspectIsoBoxes(r2.combined), 'mdat')[0],
    );
    expect(bytesToHex(aes128CtrCrypt(key, r2.iv, mdat2))).toBe(
      bytesToHex(r2.plaintextSample),
    );
  });
});
