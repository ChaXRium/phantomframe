import { describe, expect, it, vi } from 'vitest';
import {
  CLEARKEY_KEY_SYSTEM,
  FAIRPLAY_KEY_SYSTEM_LEGACY,
  FAIRPLAY_KEY_SYSTEM_MODERN,
  PLAYREADY_SL3000_KEY_SYSTEM,
  probeDrmCapabilities,
  WIDEVINE_KEY_SYSTEM,
  type MediaKeySystemAccessRequestor,
} from '../src/capability-probe.js';

function createMockAccess(
  keySystem: string,
  robustness = '',
): MediaKeySystemAccess {
  return {
    keySystem,
    getConfiguration: () => ({
      initDataTypes: ['cenc'],
      videoCapabilities: [
        { contentType: 'video/mp4; codecs="avc1.42E01E"', robustness },
      ],
    }),
    createMediaKeys: async () => ({}) as MediaKeys,
  } as unknown as MediaKeySystemAccess;
}

function mockNavigator(
  matcher: (
    keySystem: string,
    configs: MediaKeySystemConfiguration[],
  ) => MediaKeySystemAccess | null,
): MediaKeySystemAccessRequestor {
  return {
    requestMediaKeySystemAccess: vi.fn(
      async (keySystem: string, configs: MediaKeySystemConfiguration[]) => {
        const res = matcher(keySystem, configs);
        if (!res) {
          throw new Error(`NotSupportedError: ${keySystem}`);
        }
        return res;
      },
    ),
  };
}

