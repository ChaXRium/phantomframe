import {
  base64UrlToBytes,
  bytesToBase64Url,
  type DrmCapabilityReport,
  type DrmLicenseContext,
  type DrmProviderAdapter,
} from '@phantomframe/shared';
import {
  CLEARKEY_KEY_SYSTEM,
  DEFAULT_VIDEO_CONTENT_TYPE,
  probeSingleKeySystem,
  type MediaKeySystemAccessRequestor,
} from '../capability-probe.js';

export interface ClearKeyEntry {
  kid: Uint8Array;
  key: Uint8Array;
}

export interface ClearKeyJwk {
  kty: 'oct';
  k: string;
  kid: string;
}

export interface ClearKeyLicenseObject {
  keys: ClearKeyJwk[];
  type: 'temporary';
}

export interface ClearKeyChallenge {
  kids: string[];
  type?: string;
}

export interface ClearKeyAdapterOptions {
  licenseUrl: string;
  headers?: Record<string, string>;
  videoContentType?: string;
  fetchImpl?: typeof fetch;
  navigator?: MediaKeySystemAccessRequestor;
}

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

/**
 * Encodes a list of (kid, key) pairs into a W3C EME ClearKey JWK license payload:
 * `{"keys":[{"kty":"oct","k":"...","kid":"..."}],"type":"temporary"}`
 */
export function buildClearKeyLicensePayload(keys: ClearKeyEntry[]): Uint8Array {
  if (!Array.isArray(keys) || keys.length === 0) {
    throw new Error('ClearKey license requires at least one { kid, key } entry');
  }

  const jwks: ClearKeyJwk[] = keys.map((entry, idx) => {
    if (!(entry.kid instanceof Uint8Array) || entry.kid.byteLength !== 16) {
      throw new RangeError(
        `ClearKey entry[${idx}].kid must be a 16-byte Uint8Array (got ${entry.kid?.byteLength})`,
      );
    }
    if (!(entry.key instanceof Uint8Array) || entry.key.byteLength !== 16) {
      throw new RangeError(
        `ClearKey entry[${idx}].key must be a 16-byte Uint8Array (got ${entry.key?.byteLength})`,
      );
    }
    return {
      kty: 'oct',
      k: bytesToBase64Url(entry.key),
      kid: bytesToBase64Url(entry.kid),
    };
  });

  const payload: ClearKeyLicenseObject = {
    keys: jwks,
    type: 'temporary',
  };

  return textEncoder.encode(JSON.stringify(payload));
}

/**
 * Parses a W3C EME ClearKey license request challenge (`{"kids":["..."],"type":"temporary"}`).
 */
