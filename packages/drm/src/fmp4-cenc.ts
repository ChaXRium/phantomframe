import { DEFAULT_VIDEO_CONTENT_TYPE } from './capability-probe.js';

/**
 * W3C Common PSSH SystemID (ISO/IEC 23001-7 / W3C Encrypted Media Extensions):
 * `1077efec-c0b2-4d02-ace3-3c1e52e2fb4b`
 */
export const W3C_COMMON_PSSH_SYSTEM_ID = new Uint8Array([
  0x10, 0x77, 0xef, 0xec, 0xc0, 0xb2, 0x4d, 0x02,
  0xac, 0xe3, 0x3c, 0x1e, 0x52, 0xe2, 0xfb, 0x4b,
]);

// ============================================================================
// Pure-TypeScript AES-128 Block Cipher + CTR Mode (FIPS 197 + NIST SP 800-38A)
// Isomorphic: zero Node.js built-in imports, runs identically in Node & Browser.
// ============================================================================

const AES_SBOX = new Uint8Array([
  0x63, 0x7c, 0x77, 0x7b, 0xf2, 0x6b, 0x6f, 0xc5, 0x30, 0x01, 0x67, 0x2b, 0xfe, 0xd7, 0xab, 0x76,
  0xca, 0x82, 0xc9, 0x7d, 0xfa, 0x59, 0x47, 0xf0, 0xad, 0xd4, 0xa2, 0xaf, 0x9c, 0xa4, 0x72, 0xc0,
  0xb7, 0xfd, 0x93, 0x26, 0x36, 0x3f, 0xf7, 0xcc, 0x34, 0xa5, 0xe5, 0xf1, 0x71, 0xd8, 0x31, 0x15,
  0x04, 0xc7, 0x23, 0xc3, 0x18, 0x96, 0x05, 0x9a, 0x07, 0x12, 0x80, 0xe2, 0xeb, 0x27, 0xb2, 0x75,
  0x09, 0x83, 0x2c, 0x1a, 0x1b, 0x6e, 0x5a, 0xa0, 0x52, 0x3b, 0xd6, 0xb3, 0x29, 0xe3, 0x2f, 0x84,
  0x53, 0xd1, 0x00, 0xed, 0x20, 0xfc, 0xb1, 0x5b, 0x6a, 0xcb, 0xbe, 0x39, 0x4a, 0x4c, 0x58, 0xcf,
  0xd0, 0xef, 0xaa, 0xfb, 0x43, 0x4d, 0x33, 0x85, 0x45, 0xf9, 0x02, 0x7f, 0x50, 0x3c, 0x9f, 0xa8,
  0x51, 0xa3, 0x40, 0x8f, 0x92, 0x9d, 0x38, 0xf5, 0xbc, 0xb6, 0xda, 0x21, 0x10, 0xff, 0xf3, 0xd2,
  0xcd, 0x0c, 0x13, 0xec, 0x5f, 0x97, 0x44, 0x17, 0xc4, 0xa7, 0x7e, 0x3d, 0x64, 0x5d, 0x19, 0x73,
  0x60, 0x81, 0x4f, 0xdc, 0x22, 0x2a, 0x90, 0x88, 0x46, 0xee, 0xb8, 0x14, 0xde, 0x5e, 0x0b, 0xdb,
  0xe0, 0x32, 0x3a, 0x0a, 0x49, 0x06, 0x24, 0x5c, 0xc2, 0xd3, 0xac, 0x62, 0x91, 0x95, 0xe4, 0x79,
  0xe7, 0xc8, 0x37, 0x6d, 0x8d, 0xd5, 0x4e, 0xa9, 0x6c, 0x56, 0xf4, 0xea, 0x65, 0x7a, 0xae, 0x08,
  0xba, 0x78, 0x25, 0x2e, 0x1c, 0xa6, 0xb4, 0xc6, 0xe8, 0xdd, 0x74, 0x1f, 0x4b, 0xbd, 0x8b, 0x8a,
  0x70, 0x3e, 0xb5, 0x66, 0x48, 0x03, 0xf6, 0x0e, 0x61, 0x35, 0x57, 0xb9, 0x86, 0xc1, 0x1d, 0x9e,
  0xe1, 0xf8, 0x98, 0x11, 0x69, 0xd9, 0x8e, 0x94, 0x9b, 0x1e, 0x87, 0xe9, 0xce, 0x55, 0x28, 0xdf,
  0x8c, 0xa1, 0x89, 0x0d, 0xbf, 0xe6, 0x42, 0x68, 0x41, 0x99, 0x2d, 0x0f, 0xb0, 0x54, 0xbb, 0x16,
]);

const AES_RCON = new Uint8Array([
  0x01, 0x02, 0x04, 0x08, 0x10, 0x20, 0x40, 0x80, 0x1b, 0x36,
]);

function xtime(x: number): number {
  return ((x << 1) ^ (x & 0x80 ? 0x1b : 0x00)) & 0xff;
}