describe('probeDrmCapabilities', () => {
  it('selects PlayReady SL3000 first on Edge/Windows even when Widevine L3 and ClearKey are present', async () => {
    const nav = mockNavigator((ks, configs) => {
      if (ks === PLAYREADY_SL3000_KEY_SYSTEM) {
        const has3000 = configs[0]?.videoCapabilities?.some(
          (v) => v.robustness === '3000' || v.robustness === 'HW_SECURE_ALL',
        );
        return has3000 ? createMockAccess(ks, '3000') : null;
      }
      if (
        ks === WIDEVINE_KEY_SYSTEM &&
        configs[0]?.videoCapabilities?.[0]?.robustness === 'SW_SECURE_CRYPTO'
      ) {
        return createMockAccess(ks, 'SW_SECURE_CRYPTO');
      }
      if (ks === CLEARKEY_KEY_SYSTEM) {
        return createMockAccess(ks);
      }
      return null;
    });

    const report = await probeDrmCapabilities(nav);

    expect(report.tier).toBe('HARDWARE_DRM');
    expect(report.keySystem).toBe(PLAYREADY_SL3000_KEY_SYSTEM);
    expect(report.robustness).toBe('3000');
    expect(report.hardwareBlackoutGuaranteed).toBe(true);
    expect(report.supportedSystems).toHaveLength(6);
    expect(report.supportedSystems[0]).toEqual({
      keySystem: PLAYREADY_SL3000_KEY_SYSTEM,
      robustness: '3000',
      supported: true,
    });
  });

  it('selects FairPlay on Safari (both com.apple.fps.1_0 and com.apple.fps) with hardwareBlackoutGuaranteed=true', async () => {
    const safariLegacy = mockNavigator((ks) =>
      ks === FAIRPLAY_KEY_SYSTEM_LEGACY ? createMockAccess(ks) : null,
    );
    const legacyReport = await probeDrmCapabilities(safariLegacy);
    expect(legacyReport.tier).toBe('HARDWARE_DRM');
    expect(legacyReport.keySystem).toBe(FAIRPLAY_KEY_SYSTEM_LEGACY);
    expect(legacyReport.hardwareBlackoutGuaranteed).toBe(true);

    const safariModern = mockNavigator((ks) =>
      ks === FAIRPLAY_KEY_SYSTEM_MODERN ? createMockAccess(ks) : null,
    );
    const modernReport = await probeDrmCapabilities(safariModern);
    expect(modernReport.tier).toBe('HARDWARE_DRM');
    expect(modernReport.keySystem).toBe(FAIRPLAY_KEY_SYSTEM_MODERN);
    expect(modernReport.hardwareBlackoutGuaranteed).toBe(true);
  });

  it('selects Widevine L1 (HW_SECURE_ALL) on Android/ChromeOS with hardwareBlackoutGuaranteed=true', async () => {
    const androidNav = mockNavigator((ks, configs) => {
      if (ks === WIDEVINE_KEY_SYSTEM) {
        const rob = configs[0]?.videoCapabilities?.[0]?.robustness;
        if (rob === 'HW_SECURE_ALL' || rob === 'SW_SECURE_CRYPTO') {
          return createMockAccess(ks, rob);
        }
      }
      if (ks === CLEARKEY_KEY_SYSTEM) {
        return createMockAccess(ks);
      }
      return null;
    });

    const report = await probeDrmCapabilities(androidNav);
    expect(report.tier).toBe('HARDWARE_DRM');
    expect(report.keySystem).toBe(WIDEVINE_KEY_SYSTEM);
    expect(report.robustness).toBe('HW_SECURE_ALL');
    expect(report.hardwareBlackoutGuaranteed).toBe(true);
  });

  it('honestly reports Widevine L3 (SW_SECURE_CRYPTO) on Desktop Chrome as SOFTWARE_DRM with hardwareBlackoutGuaranteed=false', async () => {
    const desktopChrome = mockNavigator((ks, configs) => {
      if (
        ks === WIDEVINE_KEY_SYSTEM &&
        configs[0]?.videoCapabilities?.[0]?.robustness === 'SW_SECURE_CRYPTO'
      ) {
        return createMockAccess(ks, 'SW_SECURE_CRYPTO');
      }
      if (ks === CLEARKEY_KEY_SYSTEM) {
        return createMockAccess(ks);
      }
      return null;
    });

    const report = await probeDrmCapabilities(desktopChrome);
    expect(report.tier).toBe('SOFTWARE_DRM');
    expect(report.keySystem).toBe(WIDEVINE_KEY_SYSTEM);
    expect(report.robustness).toBe('SW_SECURE_CRYPTO');
    expect(report.hardwareBlackoutGuaranteed).toBe(false);
  });

  it('reports ClearKey-only browsers as CLEARKEY_DEMO with hardwareBlackoutGuaranteed=false', async () => {
    const clearKeyOnly = mockNavigator((ks) =>
      ks === CLEARKEY_KEY_SYSTEM ? createMockAccess(ks) : null,
    );

    const report = await probeDrmCapabilities(clearKeyOnly);
    expect(report.tier).toBe('CLEARKEY_DEMO');
    expect(report.keySystem).toBe(CLEARKEY_KEY_SYSTEM);
    expect(report.hardwareBlackoutGuaranteed).toBe(false);
  });

  it('falls back to WEBGL_TEMPORAL when all key systems fail or EME API is missing', async () => {
    const noneSupported = mockNavigator(() => null);
    const report1 = await probeDrmCapabilities(noneSupported);
    expect(report1.tier).toBe('WEBGL_TEMPORAL');
    expect(report1.keySystem).toBeNull();
    expect(report1.robustness).toBeNull();
    expect(report1.hardwareBlackoutGuaranteed).toBe(false);
    expect(report1.supportedSystems.every((s) => !s.supported)).toBe(true);

    const noEmeApi: MediaKeySystemAccessRequestor = {};
    const report2 = await probeDrmCapabilities(noEmeApi);
    expect(report2.tier).toBe('WEBGL_TEMPORAL');
    expect(report2.keySystem).toBeNull();
    expect(report2.hardwareBlackoutGuaranteed).toBe(false);
  });

  it('probes key systems in strict security priority order', async () => {
    const calls: string[] = [];
    const nav: MediaKeySystemAccessRequestor = {
      requestMediaKeySystemAccess: async (ks, configs) => {
        const rob = configs[0]?.videoCapabilities?.[0]?.robustness ?? '';
        calls.push(`${ks}:${rob}`);
        throw new Error('unsupported');
      },
    };

    await probeDrmCapabilities(nav);

    expect(calls).toEqual([
      `${PLAYREADY_SL3000_KEY_SYSTEM}:3000`,
      `${FAIRPLAY_KEY_SYSTEM_LEGACY}:`,
      `${FAIRPLAY_KEY_SYSTEM_MODERN}:`,
      `${WIDEVINE_KEY_SYSTEM}:HW_SECURE_ALL`,
      `${WIDEVINE_KEY_SYSTEM}:SW_SECURE_CRYPTO`,
      `${CLEARKEY_KEY_SYSTEM}:`,
    ]);
  });
});
