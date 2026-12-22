import type { AssetInfo, ProtectionMode, ShareConfig } from '@phantomframe/shared';
import type { IsoBoxInfo } from '@phantomframe/drm';

export const OFFLINE_FALLBACK_ASSETS: AssetInfo[] = [
  {
    id: 'observatory',
    title: 'Alpine Observatory',
    width: 512,
    height: 320,
    description: 'High-contrast twilight mountain observatory with starfield and dome geometry.',
  },
  {
    id: 'blueprint',
    title: 'Optical Blueprint',
    width: 512,
    height: 320,
    description: 'Fine-line CAD engineering schematic designed to stress temporal fusion & legibility.',
  },
  {
    id: 'botanical',
    title: 'Botanical Plate',
    width: 512,
    height: 320,
    description: 'Rich natural pigments testing Rec.709 isoluminant Blue–Yellow metamer stability.',
  },
];

export interface ModePresetMeta {
  id: ProtectionMode;
  label: string;
  badge: string;
  description: string;
  defaultAlphaL: number;
  defaultAlphaC: number;
  usesSharesSelector?: boolean;
  usesWatermark?: boolean;
}

export const MODE_PRESETS: Record<ProtectionMode, ModePresetMeta> = {
  'chromatic-metamer': {
    id: 'chromatic-metamer',
    label: 'Chromatic Metamer (Isoluminant B/Y)',
    badge: 'WCAG Default · ΔY = 0',
    description:
      'Alternates pixels strictly along the Rec.709 isoluminant Blue–Yellow S-cone axis (u_BY). Human S-cone CFF is ~15–20 Hz, so 60 Hz displays fuse cleanly with zero luminance flash while single screenshots capture strong chromatic distortion.',
    defaultAlphaL: 0,
    defaultAlphaC: 0.85,
    usesWatermark: true,
  },
  'spatial-temporal-split': {
    id: 'spatial-temporal-split',
    label: 'Spatial-Temporal Micro-STBN Split',
    badge: 'Zero-Net-Luma · 60–240 Hz',
    description:
      'Server splits the linear-light image across complementary shares modulated by a 64×64 zero-local-mean spatiotemporal blue-noise carrier. Adjacent pixels move oppositely so macro luminance sums to zero per frame.',
    defaultAlphaL: 0.28,
    defaultAlphaC: 0.85,
    usesWatermark: true,
  },
  'watermark-cancel': {
    id: 'watermark-cancel',
    label: 'Temporal Watermark Cancellation',
    badge: 'Anti-Screenshot Stamp',
    description:
      'Embeds your custom forensic warning text positively on even phases and negatively on odd phases in linear light with exact symmetric gamut clamping. Invisible to live fusion; stamped prominently onto any single-frame capture.',
    defaultAlphaL: 0.25,
    defaultAlphaC: 0.85,
    usesWatermark: true,
  },
  'zero-leakage-crypto': {
    id: 'zero-leakage-crypto',
    label: 'Zero-Leakage Visual Cryptography',
    badge: '120 Hz+ · 2 or 3 Shares',
    description:
      'True information-theoretic temporal visual cryptography: any single share is statistically uniform noise (pedestal a = (N-1)/(2N-1)). Automatically falls back to Spatial-Temporal Split on displays below 120 Hz for WCAG safety.',
    defaultAlphaL: 0.9,
    defaultAlphaC: 0.5,
    usesSharesSelector: true,
    usesWatermark: true,
  },
  'drm-loop': {
    id: 'drm-loop',
    label: 'EME + CENC fMP4 DRM Loop',
    badge: 'MSE/EME Video Path',
    description:
      'Streams a per-session AES-128-CTR (cenc) encrypted H.264 fragmented MP4 video loop through MediaSource + Encrypted Media Extensions. Triggers OS compositor blackout on PlayReady SL3000 / FairPlay / Widevine L1 hardware; uses ClearKey demo adapter locally with WebGL2 fallback.',
    defaultAlphaL: 0,
    defaultAlphaC: 0,
  },
  'safe-static': {
    id: 'safe-static',
    label: 'Safe Static Mode (No Flicker)',
    badge: 'WCAG Static · Esc',
    description:
      'Zero temporal modulation. Still protects assets via closed Shadow DOM, WebGL2 preserveDrawingBuffer:false, canvas extraction traps, server tile scrambling, and persistent invisible forensic watermarking.',
    defaultAlphaL: 0,
    defaultAlphaC: 0,
  },
};

export const MODE_ORDER: ProtectionMode[] = [
  'chromatic-metamer',
  'spatial-temporal-split',
  'watermark-cancel',
  'zero-leakage-crypto',
  'drm-loop',
  'safe-static',
];

export interface ThreatModelRow {
  vector: string;
  temporalLayer: string;
  fullStackLayer: string;
  honestReality: string;
}