function expandAes128Key(key: Uint8Array): Uint8Array {
  if (key.byteLength !== 16) {
    throw new RangeError(`AES-128 key must be 16 bytes (got ${key.byteLength})`);
  }
  const roundKeys = new Uint8Array(176); // 11 * 16 bytes
  roundKeys.set(key, 0);

  let bytesGenerated = 16;
  let rconIdx = 0;

  while (bytesGenerated < 176) {
    let t0 = roundKeys[bytesGenerated - 4];
    let t1 = roundKeys[bytesGenerated - 3];
    let t2 = roundKeys[bytesGenerated - 2];
    let t3 = roundKeys[bytesGenerated - 1];

    if (bytesGenerated % 16 === 0) {
      // RotWord + SubWord + Rcon
      const rot = t0;
      t0 = AES_SBOX[t1] ^ AES_RCON[rconIdx++];
      t1 = AES_SBOX[t2];
      t2 = AES_SBOX[t3];
      t3 = AES_SBOX[rot];
    }

    roundKeys[bytesGenerated] = roundKeys[bytesGenerated - 16] ^ t0;
    roundKeys[bytesGenerated + 1] = roundKeys[bytesGenerated - 15] ^ t1;
    roundKeys[bytesGenerated + 2] = roundKeys[bytesGenerated - 14] ^ t2;
    roundKeys[bytesGenerated + 3] = roundKeys[bytesGenerated - 13] ^ t3;
    bytesGenerated += 4;
  }

  return roundKeys;
}

function aes128EncryptBlock(
  roundKeys: Uint8Array,
  input: Uint8Array,
  out: Uint8Array,
): void {
  // Copy input into state and AddRoundKey(0)
  let s0 = input[0] ^ roundKeys[0];
  let s1 = input[1] ^ roundKeys[1];
  let s2 = input[2] ^ roundKeys[2];
  let s3 = input[3] ^ roundKeys[3];
  let s4 = input[4] ^ roundKeys[4];
  let s5 = input[5] ^ roundKeys[5];
  let s6 = input[6] ^ roundKeys[6];
  let s7 = input[7] ^ roundKeys[7];
  let s8 = input[8] ^ roundKeys[8];
  let s9 = input[9] ^ roundKeys[9];
  let s10 = input[10] ^ roundKeys[10];
  let s11 = input[11] ^ roundKeys[11];
  let s12 = input[12] ^ roundKeys[12];
  let s13 = input[13] ^ roundKeys[13];
  let s14 = input[14] ^ roundKeys[14];
  let s15 = input[15] ^ roundKeys[15];

  for (let round = 1; round <= 9; round++) {
    // SubBytes + ShiftRows
    const b0 = AES_SBOX[s0];
    const b1 = AES_SBOX[s5];
    const b2 = AES_SBOX[s10];
    const b3 = AES_SBOX[s15];

    const b4 = AES_SBOX[s4];
    const b5 = AES_SBOX[s9];
    const b6 = AES_SBOX[s14];
    const b7 = AES_SBOX[s3];

    const b8 = AES_SBOX[s8];
    const b9 = AES_SBOX[s13];
    const b10 = AES_SBOX[s2];
    const b11 = AES_SBOX[s7];

    const b12 = AES_SBOX[s12];
    const b13 = AES_SBOX[s1];
    const b14 = AES_SBOX[s6];
    const b15 = AES_SBOX[s11];

    // MixColumns + AddRoundKey
    const rk = round * 16;

    // Column 0
    let t = b0 ^ b1 ^ b2 ^ b3;
    s0 = b0 ^ t ^ xtime(b0 ^ b1) ^ roundKeys[rk];
    s1 = b1 ^ t ^ xtime(b1 ^ b2) ^ roundKeys[rk + 1];
    s2 = b2 ^ t ^ xtime(b2 ^ b3) ^ roundKeys[rk + 2];
    s3 = b3 ^ t ^ xtime(b3 ^ b0) ^ roundKeys[rk + 3];

    // Column 1
    t = b4 ^ b5 ^ b6 ^ b7;
    s4 = b4 ^ t ^ xtime(b4 ^ b5) ^ roundKeys[rk + 4];
    s5 = b5 ^ t ^ xtime(b5 ^ b6) ^ roundKeys[rk + 5];
    s6 = b6 ^ t ^ xtime(b6 ^ b7) ^ roundKeys[rk + 6];
    s7 = b7 ^ t ^ xtime(b7 ^ b4) ^ roundKeys[rk + 7];

    // Column 2
    t = b8 ^ b9 ^ b10 ^ b11;
    s8 = b8 ^ t ^ xtime(b8 ^ b9) ^ roundKeys[rk + 8];
    s9 = b9 ^ t ^ xtime(b9 ^ b10) ^ roundKeys[rk + 9];
    s10 = b10 ^ t ^ xtime(b10 ^ b11) ^ roundKeys[rk + 10];
    s11 = b11 ^ t ^ xtime(b11 ^ b8) ^ roundKeys[rk + 11];

    // Column 3
    t = b12 ^ b13 ^ b14 ^ b15;
    s12 = b12 ^ t ^ xtime(b12 ^ b13) ^ roundKeys[rk + 12];
    s13 = b13 ^ t ^ xtime(b13 ^ b14) ^ roundKeys[rk + 13];
    s14 = b14 ^ t ^ xtime(b14 ^ b15) ^ roundKeys[rk + 14];
    s15 = b15 ^ t ^ xtime(b15 ^ b12) ^ roundKeys[rk + 15];
  }

  // Final round (round 10): SubBytes + ShiftRows + AddRoundKey (no MixColumns)
  out[0] = AES_SBOX[s0] ^ roundKeys[160];
  out[1] = AES_SBOX[s5] ^ roundKeys[161];
  out[2] = AES_SBOX[s10] ^ roundKeys[162];
  out[3] = AES_SBOX[s15] ^ roundKeys[163];

  out[4] = AES_SBOX[s4] ^ roundKeys[164];
  out[5] = AES_SBOX[s9] ^ roundKeys[165];
  out[6] = AES_SBOX[s14] ^ roundKeys[166];
  out[7] = AES_SBOX[s3] ^ roundKeys[167];

  out[8] = AES_SBOX[s8] ^ roundKeys[168];
  out[9] = AES_SBOX[s13] ^ roundKeys[169];
  out[10] = AES_SBOX[s2] ^ roundKeys[170];
  out[11] = AES_SBOX[s7] ^ roundKeys[171];

  out[12] = AES_SBOX[s12] ^ roundKeys[172];
  out[13] = AES_SBOX[s1] ^ roundKeys[173];
  out[14] = AES_SBOX[s6] ^ roundKeys[174];
  out[15] = AES_SBOX[s11] ^ roundKeys[175];
}

