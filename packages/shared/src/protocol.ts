export const PROTOCOL_MAGIC_0 = 0x50; // 'P'
export const PROTOCOL_MAGIC_1 = 0x46; // 'F'
export const FRAME_HEADER_BYTES = 12;

/** No special payload flags (raw/uncompressed payload). */
export const FRAME_FLAG_NONE = 0x00;

/**
 * Indicates deflate-raw compressed payload.
 * For `SHARE_CHUNK` (0x03) with `FRAME_FLAG_COMPRESSED`:
 *   - bytes `[0..3]` are `[shareIndex, shareCount, 0, 0]` (uncompressed chunk subheader)
 *   - bytes `[4..]` are `applyStreamMask(deflateRaw(shareRgba), (streamSeed ^ (shareIndex + 1)) >>> 0)`
 * Applying XOR stream masking AFTER deflate-raw preserves full compression efficiency on
 * structured image/share tiles before obfuscating the wire bytes.
 */
export const FRAME_FLAG_COMPRESSED = 0x01;

export enum FrameOpcode {
  HANDSHAKE_META = 0x01,
  TILE_LUT = 0x02,
  SHARE_CHUNK = 0x03,
  WATERMARK_PLANE = 0x04,
  ROTATE_EPOCH = 0x05,
  REVOKE = 0x06,
  CLIENT_TELEMETRY = 0x07,
}

const VALID_OPCODES = new Set<number>([
  FrameOpcode.HANDSHAKE_META,
  FrameOpcode.TILE_LUT,
  FrameOpcode.SHARE_CHUNK,
  FrameOpcode.WATERMARK_PLANE,
  FrameOpcode.ROTATE_EPOCH,
  FrameOpcode.REVOKE,
  FrameOpcode.CLIENT_TELEMETRY,
]);

export interface DecodedFrame {
  opcode: FrameOpcode;
  flags: number;
  seq: number;
  payload: Uint8Array;
}

/**
 * Encodes a binary PhantomFrame message with a 12-byte big-endian header:
 * [0x50, 0x46, opcode:u8, flags:u8, seq:u32be, payloadLen:u32be] + payload
 */
export function encodeFrame(
  opcode: FrameOpcode,
  payload: Uint8Array,
  seq = 0,
  flags = 0,
): Uint8Array {
  if (!VALID_OPCODES.has(opcode)) {
    throw new RangeError(`Invalid PhantomFrame opcode: 0x${opcode.toString(16)}`);
  }
  const out = new Uint8Array(FRAME_HEADER_BYTES + payload.byteLength);
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength);

  out[0] = PROTOCOL_MAGIC_0;
  out[1] = PROTOCOL_MAGIC_1;
  out[2] = opcode & 0xff;
  out[3] = flags & 0xff;
  view.setUint32(4, seq >>> 0, false);
  view.setUint32(8, payload.byteLength >>> 0, false);
  out.set(payload, FRAME_HEADER_BYTES);

  return out;
}

/**
 * Decodes and validates a binary PhantomFrame message.
 */
export function decodeFrame(buf: Uint8Array): DecodedFrame {
  if (buf.byteLength < FRAME_HEADER_BYTES) {
    throw new RangeError(
      `Frame too short: expected at least ${FRAME_HEADER_BYTES} bytes, got ${buf.byteLength}`,
    );
  }
  if (buf[0] !== PROTOCOL_MAGIC_0 || buf[1] !== PROTOCOL_MAGIC_1) {
    throw new Error(
      `Invalid frame magic: expected 0x5046, got 0x${buf[0].toString(16).padStart(2, '0')}${buf[1].toString(16).padStart(2, '0')}`,
    );
  }

  const opcode = buf[2];
  if (!VALID_OPCODES.has(opcode)) {
    throw new RangeError(`Unknown frame opcode: 0x${opcode.toString(16)}`);
  }

  const flags = buf[3];
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const seq = view.getUint32(4, false);
  const payloadLen = view.getUint32(8, false);

  const expectedLen = FRAME_HEADER_BYTES + payloadLen;
  if (buf.byteLength !== expectedLen) {
    throw new RangeError(
      `Frame length mismatch: header declares ${payloadLen} payload bytes (${expectedLen} total), got ${buf.byteLength}`,
    );
  }

  const payload = buf.subarray(FRAME_HEADER_BYTES, expectedLen);
  return {
    opcode: opcode as FrameOpcode,
    flags,
    seq,
    payload,
  };
}