export const HONEST_THREAT_MODEL: ThreatModelRow[] = [
  {
    vector: 'Single-Frame OS Screenshot (PrtSc, Snipping Tool, Cmd+Shift+4)',
    temporalLayer: 'Strong — captures single degraded / chromatic-shifted share + revealed watermark',
    fullStackLayer: 'Very Strong — Hardware DRM blacks out surface; temporal shield protects non-DRM browsers',
    honestReality:
      '60 Hz chromatic/watermark modes visibly degrade & stamp captures; 120 Hz+ zero-leakage crypto destroys readability completely.',
  },
  {
    vector: 'Headless Browser & DOM/URL Scrapers (curl, Playwright, Puppeteer)',
    temporalLayer: 'Strong against single page.screenshot() captures',
    fullStackLayer:
      'Very Strong — closed Shadow DOM, XOR-masked scrambled 8×8 tiles, decoy PNG trap, honeypot IP blocking, preserveDrawingBuffer:false',
    honestReality:
      'A custom instrumented browser overriding rAF and intercepting WebGL shaders can eventually reconstruct frames; server session binding + forensic watermarking provide deterrence & attribution.',
  },
  {
    vector: 'Screen Recording + Linear-Light Temporal Averaging (OBS / ffmpeg)',
    temporalLayer: 'Defeated — averaging N shares in linear light recovers L\' by Talbot–Plateau math',
    fullStackLayer: 'Blocked only by Hardware DRM (PlayReady SL3000 / FairPlay / Widevine L1)',
    honestReality:
      'No pure software temporal scheme can defeat multi-frame averaging. PhantomFrame bakes a persistent spatial forensic watermark into L\' so averaged leaks remain traceable to the session.',
  },
  {
    vector: 'Smartphone Camera — Fast Shutter (≤ 1/120 s)',
    temporalLayer: 'Moderate–Strong — rolling shutter exposes individual temporal shares & watermark bands',
    fullStackLayer: 'Moderate–Strong — one of the few defenses that works even when DRM is bypassed physically',
    honestReality:
      'Effective against quick casual phone snaps; effectiveness depends on display refresh rate and camera shutter speed.',
  },
  {
    vector: 'Smartphone Camera — Long Exposure (≥ 1/15 s) / Video Averaging',
    temporalLayer: 'Defeated (Analog Hole)',
    fullStackLayer: 'Defeated for hiding; Traceable via persistent forensic watermark',
    honestReality:
      'Fundamental physics limit: any optical sensor integrating light over the same window as the human retina sees what the human eye sees.',
  },
  {
    vector: 'Hardware DRM (L1 / SL3000 / FairPlay) vs. Software DRM (Widevine L3 / ClearKey)',
    temporalLayer: 'N/A (Optical layer runs independently)',
    fullStackLayer:
      'Hardware DRM triggers OS compositor blackout (Protected Media Path / Secure Enclave / TEE); ClearKey & Widevine L3 do NOT',
    honestReality:
      'Desktop Chrome/Firefox typically expose Widevine L3 (software) or ClearKey only. PhantomFrame probes EME honestly and never claims hardware blackout when hardwareBlackoutGuaranteed is false.',
  },
];

export function buildInitialShareConfig(reducedMotion: boolean): ShareConfig {
  if (reducedMotion) {
    return {
      mode: 'safe-static',
      shareCount: 2,
      alphaL: 0,
      alphaC: 0,
      epsilon: 0.06,
      tileGrid: { cols: 8, rows: 8 },
      watermarkText: 'PHANTOMFRAME · DO NOT CAPTURE',
      watermarkStrength: 0.04,
      safeMode: true,
      redFlashGuard: true,
    };
  }
  return {
    mode: 'chromatic-metamer',
    shareCount: 2,
    alphaL: 0,
    alphaC: 0.85,
    epsilon: 0.06,
    tileGrid: { cols: 8, rows: 8 },
    watermarkText: 'PHANTOMFRAME · DO NOT CAPTURE',
    watermarkStrength: 0.04,
    safeMode: false,
    redFlashGuard: true,
  };
}

export function detectReducedMotionPreference(): boolean {
  try {
    if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
      return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    }
  } catch {
    // Ignore non-browser test environments
  }
  return false;
}

const KEY_CENC_BOXES = new Set([
  'ftyp',
  'moov',
  'encv',
  'sinf',
  'tenc',
  'pssh',
  'moof',
  'senc',
  'mdat',
]);

/**
 * Formats an `inspectIsoBoxes()` tree into a readable indented ASCII tree,
 * highlighting key ISO BMFF / CENC DRM encryption boxes.
 */
export function formatIsoBoxTree(boxes: IsoBoxInfo[], depth = 0): string {
  const lines: string[] = [];
  for (const box of boxes) {
    const indent = '  '.repeat(depth);
    const marker = KEY_CENC_BOXES.has(box.type) ? '★' : '•';
    const offsetHex = `0x${box.offset.toString(16).padStart(4, '0')}`;
    lines.push(
      `${indent}${marker} [${box.type}]  size=${box.size} B  offset=${offsetHex}  hdr=${box.headerSize} B`,
    );
    if (box.children && box.children.length > 0) {
      lines.push(formatIsoBoxTree(box.children, depth + 1));
    }
  }
  return lines.join('\n');
}

/**
 * Computes mean absolute RGB channel delta (0..255) between two equal-sized RGBA buffers.
 * Quantifies how strongly a single-frame capture diverges from the fused retinal average.
 */
export function computeMeanRgbDelta(a: Uint8Array, b: Uint8Array): number {
  const len = Math.min(a.byteLength, b.byteLength);
  if (len < 4) return 0;
  let sum = 0;
  let count = 0;
  for (let i = 0; i + 3 < len; i += 4) {
    sum += Math.abs(a[i] - b[i]) + Math.abs(a[i + 1] - b[i + 1]) + Math.abs(a[i + 2] - b[i + 2]);
    count += 3;
  }
  return count > 0 ? sum / count : 0;
}

export function formatTime(ts: number): string {
  const d = new Date(ts);
  return d.toLocaleTimeString(undefined, {
    hour12: false,
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
}
