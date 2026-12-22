import type {
  DrmCapabilityReport,
  DrmLicenseContext,
  DrmProviderAdapter,
} from '@phantomframe/shared';
import {
  DEFAULT_VIDEO_CONTENT_TYPE,
  PLAYREADY_SL3000_KEY_SYSTEM,
  probeSingleKeySystem,
  type MediaKeySystemAccessRequestor,
} from '../capability-probe.js';

export type PlayReadyRobustness = '3000' | 'HW_SECURE_ALL' | '2000';

export interface PlayReadyAdapterOptions {
  licenseUrl: string;
  robustness?: PlayReadyRobustness;
  headers?: Record<string, string>;
  videoContentType?: string;
  fetchImpl?: typeof fetch;
  navigator?: MediaKeySystemAccessRequestor;
}

/**
 * Production-ready pluggable Microsoft PlayReady SL3000 EME adapter.
 * Targets `com.microsoft.playready.recommendation.3000` (Edge on Windows PMP + HDCP)
 * for OS-level hardware screenshot blackout.
 */
export class PlayReadyAdapter implements DrmProviderAdapter {
  readonly name: string;
  readonly keySystem = PLAYREADY_SL3000_KEY_SYSTEM;

  private readonly licenseUrl: string;
  private readonly robustness: PlayReadyRobustness;
  private readonly headers: Record<string, string>;
  private readonly videoContentType: string;
  private readonly fetchImpl: typeof fetch;
  private readonly nav?: MediaKeySystemAccessRequestor;

  constructor(options: PlayReadyAdapterOptions) {
    if (!options.licenseUrl) {
      throw new Error('PlayReadyAdapter requires a non-empty licenseUrl');
    }
    this.licenseUrl = options.licenseUrl;
    this.robustness = options.robustness ?? '3000';
    this.name =
      this.robustness === '2000'
        ? 'PlayReady SL2000 (Software)'
        : 'PlayReady SL3000 (Hardware)';
    this.headers = { ...(options.headers ?? {}) };
    this.videoContentType = options.videoContentType ?? DEFAULT_VIDEO_CONTENT_TYPE;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
    this.nav = options.navigator;
  }

  private getConfigurations(): MediaKeySystemConfiguration[] {
    const videoCapabilities: MediaKeySystemMediaCapability[] =
      this.robustness === '3000'
        ? [
            { contentType: this.videoContentType, robustness: '3000' },
            { contentType: this.videoContentType, robustness: 'HW_SECURE_ALL' },
          ]
        : [{ contentType: this.videoContentType, robustness: this.robustness }];

    return [
      {
        initDataTypes: ['cenc'],
        videoCapabilities,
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
    const isHardware =
      supported &&
      (this.robustness === '3000' || this.robustness === 'HW_SECURE_ALL');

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
        `PlayReady (${this.robustness}) is not supported on this platform`,
      );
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
    const response = await this.fetchImpl(this.licenseUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'text/xml; charset=utf-8',
        Authorization: `Bearer ${ctx.sessionToken}`,
        'X-PhantomFrame-Asset': ctx.assetId,
        ...this.headers,
      },
      body: challenge,
    });

    if (!response.ok) {
      const detail = await response.text().catch(() => '');
      throw new Error(
        `PlayReady license request failed (${response.status}): ${detail || response.statusText}`,
      );
    }

    return await response.arrayBuffer();
  }
}