export function parseClearKeyChallenge(
  challenge: ArrayBuffer | Uint8Array,
): ClearKeyChallenge {
  const bytes =
    challenge instanceof Uint8Array ? challenge : new Uint8Array(challenge);
  let parsed: unknown;
  try {
    parsed = JSON.parse(textDecoder.decode(bytes));
  } catch (err) {
    throw new Error(
      `Invalid ClearKey challenge JSON: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  if (
    typeof parsed !== 'object' ||
    parsed === null ||
    !Array.isArray((parsed as { kids?: unknown }).kids)
  ) {
    throw new Error('ClearKey challenge must be a JSON object with a "kids" string array');
  }

  const rawKids = (parsed as { kids: unknown[] }).kids;
  const kids: string[] = rawKids.map((item, idx) => {
    if (typeof item !== 'string' || item.length === 0) {
      throw new Error(`ClearKey challenge kids[${idx}] must be a non-empty base64url string`);
    }
    return item;
  });

  const type = (parsed as { type?: unknown }).type;
  return typeof type === 'string' ? { kids, type } : { kids };
}

/**
 * Decodes a W3C ClearKey JSON JWK license payload back into raw 16-byte `(kid, key)` pairs.
 */
export function parseClearKeyLicensePayload(
  payload: ArrayBuffer | Uint8Array,
): ClearKeyEntry[] {
  const bytes =
    payload instanceof Uint8Array ? payload : new Uint8Array(payload);
  let parsed: unknown;
  try {
    parsed = JSON.parse(textDecoder.decode(bytes));
  } catch (err) {
    throw new Error(
      `Invalid ClearKey license JSON: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  if (
    typeof parsed !== 'object' ||
    parsed === null ||
    !Array.isArray((parsed as { keys?: unknown }).keys)
  ) {
    throw new Error('ClearKey license must be a JSON object with a "keys" array');
  }

  return (parsed as { keys: unknown[] }).keys.map((raw, idx) => {
    if (typeof raw !== 'object' || raw === null) {
      throw new Error(`ClearKey license keys[${idx}] must be an object`);
    }
    const obj = raw as Record<string, unknown>;
    if (obj.kty !== 'oct') {
      throw new Error(`ClearKey license keys[${idx}].kty must be "oct"`);
    }
    if (typeof obj.kid !== 'string' || typeof obj.k !== 'string') {
      throw new Error(`ClearKey license keys[${idx}] must contain string "kid" and "k"`);
    }
    const kid = base64UrlToBytes(obj.kid);
    const key = base64UrlToBytes(obj.k);
    if (kid.byteLength !== 16 || key.byteLength !== 16) {
      throw new RangeError(
        `ClearKey license keys[${idx}] decoded kid/key must each be 16 bytes`,
      );
    }
    return { kid, key };
  });
}

/**
 * Fully working W3C ClearKey EME adapter for zero-license local/CI testing and
 * MSE+EME lifecycle verification. Does NOT provide hardware TEE blackout.
 */
export class ClearKeyAdapter implements DrmProviderAdapter {
  readonly name = 'ClearKey (W3C Demo)';
  readonly keySystem = CLEARKEY_KEY_SYSTEM;

  private readonly licenseUrl: string;
  private readonly headers: Record<string, string>;
  private readonly videoContentType: string;
  private readonly fetchImpl: typeof fetch;
  private readonly nav?: MediaKeySystemAccessRequestor;

  constructor(options: ClearKeyAdapterOptions) {
    if (!options.licenseUrl) {
      throw new Error('ClearKeyAdapter requires a non-empty licenseUrl');
    }
    this.licenseUrl = options.licenseUrl;
    this.headers = { ...(options.headers ?? {}) };
    this.videoContentType = options.videoContentType ?? DEFAULT_VIDEO_CONTENT_TYPE;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
    this.nav = options.navigator;
  }

  private getConfigurations(): MediaKeySystemConfiguration[] {
    return [
      {
        initDataTypes: ['cenc'],
        videoCapabilities: [{ contentType: this.videoContentType }],
        sessionTypes: ['temporary'],
      },
    ];
  }

  async probe(): Promise<DrmCapabilityReport> {
    const access = await probeSingleKeySystem(
      this.keySystem,
      this.getConfigurations(),
      this.nav,
    );
    const supported = access !== null;
    return {
      tier: supported ? 'CLEARKEY_DEMO' : 'WEBGL_TEMPORAL',
      keySystem: supported ? this.keySystem : null,
      robustness: supported ? 'CLEARKEY_SW' : null,
      hardwareBlackoutGuaranteed: false,
      supportedSystems: [
        {
          keySystem: this.keySystem,
          robustness: 'CLEARKEY_SW',
          supported,
        },
      ],
    };
  }

  async createMediaKeys(video: HTMLVideoElement): Promise<MediaKeys> {
    const access = await probeSingleKeySystem(
      this.keySystem,
      this.getConfigurations(),
      this.nav,
    );
    if (!access) {
      throw new Error(`Key system "${this.keySystem}" is not supported in this browser`);
    }
    const mediaKeys = await access.createMediaKeys();
    if (typeof video.setMediaKeys === 'function') {
      await video.setMediaKeys(mediaKeys);
    }
    return mediaKeys;
  }

  async requestLicense(
    challenge: ArrayBuffer,
    ctx: DrmLicenseContext,
  ): Promise<ArrayBuffer> {
    const parsed = parseClearKeyChallenge(challenge);
    const body = JSON.stringify({
      kids: parsed.kids,
      type: parsed.type ?? 'temporary',
      assetId: ctx.assetId,
    });

    const response = await this.fetchImpl(this.licenseUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${ctx.sessionToken}`,
        'X-PhantomFrame-Asset': ctx.assetId,
        ...this.headers,
      },
      body,
    });

    if (!response.ok) {
      const detail = await response.text().catch(() => '');
      throw new Error(
        `ClearKey license request failed (${response.status}): ${detail || response.statusText}`,
      );
    }

    return await response.arrayBuffer();
  }
}
