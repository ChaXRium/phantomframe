import type {
  DrmCapabilityReport,
  DrmSystemSupport,
  SecurityTier,
} from '@phantomframe/shared';

export const PLAYREADY_SL3000_KEY_SYSTEM =
  'com.microsoft.playready.recommendation.3000';
export const FAIRPLAY_KEY_SYSTEM_LEGACY = 'com.apple.fps.1_0';
export const FAIRPLAY_KEY_SYSTEM_MODERN = 'com.apple.fps';
export const WIDEVINE_KEY_SYSTEM = 'com.widevine.alpha';
export const CLEARKEY_KEY_SYSTEM = 'org.w3.clearkey';

export const DEFAULT_VIDEO_CONTENT_TYPE = 'video/mp4; codecs="avc1.42E01E"';

/**
 * Minimal duck-typed Navigator interface for EME probing so browser `navigator`
 * and unit-test mocks are equally accepted.
 */
export interface MediaKeySystemAccessRequestor {
  requestMediaKeySystemAccess?: (
    keySystem: string,
    supportedConfigurations: MediaKeySystemConfiguration[],
  ) => Promise<MediaKeySystemAccess>;
}

interface ProbeCandidate {
  keySystem: string;
  reportedRobustness: string;
  tier: SecurityTier;
  hardwareBlackoutGuaranteed: boolean;
  configurations: MediaKeySystemConfiguration[];
}

function buildProbeCandidates(videoContentType: string): ProbeCandidate[] {
  return [
    {
      keySystem: PLAYREADY_SL3000_KEY_SYSTEM,
      reportedRobustness: '3000',
      tier: 'HARDWARE_DRM',
      hardwareBlackoutGuaranteed: true,
      configurations: [
        {
          initDataTypes: ['cenc'],
          videoCapabilities: [
            { contentType: videoContentType, robustness: '3000' },
            { contentType: videoContentType, robustness: 'HW_SECURE_ALL' },
          ],
          sessionTypes: ['temporary'],
        },
      ],
    },
    {
      keySystem: FAIRPLAY_KEY_SYSTEM_LEGACY,
      reportedRobustness: 'FAIRPLAY_HW',
      tier: 'HARDWARE_DRM',
      hardwareBlackoutGuaranteed: true,
      configurations: [
        {
          initDataTypes: ['sinf', 'skd', 'cenc'],
          videoCapabilities: [{ contentType: videoContentType }],
          sessionTypes: ['temporary'],
        },
      ],
    },
    {
      keySystem: FAIRPLAY_KEY_SYSTEM_MODERN,
      reportedRobustness: 'FAIRPLAY_HW',
      tier: 'HARDWARE_DRM',
      hardwareBlackoutGuaranteed: true,
      configurations: [
        {
          initDataTypes: ['sinf', 'skd', 'cenc'],
          videoCapabilities: [{ contentType: videoContentType }],
          sessionTypes: ['temporary'],
        },
      ],
    },
    {
      keySystem: WIDEVINE_KEY_SYSTEM,
      reportedRobustness: 'HW_SECURE_ALL',
      tier: 'HARDWARE_DRM',
      hardwareBlackoutGuaranteed: true,
      configurations: [
        {
          initDataTypes: ['cenc'],
          videoCapabilities: [
            { contentType: videoContentType, robustness: 'HW_SECURE_ALL' },
          ],
          sessionTypes: ['temporary'],
        },
      ],
    },
    {
      keySystem: WIDEVINE_KEY_SYSTEM,
      reportedRobustness: 'SW_SECURE_CRYPTO',
      tier: 'SOFTWARE_DRM',
      hardwareBlackoutGuaranteed: false,
      configurations: [
        {
          initDataTypes: ['cenc'],
          videoCapabilities: [
            { contentType: videoContentType, robustness: 'SW_SECURE_CRYPTO' },
          ],
          sessionTypes: ['temporary'],
        },
      ],
    },
    {
      keySystem: CLEARKEY_KEY_SYSTEM,
      reportedRobustness: 'CLEARKEY_SW',
      tier: 'CLEARKEY_DEMO',
      hardwareBlackoutGuaranteed: false,
      configurations: [
        {
          initDataTypes: ['cenc'],
          videoCapabilities: [{ contentType: videoContentType }],
          sessionTypes: ['temporary'],
        },
      ],
    },
  ];
}