function incrementCounterBigEndian(counter: Uint8Array, startByte: number): void {
  for (let i = 15; i >= startByte; i--) {
    const next = (counter[i] + 1) & 0xff;
    counter[i] = next;
    if (next !== 0) {
      break;
    }
  }
}

/**
 * Pure-TypeScript AES-128-CTR encryption / decryption (symmetric involution).
 *
 * Accepts a 16-byte key and either:
 * - a 16-byte initial counter block (standard NIST SP 800-38A & CENC 16-byte IV), or
 * - an 8-byte CENC nonce (zero-padded in bytes 8..15 as the 64-bit big-endian block counter).
 */
export function aes128CtrCrypt(
  key: Uint8Array,
  iv: Uint8Array,
  data: Uint8Array,
): Uint8Array {
  if (key.byteLength !== 16) {
    throw new RangeError(`AES-128-CTR key must be 16 bytes (got ${key.byteLength})`);
  }
  if (iv.byteLength !== 16 && iv.byteLength !== 8) {
    throw new RangeError(
      `AES-128-CTR iv must be 8 or 16 bytes (got ${iv.byteLength})`,
    );
  }

  const roundKeys = expandAes128Key(key);
  const counter = new Uint8Array(16);
  counter.set(iv, 0);
  const counterStartByte = iv.byteLength === 8 ? 8 : 0;

  const keystream = new Uint8Array(16);
  const out = new Uint8Array(data.byteLength);

  for (let offset = 0; offset < data.byteLength; offset += 16) {
    aes128EncryptBlock(roundKeys, counter, keystream);
    const blockLen = Math.min(16, data.byteLength - offset);
    for (let j = 0; j < blockLen; j++) {
      out[offset + j] = data[offset + j] ^ keystream[j];
    }
    incrementCounterBigEndian(counter, counterStartByte);
  }

  return out;
}

// ============================================================================
// Minimal Spec-Compliant H.264 Baseline Profile (avc1.42E01E) Bitstream Builder
// Generates valid SPS, PPS, and an I_PCM IDR slice for any dimensions.
// ============================================================================

class BitWriter {
  private bytes: number[] = [];
  private currentByte = 0;
  private bitPos = 0;

  writeBit(bit: number): void {
    this.currentByte = (this.currentByte << 1) | (bit & 1);
    this.bitPos++;
    if (this.bitPos === 8) {
      this.bytes.push(this.currentByte);
      this.currentByte = 0;
      this.bitPos = 0;
    }
  }

  writeBits(value: number, bitCount: number): void {
    for (let i = bitCount - 1; i >= 0; i--) {
      this.writeBit((value >>> i) & 1);
    }
  }

  /** Unsigned Exp-Golomb code ue(v) per ITU-T H.264 9.1 */
  writeUE(value: number): void {
    const codeNum = value + 1;
    let bitLen = 0;
    let tmp = codeNum;
    while (tmp > 0) {
      bitLen++;
      tmp >>>= 1;
    }
    const leadingZeros = bitLen - 1;
    for (let i = 0; i < leadingZeros; i++) {
      this.writeBit(0);
    }
    this.writeBits(codeNum, bitLen);
  }

  /** Signed Exp-Golomb code se(v) per ITU-T H.264 9.1.1 */
  writeSE(value: number): void {
    const mapped = value <= 0 ? -2 * value : 2 * value - 1;
    this.writeUE(mapped);
  }

  alignZero(): void {
    while (this.bitPos !== 0) {
      this.writeBit(0);
    }
  }

  writeByteAligned(byte: number): void {
    this.alignZero();
    this.bytes.push(byte & 0xff);
  }

  writeRbspTrailingBits(): void {
    this.writeBit(1);
    this.alignZero();
  }

  toUint8Array(): Uint8Array {
    if (this.bitPos > 0) {
      this.alignZero();
    }
    return new Uint8Array(this.bytes);
  }
}

function addEmulationPrevention(rbsp: Uint8Array): Uint8Array {
  const out: number[] = [];
  let zeroCount = 0;
  for (let i = 0; i < rbsp.length; i++) {
    const b = rbsp[i];
    if (zeroCount === 2 && b <= 0x03) {
      out.push(0x03);
      zeroCount = 0;
    }
    out.push(b);
    if (b === 0x00) {
      zeroCount++;
    } else {
      zeroCount = 0;
    }
  }
  return new Uint8Array(out);
}

