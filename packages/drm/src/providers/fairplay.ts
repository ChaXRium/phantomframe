import type {
  DrmCapabilityReport,
  DrmLicenseContext,
  DrmProviderAdapter,
} from '@phantomframe/shared';
import {
  DEFAULT_VIDEO_CONTENT_TYPE,
  FAIRPLAY_KEY_SYSTEM_LEGACY,
  FAIRPLAY_KEY_SYSTEM_MODERN,
  probeSingleKeySystem,
  type MediaKeySystemAccessRequestor,
} from '../capability-probe.js';

export type FairPlayKeySystem =
  | typeof FAIRPLAY_KEY_SYSTEM_LEGACY
  | typeof FAIRPLAY_KEY_SYSTEM_MODERN;

export interface FairPlayAdapterOptions {
  licenseUrl: string;
  certificateUrl: string;
  keySystem?: FairPlayKeySystem;
  headers?: Record<string, string>;
  videoContentType?: string;
  fetchImpl?: typeof fetch;
  navigator?: MediaKeySystemAccessRequestor;
}

/**
 * Production-ready pluggable Apple FairPlay Streaming (FPS) EME adapter.
 * Loads the FairPlay DER application certificate from `certificateUrl`, attaches it
 * via `mediaKeys.setServerCertificate()`, and exchanges SPC -> CKC with `licenseUrl`.
 */
export class FairPlayAdapter implements DrmProviderAdapter {
  readonly name = 'FairPlay Streaming (Hardware)';
  readonly keySystem: FairPlayKeySystem;

  private readonly licenseUrl: string;
  private readonly certificateUrl: string;
  private readonly headers: Record<string, string>;
  private readonly videoContentType: string;
  private readonly fetchImpl: typeof fetch;
  private readonly nav?: MediaKeySystemAccessRequestor;
  private cachedCertificate: Uint8Array | null = null;

  constructor(options: FairPlayAdapterOptions) {
    if (!options.licenseUrl) {
      throw new Error('FairPlayAdapter requires a non-empty licenseUrl');
    }
    if (!options.certificateUrl) {
      throw new Error('FairPlayAdapter requires a non-empty certificateUrl');
    }
    this.licenseUrl = options.licenseUrl;
    this.certificateUrl = options.certificateUrl;
    this.keySystem = options.keySystem ?? FAIRPLAY_KEY_SYSTEM_LEGACY;
    this.headers = { ...(options.headers ?? {}) };
    this.videoContentType = options.videoContentType ?? DEFAULT_VIDEO_CONTENT_TYPE;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
    this.nav = options.navigator;
  }

  private getConfigurations(): MediaKeySystemConfiguration[] {
    return [
      {
        initDataTypes: ['sinf', 'skd', 'cenc'],
        videoCapabilities: [{ contentType: this.videoContentType }],
        sessionTypes: ['temporary'],
      },
    ];
  }

  private async resolveAccess(): Promise<{
    access: MediaKeySystemAccess;
    matchedKeySystem: FairPlayKeySystem;
  } | null> {
    const candidates: FairPlayKeySystem[] =
      this.keySystem === FAIRPLAY_KEY_SYSTEM_LEGACY
        ? [FAIRPLAY_KEY_SYSTEM_LEGACY, FAIRPLAY_KEY_SYSTEM_MODERN]
        : [FAIRPLAY_KEY_SYSTEM_MODERN, FAIRPLAY_KEY_SYSTEM_LEGACY];

    for (const ks of candidates) {
      const access = await probeSingleKeySystem(
        ks,
        this.getConfigurations(),
        this.nav,
      );
      if (access) {
        return { access, matchedKeySystem: ks };
      }
    }
    return null;
  }

  /**
   * Fetches and caches the FairPlay application server certificate (DER bytes).
   */
  async loadServerCertificate(
    ctx?: Partial<DrmLicenseContext>,
  ): Promise<Uint8Array> {
    if (this.cachedCertificate) {
      return this.cachedCertificate;
    }

    const reqHeaders: Record<string, string> = { ...this.headers };
    if (ctx?.sessionToken) {
      reqHeaders.Authorization = `Bearer ${ctx.sessionToken}`;
    }

    const response = await this.fetchImpl(this.certificateUrl, {
      method: 'GET',
      headers: reqHeaders,
    });

    if (!response.ok) {
      const detail = await response.text().catch(() => '');
      throw new Error(
        `FairPlay certificate fetch failed (${response.status}): ${detail || response.statusText}`,
      );
    }

    const buf = await response.arrayBuffer();
    if (buf.byteLength === 0) {
      throw new Error('FairPlay server certificate response was empty');
    }

    this.cachedCertificate = new Uint8Array(buf);
    return this.cachedCertificate;
  }

  async probe(): Promise<DrmCapabilityReport> {
    const resolved = await this.resolveAccess();
    const supported = resolved !== null;
    const matchedKeySystem = resolved?.matchedKeySystem ?? this.keySystem;

    return {
      tier: supported ? 'HARDWARE_DRM' : 'WEBGL_TEMPORAL',
      keySystem: supported ? matchedKeySystem : null,
      robustness: supported ? 'FAIRPLAY_HW' : null,
      hardwareBlackoutGuaranteed: supported,
      supportedSystems: [
        {
          keySystem: matchedKeySystem,
          robustness: 'FAIRPLAY_HW',
          supported,
        },
      ],
    };
  }

  async createMediaKeys(video: HTMLVideoElement): Promise<MediaKeys> {
    const resolved = await this.resolveAccess();
    if (!resolved) {
      throw new Error(
        `FairPlay (${this.keySystem}) is not supported on this platform`,
      );
    }

    const mediaKeys = await resolved.access.createMediaKeys();
    const cert = await this.loadServerCertificate();
    if (typeof mediaKeys.setServerCertificate === 'function') {
      await mediaKeys.setServerCertificate(cert as BufferSource);
    }
    if (typeof video.setMediaKeys === 'function') {
      await video.setMediaKeys(mediaKeys);
    }
    return mediaKeys;
  }

  async requestLicense(
    challenge: ArrayBuffer,
    ctx: DrmLicenseContext,
  ): Promise<ArrayBuffer> {
    const response = await this.fetchImpl(this.licenseUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/octet-stream',
        Authorization: `Bearer ${ctx.sessionToken}`,
        'X-PhantomFrame-Asset': ctx.assetId,
        ...this.headers,
      },
      body: challenge,
    });

    if (!response.ok) {
      const detail = await response.text().catch(() => '');
      throw new Error(
        `FairPlay license request failed (${response.status}): ${detail || response.statusText}`,
      );
    }

    return await response.arrayBuffer();
  }
}
