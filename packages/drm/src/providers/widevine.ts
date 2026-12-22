import type {
  DrmCapabilityReport,
  DrmLicenseContext,
  DrmProviderAdapter,
} from '@phantomframe/shared';
import {
  DEFAULT_VIDEO_CONTENT_TYPE,
  probeSingleKeySystem,
  WIDEVINE_KEY_SYSTEM,
  type MediaKeySystemAccessRequestor,
} from '../capability-probe.js';

export type WidevineRobustness = 'HW_SECURE_ALL' | 'SW_SECURE_CRYPTO';

export interface WidevineAdapterOptions {
  licenseUrl: string;
  robustness?: WidevineRobustness;
  headers?: Record<string, string>;
  serverCertificate?: Uint8Array;
  videoContentType?: string;
  fetchImpl?: typeof fetch;
  navigator?: MediaKeySystemAccessRequestor;
}

/**
 * Production-ready pluggable Widevine EME adapter.
 * Supply your commercial Widevine license proxy URL & optional auth headers.
 * Hardware blackout (Android TEE / ChromeOS) requires robustness = 'HW_SECURE_ALL' (Widevine L1).
 */
export class WidevineAdapter implements DrmProviderAdapter {
  readonly name: string;
  readonly keySystem = WIDEVINE_KEY_SYSTEM;

  private readonly licenseUrl: string;
  private readonly robustness: WidevineRobustness;
  private readonly headers: Record<string, string>;
  private readonly serverCertificate?: Uint8Array;
  private readonly videoContentType: string;
  private readonly fetchImpl: typeof fetch;
  private readonly nav?: MediaKeySystemAccessRequestor;

  constructor(options: WidevineAdapterOptions) {
    if (!options.licenseUrl) {
      throw new Error('WidevineAdapter requires a non-empty licenseUrl');
    }
    this.licenseUrl = options.licenseUrl;
    this.robustness = options.robustness ?? 'HW_SECURE_ALL';
    this.name =
      this.robustness === 'HW_SECURE_ALL'
        ? 'Widevine L1 (Hardware)'
        : 'Widevine L3 (Software)';
    this.headers = { ...(options.headers ?? {}) };
    this.serverCertificate = options.serverCertificate;
    this.videoContentType = options.videoContentType ?? DEFAULT_VIDEO_CONTENT_TYPE;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
    this.nav = options.navigator;
  }

  private getConfigurations(): MediaKeySystemConfiguration[] {
    return [
      {
        initDataTypes: ['cenc'],
        videoCapabilities: [
          {
            contentType: this.videoContentType,
            robustness: this.robustness,
          },
        ],
        distinctiveIdentifier: 'optional',
        persistentState: 'optional',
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
    const isHardware = supported && this.robustness === 'HW_SECURE_ALL';
    return {
      tier: supported
        ? isHardware
          ? 'HARDWARE_DRM'
          : 'SOFTWARE_DRM'
        : 'WEBGL_TEMPORAL',
      keySystem: supported ? this.keySystem : null,
      robustness: supported ? this.robustness : null,
      hardwareBlackoutGuaranteed: isHardware,
      supportedSystems: [
        {
          keySystem: this.keySystem,
          robustness: this.robustness,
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
      throw new Error(
        `Widevine (${this.robustness}) is not supported on this platform`,
      );
    }
    const mediaKeys = await access.createMediaKeys();
    if (
      this.serverCertificate &&
      typeof mediaKeys.setServerCertificate === 'function'
    ) {
      await mediaKeys.setServerCertificate(this.serverCertificate as BufferSource);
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
        `Widevine license request failed (${response.status}): ${detail || response.statusText}`,
      );
    }

    return await response.arrayBuffer();
  }
}