function buildH264Nal(nalHeader: number, rbsp: Uint8Array): Uint8Array {
  const escaped = addEmulationPrevention(rbsp);
  const nal = new Uint8Array(1 + escaped.length);
  nal[0] = nalHeader;
  nal.set(escaped, 1);
  return nal;
}

function buildH264Sps(width: number, height: number): Uint8Array {
  const mbWidth = Math.max(1, Math.ceil(width / 16));
  const mbHeight = Math.max(1, Math.ceil(height / 16));
  const codedWidth = mbWidth * 16;
  const codedHeight = mbHeight * 16;
  const cropRight = Math.floor((codedWidth - width) / 2);
  const cropBottom = Math.floor((codedHeight - height) / 2);
  const hasCropping = cropRight > 0 || cropBottom > 0;

  const bw = new BitWriter();
  bw.writeBits(66, 8); // profile_idc = 66 (Baseline, 0x42)
  bw.writeBits(0xe0, 8); // constraint_set0..2 = 1 (Constrained Baseline, 0xE0)
  bw.writeBits(30, 8); // level_idc = 30 (Level 3.0, 0x1E)
  bw.writeUE(0); // seq_parameter_set_id
  bw.writeUE(0); // log2_max_frame_num_minus4 (max_frame_num = 16 -> 4 bits)
  bw.writeUE(2); // pic_order_cnt_type = 2 (no POC syntax needed in slice header)
  bw.writeUE(1); // max_num_ref_frames
  bw.writeBit(0); // gaps_in_frame_num_value_allowed_flag
  bw.writeUE(mbWidth - 1); // pic_width_in_mbs_minus1
  bw.writeUE(mbHeight - 1); // pic_height_in_map_units_minus1
  bw.writeBit(1); // frame_mbs_only_flag
  bw.writeBit(1); // direct_8x8_inference_flag
  if (hasCropping) {
    bw.writeBit(1); // frame_cropping_flag
    bw.writeUE(0); // frame_crop_left_offset
    bw.writeUE(cropRight);
    bw.writeUE(0); // frame_crop_top_offset
    bw.writeUE(cropBottom);
  } else {
    bw.writeBit(0);
  }
  bw.writeBit(0); // vui_parameters_present_flag
  bw.writeRbspTrailingBits();

  return buildH264Nal(0x67, bw.toUint8Array());
}

function buildH264Pps(): Uint8Array {
  const bw = new BitWriter();
  bw.writeUE(0); // pic_parameter_set_id
  bw.writeUE(0); // seq_parameter_set_id
  bw.writeBit(0); // entropy_coding_mode_flag (CAVLC)
  bw.writeBit(0); // bottom_field_pic_order_in_frame_present_flag
  bw.writeUE(0); // num_slice_groups_minus1
  bw.writeUE(0); // num_ref_idx_l0_default_active_minus1
  bw.writeUE(0); // num_ref_idx_l1_default_active_minus1
  bw.writeBit(0); // weighted_pred_flag
  bw.writeBits(0, 2); // weighted_bipred_idc
  bw.writeSE(0); // pic_init_qp_minus26
  bw.writeSE(0); // pic_init_qs_minus26
  bw.writeSE(0); // chroma_qp_index_offset
  bw.writeBit(0); // deblocking_filter_control_present_flag
  bw.writeBit(0); // constrained_intra_pred_flag
  bw.writeBit(0); // redundant_pic_cnt_present_flag
  bw.writeRbspTrailingBits();

  return buildH264Nal(0x68, bw.toUint8Array());
}

function buildH264IdrSampleAvcc(width: number, height: number): Uint8Array {
  const mbWidth = Math.max(1, Math.ceil(width / 16));
  const mbHeight = Math.max(1, Math.ceil(height / 16));

  const bw = new BitWriter();
  // IDR Slice Header (nal_unit_type = 5)
  bw.writeUE(0); // first_mb_in_slice
  bw.writeUE(7); // slice_type = 7 (I slice)
  bw.writeUE(0); // pic_parameter_set_id
  bw.writeBits(0, 4); // frame_num (log2_max_frame_num_minus4 + 4 = 4 bits)
  bw.writeUE(0); // idr_pic_id
  // dec_ref_pic_marking for IDR:
  bw.writeBit(0); // no_output_of_prior_pics_flag
  bw.writeBit(0); // long_term_reference_flag
  bw.writeSE(0); // slice_qp_delta

  // Emit I_PCM macroblocks forming a dark indigo-teal PhantomFrame checkerboard
  for (let my = 0; my < mbHeight; my++) {
    for (let mx = 0; mx < mbWidth; mx++) {
      bw.writeUE(25); // mb_type = 25 (I_PCM)
      bw.alignZero(); // pcm_alignment_zero_bit
      const isAccent = ((mx + my) & 1) === 0;
      const yVal = isAccent ? 38 : 54;
      const cbVal = isAccent ? 156 : 142;
      const crVal = isAccent ? 112 : 124;

      for (let i = 0; i < 256; i++) {
        bw.writeByteAligned(yVal);
      }
      for (let i = 0; i < 64; i++) {
        bw.writeByteAligned(cbVal);
      }
      for (let i = 0; i < 64; i++) {
        bw.writeByteAligned(crVal);
      }
    }
  }
  bw.writeRbspTrailingBits();

  const idrNal = buildH264Nal(0x65, bw.toUint8Array());

  // Wrap in 4-byte big-endian AVCC length prefix
  const avccSample = new Uint8Array(4 + idrNal.byteLength);
  const view = new DataView(avccSample.buffer);
  view.setUint32(0, idrNal.byteLength, false);
  avccSample.set(idrNal, 4);
  return avccSample;
}

