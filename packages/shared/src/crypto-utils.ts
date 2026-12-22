const BASE64URL_ALPHABET =
  'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';

const BASE64URL_LOOKUP = new Int16Array(128).fill(-1);
for (let i = 0; i < BASE64URL_ALPHABET.length; i++) {
  BASE64URL_LOOKUP[BASE64URL_ALPHABET.charCodeAt(i)] = i;
}

/**
 * Mulberry32 deterministic 32-bit PRNG returning values in [0, 1).
 */
export function createPrng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * FNV-1a 32-bit unsigned hash converting an arbitrary string into a PRNG seed.
 */
export function hashStringToSeed(str: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    hash ^= str.charCodeAt(i) & 0xff;
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash >>> 0;
}

/**
 * Generates a deterministic Fisher–Yates permutation of [0, tileCount - 1].
 * Maps destination index -> source index (or vice versa consistently with invertTilePermutation).
 */
export function generateTilePermutation(tileCount: number, seed: number): Uint16Array {
  if (!Number.isInteger(tileCount) || tileCount < 0 || tileCount > 65535) {
    throw new RangeError(`tileCount must be an integer in [0, 65535], got ${tileCount}`);
  }
  const perm = new Uint16Array(tileCount);
  for (let i = 0; i < tileCount; i++) {
    perm[i] = i;
  }
  const rand = createPrng(seed);
  for (let i = tileCount - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    const tmp = perm[i];
    perm[i] = perm[j];
    perm[j] = tmp;
  }
  return perm;
}

/**
 * Computes the inverse of a tile permutation such that inv[perm[i]] === i.
 */
export function invertTilePermutation(perm: Uint16Array): Uint16Array {
  const inv = new Uint16Array(perm.length);
  for (let i = 0; i < perm.length; i++) {
    const target = perm[i];
    if (target >= perm.length) {
      throw new RangeError(`Permutation entry ${target} out of range for length ${perm.length}`);
    }
    inv[target] = i;
  }
  return inv;
}

/**
 * Encodes an inverse tile permutation (dstTileIndex -> srcTileIndex) into an RGBA8
 * lookup texture of dimensions (cols x rows) for WebGL2 GPU unscrambling.
 *
 * Texel at (dstCol, dstRow) stores:
 *   R = srcCol & 0xff
 *   G = srcRow & 0xff
 *   B = ((srcCol >> 8) & 0x0f) | (((srcRow >> 8) & 0x0f) << 4)
 *   A = 255
 *
 * For standard grids (cols <= 255, rows <= 255), R = srcCol, G = srcRow, B = 0, A = 255.
 */
export function encodeTileLutRgba(
  invPerm: Uint16Array,
  cols: number,
  rows: number,
): Uint8Array {
  const tileCount = cols * rows;
  if (invPerm.length !== tileCount) {
    throw new RangeError(
      `invPerm length (${invPerm.length}) must equal cols * rows (${tileCount})`,
    );
  }
  const rgba = new Uint8Array(tileCount * 4);
  for (let dstIdx = 0; dstIdx < tileCount; dstIdx++) {
    const srcIdx = invPerm[dstIdx];
    const srcCol = srcIdx % cols;
    const srcRow = Math.floor(srcIdx / cols);
    const offset = dstIdx * 4;
    rgba[offset] = srcCol & 0xff;
    rgba[offset + 1] = srcRow & 0xff;
    rgba[offset + 2] = ((srcCol >>> 8) & 0x0f) | (((srcRow >>> 8) & 0x0f) << 4);
    rgba[offset + 3] = 255;
  }
  return rgba;
}

/**
 * Deterministic XOR stream mask for lightweight transport obfuscation.
 * Invoking applyStreamMask twice with the same seed recovers the exact original bytes.
 */
export function applyStreamMask(data: Uint8Array, seed: number): Uint8Array {
  const out = new Uint8Array(data.byteLength);
  let state = seed >>> 0;
  let i = 0;
  const len = data.byteLength;

  while (i < len) {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    const word = (t ^ (t >>> 14)) >>> 0;

    out[i] = data[i] ^ (word & 0xff);
    if (i + 1 < len) out[i + 1] = data[i + 1] ^ ((word >>> 8) & 0xff);
    if (i + 2 < len) out[i + 2] = data[i + 2] ^ ((word >>> 16) & 0xff);
    if (i + 3 < len) out[i + 3] = data[i + 3] ^ ((word >>> 24) & 0xff);
    i += 4;
  }

  return out;
}

/**
 * Isomorphic RFC 4648 Base64URL encoder (unpadded, works identically in Node and Browser).
 */
export function bytesToBase64Url(bytes: Uint8Array): string {
  let out = '';
  const len = bytes.length;
  let i = 0;

  while (i + 2 < len) {
    const n = (bytes[i] << 16) | (bytes[i + 1] << 8) | bytes[i + 2];
    out +=
      BASE64URL_ALPHABET[(n >>> 18) & 63] +
      BASE64URL_ALPHABET[(n >>> 12) & 63] +
      BASE64URL_ALPHABET[(n >>> 6) & 63] +
      BASE64URL_ALPHABET[n & 63];
    i += 3;
  }

  const rem = len - i;
  if (rem === 1) {
    const n = bytes[i];
    out += BASE64URL_ALPHABET[(n >>> 2) & 63] + BASE64URL_ALPHABET[(n << 4) & 63];
  } else if (rem === 2) {
    const n = (bytes[i] << 8) | bytes[i + 1];
    out +=
      BASE64URL_ALPHABET[(n >>> 10) & 63] +
      BASE64URL_ALPHABET[(n >>> 4) & 63] +
      BASE64URL_ALPHABET[(n << 2) & 63];
  }

  return out;
}

/**
 * Isomorphic RFC 4648 Base64URL decoder (accepts padded or unpadded input).
 */
export function base64UrlToBytes(b64url: string): Uint8Array {
  const cleaned = b64url.replace(/=+$/, '');
  const len = cleaned.length;
  const rem = len % 4;
  if (rem === 1) {
    throw new Error('Invalid base64url string length');
  }

  const byteLen = Math.floor((len * 3) / 4);
  const out = new Uint8Array(byteLen);
  let outIdx = 0;
  let i = 0;

  const decodeChar = (ch: string): number => {
    const code = ch.charCodeAt(0);
    const val = code < 128 ? BASE64URL_LOOKUP[code] : -1;
    if (val < 0) {
      throw new Error(`Invalid base64url character: '${ch}'`);
    }
    return val;
  };

  while (i + 3 < len) {
    const a = decodeChar(cleaned[i]);
    const b = decodeChar(cleaned[i + 1]);
    const c = decodeChar(cleaned[i + 2]);
    const d = decodeChar(cleaned[i + 3]);
    out[outIdx++] = (a << 2) | (b >>> 4);
    out[outIdx++] = ((b & 0x0f) << 4) | (c >>> 2);
    out[outIdx++] = ((c & 0x03) << 6) | d;
    i += 4;
  }

  if (rem === 2) {
    const a = decodeChar(cleaned[i]);
    const b = decodeChar(cleaned[i + 1]);
    out[outIdx++] = (a << 2) | (b >>> 4);
  } else if (rem === 3) {
    const a = decodeChar(cleaned[i]);
    const b = decodeChar(cleaned[i + 1]);
    const c = decodeChar(cleaned[i + 2]);
    out[outIdx++] = (a << 2) | (b >>> 4);
    out[outIdx++] = ((b & 0x0f) << 4) | (c >>> 2);
  }

  return out;
}