export function resolveMediaKeySystemRequestor(
  nav?: MediaKeySystemAccessRequestor,
): MediaKeySystemAccessRequestor | undefined {
  if (nav !== undefined) {
    return nav;
  }
  if (typeof globalThis !== 'undefined' && 'navigator' in globalThis) {
    return globalThis.navigator as unknown as MediaKeySystemAccessRequestor;
  }
  return undefined;
}

/**
 * Probes a single key system + configuration set and returns the granted
 * MediaKeySystemAccess (or null if unsupported or unavailable).
 */
export async function probeSingleKeySystem(
  keySystem: string,
  configurations: MediaKeySystemConfiguration[],
  nav?: MediaKeySystemAccessRequestor,
): Promise<MediaKeySystemAccess | null> {
  const target = resolveMediaKeySystemRequestor(nav);
  if (!target || typeof target.requestMediaKeySystemAccess !== 'function') {
    return null;
  }
  try {
    return await target.requestMediaKeySystemAccess(keySystem, configurations);
  } catch {
    return null;
  }
}

/**
 * Probes browser EME / DRM capabilities in strict security priority order:
 * 1. PlayReady SL3000 (Edge / Windows PMP)     -> HARDWARE_DRM, hardwareBlackoutGuaranteed: true
 * 2. FairPlay (Safari / macOS / iOS)           -> HARDWARE_DRM, hardwareBlackoutGuaranteed: true
 * 3. Widevine L1 HW_SECURE_ALL (Android/CrOS)  -> HARDWARE_DRM, hardwareBlackoutGuaranteed: true
 * 4. Widevine L3 SW_SECURE_CRYPTO (Desktop)    -> SOFTWARE_DRM, hardwareBlackoutGuaranteed: false
 * 5. ClearKey (W3C Demo)                       -> CLEARKEY_DEMO, hardwareBlackoutGuaranteed: false
 * 6. Fallback                                  -> WEBGL_TEMPORAL, hardwareBlackoutGuaranteed: false
 *
 * Always reports honestly whether OS-level hardware blackout (TEE / HDCP) is guaranteed.
 */
export async function probeDrmCapabilities(
  nav?: MediaKeySystemAccessRequestor,
  videoContentType: string = DEFAULT_VIDEO_CONTENT_TYPE,
): Promise<DrmCapabilityReport> {
  const candidates = buildProbeCandidates(videoContentType);
  const target = resolveMediaKeySystemRequestor(nav);
  const supportedSystems: DrmSystemSupport[] = [];

  if (!target || typeof target.requestMediaKeySystemAccess !== 'function') {
    return {
      tier: 'WEBGL_TEMPORAL',
      keySystem: null,
      robustness: null,
      hardwareBlackoutGuaranteed: false,
      supportedSystems: candidates.map((c) => ({
        keySystem: c.keySystem,
        robustness: c.reportedRobustness,
        supported: false,
      })),
    };
  }

  let selected: {
    tier: SecurityTier;
    keySystem: string;
    robustness: string;
    hardwareBlackoutGuaranteed: boolean;
  } | null = null;

  for (const candidate of candidates) {
    let supported = false;
    let resolvedRobustness = candidate.reportedRobustness;

    try {
      const access = await target.requestMediaKeySystemAccess(
        candidate.keySystem,
        candidate.configurations,
      );
      if (access) {
        supported = true;
        if (typeof access.getConfiguration === 'function') {
          const cfg = access.getConfiguration();
          const grantedRobustness = cfg?.videoCapabilities?.[0]?.robustness;
          if (grantedRobustness && grantedRobustness.length > 0) {
            resolvedRobustness = grantedRobustness;
          }
        }
      }
    } catch {
      supported = false;
    }

    supportedSystems.push({
      keySystem: candidate.keySystem,
      robustness: resolvedRobustness,
      supported,
    });

    if (supported && selected === null) {
      selected = {
        tier: candidate.tier,
        keySystem: candidate.keySystem,
        robustness: resolvedRobustness,
        hardwareBlackoutGuaranteed: candidate.hardwareBlackoutGuaranteed,
      };
    }
  }

  if (selected) {
    return {
      tier: selected.tier,
      keySystem: selected.keySystem,
      robustness: selected.robustness,
      hardwareBlackoutGuaranteed: selected.hardwareBlackoutGuaranteed,
      supportedSystems,
    };
  }

  return {
    tier: 'WEBGL_TEMPORAL',
    keySystem: null,
    robustness: null,
    hardwareBlackoutGuaranteed: false,
    supportedSystems,
  };
}