// ============================================================================
// ISO BMFF / CMAF Box Builder Helpers
// ============================================================================

function concatBytes(parts: Uint8Array[]): Uint8Array {
  let total = 0;
  for (const p of parts) {
    total += p.byteLength;
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.byteLength;
  }
  return out;
}

function fourcc(type: string): Uint8Array {
  if (type.length !== 4) {
    throw new Error(`ISO BMFF box type must be 4 ASCII chars (got "${type}")`);
  }
  return new Uint8Array([
    type.charCodeAt(0) & 0xff,
    type.charCodeAt(1) & 0xff,
    type.charCodeAt(2) & 0xff,
    type.charCodeAt(3) & 0xff,
  ]);
}

function box(type: string, ...payloads: Uint8Array[]): Uint8Array {
  let payloadLen = 0;
  for (const p of payloads) {
    payloadLen += p.byteLength;
  }
  const size = 8 + payloadLen;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  view.setUint32(0, size, false);
  out.set(fourcc(type), 4);
  let offset = 8;
  for (const p of payloads) {
    out.set(p, offset);
    offset += p.byteLength;
  }
  return out;
}

function fullBox(
  type: string,
  version: number,
  flags: number,
  ...payloads: Uint8Array[]
): Uint8Array {
  const vf = new Uint8Array(4);
  vf[0] = version & 0xff;
  vf[1] = (flags >>> 16) & 0xff;
  vf[2] = (flags >>> 8) & 0xff;
  vf[3] = flags & 0xff;
  return box(type, vf, ...payloads);
}

function u32(value: number): Uint8Array {
  const b = new Uint8Array(4);
  new DataView(b.buffer).setUint32(0, value >>> 0, false);
  return b;
}

function i32(value: number): Uint8Array {
  const b = new Uint8Array(4);
  new DataView(b.buffer).setInt32(0, value | 0, false);
  return b;
}

function u64(value: number): Uint8Array {
  const b = new Uint8Array(8);
  const view = new DataView(b.buffer);
  const hi = Math.floor(value / 0x100000000);
  const lo = value >>> 0;
  view.setUint32(0, hi >>> 0, false);
  view.setUint32(4, lo, false);
  return b;
}

function buildFtyp(): Uint8Array {
  return box(
    'ftyp',
    fourcc('isom'),
    u32(0x00000200),
    fourcc('isom'),
    fourcc('iso6'),
    fourcc('avc1'),
    fourcc('mp41'),
    fourcc('cmfc'),
  );
}

function buildMvhd(timescale: number): Uint8Array {
  const buf = new Uint8Array(96);
  const v = new DataView(buf.buffer);
  v.setUint32(0, 0, false); // creation_time
  v.setUint32(4, 0, false); // modification_time
  v.setUint32(8, timescale, false);
  v.setUint32(12, 0, false); // duration (0 for fragmented)
  v.setUint32(16, 0x00010000, false); // rate = 1.0
  v.setUint16(20, 0x0100, false); // volume = 1.0
  // reserved 10 bytes [22..31]
  // Unity matrix [32..67]
  v.setUint32(32, 0x00010000, false);
  v.setUint32(48, 0x00010000, false);
  v.setUint32(64, 0x40000000, false);
  // pre_defined 24 bytes [68..91]
  v.setUint32(92, 2, false); // next_track_ID = 2
  return fullBox('mvhd', 0, 0, buf);
}

function buildTkhd(width: number, height: number): Uint8Array {
  const buf = new Uint8Array(80);
  const v = new DataView(buf.buffer);
  v.setUint32(0, 0, false); // creation_time
  v.setUint32(4, 0, false); // modification_time
  v.setUint32(8, 1, false); // track_ID = 1
  v.setUint32(12, 0, false); // reserved
  v.setUint32(16, 0, false); // duration
  // reserved 8 bytes [20..27], layer/alt/volume/reserved [28..35]
  // Unity matrix [36..71]
  v.setUint32(36, 0x00010000, false);
  v.setUint32(52, 0x00010000, false);
  v.setUint32(68, 0x40000000, false);
  v.setUint32(72, (width << 16) >>> 0, false);
  v.setUint32(76, (height << 16) >>> 0, false);
  return fullBox('tkhd', 0, 0x000003, buf);
}

function buildMdhd(timescale: number): Uint8Array {
  const buf = new Uint8Array(20);
  const v = new DataView(buf.buffer);
  v.setUint32(0, 0, false); // creation_time
  v.setUint32(4, 0, false); // modification_time
  v.setUint32(8, timescale, false);
  v.setUint32(12, 0, false); // duration
  v.setUint16(16, 0x55c4, false); // language = 'und'
  v.setUint16(18, 0, false);
  return fullBox('mdhd', 0, 0, buf);
}

function buildHdlr(): Uint8Array {
  const nameBytes = new TextEncoder().encode('PhantomFrame Video\0');
  const head = new Uint8Array(20);
  head.set(fourcc('vide'), 4);
  return fullBox('hdlr', 0, 0, head, nameBytes);
}

function buildVmhd(): Uint8Array {
  return fullBox('vmhd', 0, 0x000001, new Uint8Array(8));
}

function buildDinf(): Uint8Array {
  const urlBox = fullBox('url ', 0, 0x000001);
  const dref = fullBox('dref', 0, 0, u32(1), urlBox);
  return box('dinf', dref);
}

function buildAvcC(sps: Uint8Array, pps: Uint8Array): Uint8Array {
  const payload = new Uint8Array(
    6 + 2 + sps.byteLength + 1 + 2 + pps.byteLength,
  );
  const v = new DataView(payload.buffer);
  payload[0] = 1; // configurationVersion
  payload[1] = sps[1]; // AVCProfileIndication (0x42)
  payload[2] = sps[2]; // profile_compatibility (0xE0)
  payload[3] = sps[3]; // AVCLevelIndication (0x1E)
  payload[4] = 0xff; // lengthSizeMinusOne = 3 (4-byte NAL length)
  payload[5] = 0xe1; // numOfSequenceParameterSets = 1
  v.setUint16(6, sps.byteLength, false);
  payload.set(sps, 8);
  const ppsOffset = 8 + sps.byteLength;
  payload[ppsOffset] = 1; // numOfPictureParameterSets = 1
  v.setUint16(ppsOffset + 1, pps.byteLength, false);
  payload.set(pps, ppsOffset + 3);
  return box('avcC', payload);
}

function buildSinf(kid: Uint8Array, ivSize: number): Uint8Array {
  const frma = box('frma', fourcc('avc1'));
  const schm = fullBox('schm', 0, 0, fourcc('cenc'), u32(0x00010000));

  // tenc (Track Encryption Box, v0)
  const tencPayload = new Uint8Array(20);
  tencPayload[0] = 0; // reserved
  tencPayload[1] = 0; // reserved (default_crypt/skip = 0 for cenc v0)
  tencPayload[2] = 1; // default_isProtected = 1
  tencPayload[3] = ivSize & 0xff; // default_Per_Sample_IV_Size (8 or 16)
  tencPayload.set(kid, 4); // default_KID (16 bytes)
  const tenc = fullBox('tenc', 0, 0, tencPayload);

  const schi = box('schi', tenc);
  return box('sinf', frma, schm, schi);
}

function buildEncv(
  width: number,
  height: number,
  sps: Uint8Array,
  pps: Uint8Array,
  kid: Uint8Array,
  ivSize: number,
): Uint8Array {
  // VisualSampleEntry fixed header: 78 bytes
  const entry = new Uint8Array(78);
  const v = new DataView(entry.buffer);
  v.setUint16(6, 1, false); // data_reference_index = 1
  v.setUint16(24, width, false);
  v.setUint16(26, height, false);
  v.setUint32(28, 0x00480000, false); // horizresolution = 72 dpi
  v.setUint32(32, 0x00480000, false); // vertresolution = 72 dpi
  v.setUint16(40, 1, false); // frame_count = 1
  // compressorname (32 bytes at offset 42..73) left 0-padded
  v.setUint16(74, 0x0018, false); // depth = 24
  v.setInt16(76, -1, false); // pre_defined = -1

  return box('encv', entry, buildAvcC(sps, pps), buildSinf(kid, ivSize));
}

function buildStbl(
  width: number,
  height: number,
  sps: Uint8Array,
  pps: Uint8Array,
  kid: Uint8Array,
  ivSize: number,
): Uint8Array {
  const stsd = fullBox(
    'stsd',
    0,
    0,
    u32(1),
    buildEncv(width, height, sps, pps, kid, ivSize),
  );
  const stts = fullBox('stts', 0, 0, u32(0));
  const stsc = fullBox('stsc', 0, 0, u32(0));
  const stsz = fullBox('stsz', 0, 0, u32(0), u32(0));
  const stco = fullBox('stco', 0, 0, u32(0));
  return box('stbl', stsd, stts, stsc, stsz, stco);
}

function buildMvex(sampleDurationTicks: number): Uint8Array {
  const trexPayload = new Uint8Array(20);
  const v = new DataView(trexPayload.buffer);
  v.setUint32(0, 1, false); // track_ID = 1
  v.setUint32(4, 1, false); // default_sample_description_index = 1
  v.setUint32(8, sampleDurationTicks >>> 0, false);
  v.setUint32(12, 0, false); // default_sample_size
  v.setUint32(16, 0x02000000, false); // default_sample_flags (sync sample)
  const trex = fullBox('trex', 0, 0, trexPayload);
  return box('mvex', trex);
}

function buildW3cClearKeyPssh(kid: Uint8Array): Uint8Array {
  // PSSH v1: SystemID(16) + KID_count(4) + KID[0](16) + DataSize(4)
  return fullBox(
    'pssh',
    1,
    0,
    W3C_COMMON_PSSH_SYSTEM_ID,
    u32(1),
    kid,
    u32(0),
  );
}

function buildMediaSegment(
  encryptedSample: Uint8Array,
  iv: Uint8Array,
  sampleDurationTicks: number,
  sequenceNumber = 1,
): Uint8Array {
  const mfhd = fullBox('mfhd', 0, 0, u32(sequenceNumber));
  const tfhd = fullBox('tfhd', 0, 0x020000, u32(1)); // default-base-is-moof
  const tfdt = fullBox('tfdt', 1, 0, u64(0));

  // senc: full-sample encryption (flags = 0), sample_count = 1, IV = iv
  const senc = fullBox('senc', 0, 0, u32(1), iv);

  // saiz: default_sample_info_size = iv.byteLength, sample_count = 1
  const saizPayload = new Uint8Array(5);
  saizPayload[0] = iv.byteLength & 0xff;
  new DataView(saizPayload.buffer).setUint32(1, 1, false);
  const saiz = fullBox('saiz', 0, 0, saizPayload);

  // Build trun & saio with placeholder offsets first so we can compute exact moof byte offsets
  const buildTrun = (dataOffset: number): Uint8Array =>
    fullBox(
      'trun',
      0,
      0x000701, // data-offset | sample-duration | sample-size | sample-flags
      u32(1), // sample_count
      i32(dataOffset),
      u32(sampleDurationTicks),
      u32(encryptedSample.byteLength),
      u32(0x02000000), // IDR sync sample
    );

  const buildSaio = (sencIvOffsetFromMoof: number): Uint8Array =>
    fullBox('saio', 0, 0, u32(1), u32(sencIvOffsetFromMoof));

  const dummyTrun = buildTrun(0);
  const dummySaio = buildSaio(0);

  // Offset of senc IV bytes from start of moof:
  // moof header (8) + mfhd + traf header (8) + tfhd + tfdt + trun + saiz + saio + senc header & count (16)
  const sencIvOffsetFromMoof =
    8 +
    mfhd.byteLength +
    8 +
    tfhd.byteLength +
    tfdt.byteLength +
    dummyTrun.byteLength +
    saiz.byteLength +
    dummySaio.byteLength +
    16;

  const saio = buildSaio(sencIvOffsetFromMoof);
  const prelimTraf = box('traf', tfhd, tfdt, dummyTrun, saiz, saio, senc);
  const prelimMoof = box('moof', mfhd, prelimTraf);

  // trun data_offset points from start of moof to first byte of mdat payload (moof.byteLength + 8)
  const trun = buildTrun(prelimMoof.byteLength + 8);
  const traf = box('traf', tfhd, tfdt, trun, saiz, saio, senc);
  const moof = box('moof', mfhd, traf);
  const mdat = box('mdat', encryptedSample);

  return concatBytes([moof, mdat]);
}

function bytesToHex(bytes: Uint8Array): string {
  let hex = '';
  for (let i = 0; i < bytes.byteLength; i++) {
    hex += bytes[i].toString(16).padStart(2, '0');
  }
  return hex;
}

function generateDefaultIv(kid: Uint8Array): Uint8Array {
  const iv = new Uint8Array(16);
  if (
    typeof globalThis !== 'undefined' &&
    globalThis.crypto &&
    typeof globalThis.crypto.getRandomValues === 'function'
  ) {
    globalThis.crypto.getRandomValues(iv);
    return iv;
  }
  // Deterministic non-zero fallback if WebCrypto CSPRNG is absent
  for (let i = 0; i < 16; i++) {
    iv[i] = (kid[i] ^ (0xa5 + i * 17)) & 0xff;
  }
  return iv;
}

// ============================================================================
// Public fMP4 + CENC API
// ============================================================================

export interface EncryptedLoopFmp4Options {
  kid: Uint8Array;
  key: Uint8Array;
  iv?: Uint8Array;
  width?: number;
  height?: number;
  durationMs?: number;
}

export interface EncryptedLoopFmp4Result {
  initSegment: Uint8Array;
  mediaSegment: Uint8Array;
  combined: Uint8Array;
  mimeType: string;
  kidHex: string;
  iv: Uint8Array;
  plaintextSample: Uint8Array;
}

/**
 * Packages a minimal valid H.264/AVC CMAF fragmented MP4 (`fMP4`) and encrypts
 * its media payload using Common Encryption (`cenc` AES-128-CTR) in pure TypeScript.
 *
 * Produces:
 * - `initSegment`: `ftyp` + `moov` (`mvhd`, `trak`/`encv`/`avcC`/`sinf`/`tenc`, `mvex`/`trex`, W3C `pssh` v1)
 * - `mediaSegment`: `moof` (`mfhd`, `traf`/`tfhd`/`tfdt`/`trun`/`saiz`/`saio`/`senc`) + encrypted `mdat`
 * - `combined`: `initSegment` concatenated with `mediaSegment`
 */
export function createEncryptedLoopFmp4(
  opts: EncryptedLoopFmp4Options,
): EncryptedLoopFmp4Result {
  if (!(opts.kid instanceof Uint8Array) || opts.kid.byteLength !== 16) {
    throw new RangeError(
      `createEncryptedLoopFmp4 requires a 16-byte kid (got ${opts.kid?.byteLength})`,
    );
  }
  if (!(opts.key instanceof Uint8Array) || opts.key.byteLength !== 16) {
    throw new RangeError(
      `createEncryptedLoopFmp4 requires a 16-byte key (got ${opts.key?.byteLength})`,
    );
  }

  const iv = opts.iv ? new Uint8Array(opts.iv) : generateDefaultIv(opts.kid);
  if (iv.byteLength !== 8 && iv.byteLength !== 16) {
    throw new RangeError(
      `createEncryptedLoopFmp4 iv must be 8 or 16 bytes (got ${iv.byteLength})`,
    );
  }

  const width = Math.max(16, Math.round(opts.width ?? 64));
  const height = Math.max(16, Math.round(opts.height ?? 64));
  const durationMs = Math.max(16, Math.round(opts.durationMs ?? 1000));
  const timescale = 90000;
  const sampleDurationTicks = Math.max(1, Math.round((durationMs / 1000) * timescale));

  const sps = buildH264Sps(width, height);
  const pps = buildH264Pps();
  const plaintextSample = buildH264IdrSampleAvcc(width, height);
  const encryptedSample = aes128CtrCrypt(opts.key, iv, plaintextSample);

  const ftyp = buildFtyp();
  const mvhd = buildMvhd(timescale);
  const tkhd = buildTkhd(width, height);
  const mdhd = buildMdhd(timescale);
  const hdlr = buildHdlr();
  const vmhd = buildVmhd();
  const dinf = buildDinf();
  const stbl = buildStbl(width, height, sps, pps, opts.kid, iv.byteLength);
  const minf = box('minf', vmhd, dinf, stbl);
  const mdia = box('mdia', mdhd, hdlr, minf);
  const trak = box('trak', tkhd, mdia);
  const mvex = buildMvex(sampleDurationTicks);
  const pssh = buildW3cClearKeyPssh(opts.kid);
  const moov = box('moov', mvhd, trak, mvex, pssh);

  const initSegment = concatBytes([ftyp, moov]);
  const mediaSegment = buildMediaSegment(
    encryptedSample,
    iv,
    sampleDurationTicks,
    1,
  );
  const combined = concatBytes([initSegment, mediaSegment]);

  return {
    initSegment,
    mediaSegment,
    combined,
    mimeType: DEFAULT_VIDEO_CONTENT_TYPE,
    kidHex: bytesToHex(opts.kid),
    iv,
    plaintextSample,
  };
}

// ============================================================================
// ISO BMFF Box Inspector (used in tests & Attack Simulator)
// ============================================================================

export interface IsoBoxInfo {
  type: string;
  size: number;
  offset: number;
  headerSize: number;
  children?: IsoBoxInfo[];
}

const CONTAINER_BOX_CHILD_OFFSETS: Record<string, number> = {
  moov: 0,
  trak: 0,
  mdia: 0,
  minf: 0,
  dinf: 0,
  stbl: 0,
  mvex: 0,
  sinf: 0,
  schi: 0,
  moof: 0,
  traf: 0,
  edts: 0,
  stsd: 8, // FullBox (4) + entry_count (4)
  dref: 8, // FullBox (4) + entry_count (4)
  encv: 78, // VisualSampleEntry fixed fields (78)
  avc1: 78, // VisualSampleEntry fixed fields (78)
};

function readBoxTree(
  data: Uint8Array,
  start: number,
  end: number,
): IsoBoxInfo[] {
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const boxes: IsoBoxInfo[] = [];
  let cursor = start;

  while (cursor + 8 <= end) {
    let size = view.getUint32(cursor, false);
    const type = String.fromCharCode(
      data[cursor + 4],
      data[cursor + 5],
      data[cursor + 6],
      data[cursor + 7],
    );
    let headerSize = 8;

    if (size === 0) {
      size = end - cursor;
    } else if (size === 1) {
      if (cursor + 16 > end) {
        break;
      }
      const hi = view.getUint32(cursor + 8, false);
      const lo = view.getUint32(cursor + 12, false);
      size = hi * 0x100000000 + lo;
      headerSize = 16;
    }

    if (size < headerSize || cursor + size > end) {
      break;
    }

    const entry: IsoBoxInfo = {
      type,
      size,
      offset: cursor,
      headerSize,
    };

    const extraHeader = CONTAINER_BOX_CHILD_OFFSETS[type];
    if (extraHeader !== undefined) {
      const childStart = cursor + headerSize + extraHeader;
      const childEnd = cursor + size;
      if (childStart < childEnd) {
        const children = readBoxTree(data, childStart, childEnd);
        if (children.length > 0) {
          entry.children = children;
        }
      }
    }

    boxes.push(entry);
    cursor += size;
  }

  return boxes;
}

/**
 * Parses an ISO BMFF / MP4 byte buffer into a hierarchical tree of boxes.
 */
export function inspectIsoBoxes(data: Uint8Array): IsoBoxInfo[] {
  return readBoxTree(data, 0, data.byteLength);
}

/**
 * Recursively finds all boxes matching `type` in an `inspectIsoBoxes` tree.
 */
export function findIsoBoxes(boxes: IsoBoxInfo[], type: string): IsoBoxInfo[] {
  const results: IsoBoxInfo[] = [];
  for (const b of boxes) {
    if (b.type === type) {
      results.push(b);
    }
    if (b.children) {
      results.push(...findIsoBoxes(b.children, type));
    }
  }
  return results;
}

/**
 * Returns a slice containing the raw payload (excluding box header) of an `IsoBoxInfo`.
 */
export function extractBoxPayload(
  data: Uint8Array,
  boxInfo: IsoBoxInfo,
): Uint8Array {
  return data.subarray(
    boxInfo.offset + boxInfo.headerSize,
    boxInfo.offset + boxInfo.size,
  );
}
