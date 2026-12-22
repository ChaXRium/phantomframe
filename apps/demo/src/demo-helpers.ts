import type {
  AssetInfo,
  ProtectionMode,
  ShareConfig,
  WirePerformanceStats,
} from '@phantomframe/shared';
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

/**
 * Protection modes exposed by the demo. The legacy text-stamp wire mode is intentionally
 * excluded: every demo mode is clean and text-free.
 */
export type DemoProtectionMode = Exclude<ProtectionMode, 'watermark-cancel'>;

export interface ModePresetMeta {
  id: DemoProtectionMode;
  label: string;
  badge: string;
  description: string;
  defaultAlphaL: number;
  defaultAlphaC: number;
  usesSharesSelector?: boolean;
}

export const MODE_PRESETS: Record<DemoProtectionMode, ModePresetMeta> = {
  'chromatic-metamer': {
    id: 'chromatic-metamer',
    label: 'Chromatic Metamer (Isoluminant B/Y)',
    badge: 'WCAG Default · ΔY = 0',
    description:
      'Alternates pixels strictly along the Rec.709 isoluminant Blue–Yellow S-cone axis (u_BY). Human S-cone CFF is ~15–20 Hz, so 60 Hz displays fuse cleanly with zero luminance flash while single screenshots capture strong chromatic distortion.',
    defaultAlphaL: 0,
    defaultAlphaC: 0.85,
  },
  'spatial-temporal-split': {
    id: 'spatial-temporal-split',
    label: 'Spatial-Temporal Micro-STBN Split',
    badge: 'Zero-Net-Luma · 60–240 Hz',
    description:
      'Server splits the linear-light image across complementary shares modulated by a 64×64 zero-local-mean spatiotemporal blue-noise carrier. Adjacent pixels move oppositely so macro luminance sums to zero per frame.',
    defaultAlphaL: 0.28,
    defaultAlphaC: 0.85,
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
      'Zero temporal modulation. Still protects assets via closed Shadow DOM, WebGL2 preserveDrawingBuffer:false, canvas extraction traps, instant local blackout, and server tile scrambling.',
    defaultAlphaL: 0,
    defaultAlphaC: 0,
  },
};

export const MODE_ORDER: DemoProtectionMode[] = [
  'chromatic-metamer',
  'spatial-temporal-split',
  'zero-leakage-crypto',
  'drm-loop',
  'safe-static',
];

/** Normalizes any wire/legacy protection mode into a clean demo mode. */
export function toDemoMode(mode: ProtectionMode): DemoProtectionMode {
  return mode === 'watermark-cancel' ? 'chromatic-metamer' : mode;
}

export const APERTURE_RADIUS_MIN = 0.14;
export const APERTURE_RADIUS_MAX = 0.42;
export const APERTURE_RADIUS_DEFAULT = 0.26;

export function clampApertureRadius(radius: number): number {
  if (!Number.isFinite(radius)) return APERTURE_RADIUS_DEFAULT;
  return Math.min(APERTURE_RADIUS_MAX, Math.max(APERTURE_RADIUS_MIN, radius));
}

export interface ThreatModelRow {
  vector: string;
  temporalLayer: string;
  fullStackLayer: string;
  honestReality: string;
}

export const HONEST_THREAT_MODEL: ThreatModelRow[] = [
  {
    vector: 'Windows Screenshot (Win+Shift+S, PrtSc)',
    temporalLayer:
      'Strong — instant < 1 ms local GPU blackout on focus loss / capture hotkey, plus a corrupted single share if a frame is captured',
    fullStackLayer:
      'Very Strong — Hardware DRM blacks out the OS compositor surface; the optical shield protects non-DRM browsers',
    honestReality:
      'Blackout is local (0 ms server wait) and fires on the hotkey / focus watchdog. A capture that races the hotkey still only sees one chromatic / micro-STBN / zero-leakage share; 120 Hz+ zero-leakage crypto destroys readability completely.',
  },
  {
    vector: 'Background Screen Recording (OBS, Game Bar, Snipping Tool Video)',
    temporalLayer:
      'Moderate–Strong — 50 ms focus watchdog + recorder hotkeys + Attention-Lock (blacks out when the mouse leaves for the recorder) + Optical Aperture + Randomized Phase aliasing against 30/60 fps capture',
    fullStackLayer:
      'True OS-compositor blackout while the page stays focused requires Hardware DRM (PlayReady SL3000 / FairPlay / Widevine L1)',
    honestReality:
      'Software cannot hide pixels from a compositor-level capture while the tab is focused. Phase shuffle desynchronises fixed-rate recorders and the aperture limits exposure to a small lens, but a dedicated high-rate capture can still average frames.',
  },
  {
    vector: 'Mobile Screenshots (iOS / Android)',
    temporalLayer:
      'Moderate–Strong — Touch-Hold reveal + touchcancel < 1 ms GPU blackout (zero server lag), Optical Aperture lens, strong temporal split on 120 Hz ProMotion / OLED panels',
    fullStackLayer:
      'Mobile Hardware DRM (FairPlay / Widevine L1) is the only way to blank the OS framebuffer capture',
    honestReality:
      'The OS captures the framebuffer without firing any JS pre-event. Blackout when the finger lifts or the gesture is cancelled, and showing only a small lens while held, shrinks the exposure window but cannot guarantee a capture taken mid-hold shows nothing.',
  },
  {
    vector: 'Headless Browser & DOM/URL Scrapers (curl, Playwright, Puppeteer)',
    temporalLayer: 'Strong against single page.screenshot() captures',
    fullStackLayer:
      'Very Strong — closed Shadow DOM, XOR-masked scrambled 8×8 tiles, decoy PNG trap, honeypot IP blocking, preserveDrawingBuffer:false, instant local lockout on canvas extraction',
    honestReality:
      'A custom instrumented browser overriding rAF and intercepting WebGL shaders can eventually reconstruct frames; server session binding and per-session forensic tags provide deterrence & attribution.',
  },
  {
    vector: 'Screen Recording + Linear-Light Temporal Averaging (OBS / ffmpeg)',
    temporalLayer: "Defeated — averaging N shares in linear light recovers L' by Talbot–Plateau math",
    fullStackLayer: 'Blocked only by Hardware DRM (PlayReady SL3000 / FairPlay / Widevine L1)',
    honestReality:
      'No pure software temporal scheme can defeat multi-frame averaging. Randomized phase and the aperture raise the cost, and the session-bound tag keeps leaks attributable, but only Hardware DRM prevents it.',
  },
  {
    vector: 'Smartphone Camera — Fast Shutter (≤ 1/120 s)',
    temporalLayer: 'Moderate–Strong — rolling shutter exposes individual temporal shares',
    fullStackLayer:
      'Moderate–Strong — one of the few defenses that works even when DRM is bypassed physically',
    honestReality:
      'Effective against quick casual phone snaps; effectiveness depends on display refresh rate and camera shutter speed.',
  },
  {
    vector: 'Smartphone Camera — Long Exposure (≥ 1/15 s) / Video Averaging',
    temporalLayer: 'Defeated (Analog Hole)',
    fullStackLayer: 'Defeated for hiding; session-bound tag only aids attribution',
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
      safeMode: true,
      redFlashGuard: true,
      attentionLock: false,
      touchHoldReveal: false,
      apertureEnabled: false,
      apertureRadius: APERTURE_RADIUS_DEFAULT,
      randomizedPhase: true,
    };
  }
  return {
    mode: 'chromatic-metamer',
    shareCount: 2,
    alphaL: 0,
    alphaC: 0.85,
    epsilon: 0.06,
    tileGrid: { cols: 8, rows: 8 },
    safeMode: false,
    redFlashGuard: true,
    attentionLock: false,
    touchHoldReveal: false,
    apertureEnabled: false,
    apertureRadius: APERTURE_RADIUS_DEFAULT,
    randomizedPhase: true,
  };
}

// ----------------------------------------------------------------------------
// Performance & shield telemetry formatters
// ----------------------------------------------------------------------------

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '—';
  if (bytes < 1000) return `${Math.round(bytes)} B`;
  if (bytes < 1_000_000) return `${Math.round(bytes / 1000)} KB`;
  return `${(bytes / 1_000_000).toFixed(2)} MB`;
}

/** e.g. `3.4 ms` */
export function formatServerSplitTime(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) return '—';
  return `${ms.toFixed(1)} ms`;
}

/** e.g. `540 KB / 1.31 MB (2.42× deflate-raw)` */
export function formatWirePayload(stats: WirePerformanceStats | null | undefined): string {
  if (!stats) return '—';
  const ratio = Number.isFinite(stats.compressionRatio) ? stats.compressionRatio : 1;
  const codec = stats.compressed ? 'deflate-raw' : 'uncompressed';
  return `${formatBytes(stats.wireBytes)} / ${formatBytes(stats.rawBytes)} (${ratio.toFixed(2)}× ${codec})`;
}

/** e.g. `0.24 ms (local GPU, 0 ms server wait)` */
export function formatBlackoutLatency(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) {
    return 'armed (< 1 ms local GPU, 0 ms server wait)';
  }
  return `${ms.toFixed(2)} ms (local GPU, 0 ms server wait)`;
}

export interface ShieldPillState {
  attentionLock: boolean;
  touchHoldReveal: boolean;
  apertureEnabled: boolean;
  randomizedPhase: boolean;
}

export interface ShieldPill {
  id: 'focus-watchdog' | 'attention-lock' | 'touch-hold' | 'optical-aperture' | 'phase-shuffle';
  label: string;
  active: boolean;
}

/** Builds the HUD shield pill list (Focus Watchdog is always armed while the viewer is attached). */
export function buildShieldPills(state: ShieldPillState): ShieldPill[] {
  return [
    { id: 'focus-watchdog', label: 'Focus Watchdog 50ms', active: true },
    { id: 'attention-lock', label: 'Attention-Lock', active: state.attentionLock },
    { id: 'touch-hold', label: 'Touch-Hold', active: state.touchHoldReveal },
    { id: 'optical-aperture', label: 'Optical Aperture', active: state.apertureEnabled },
    { id: 'phase-shuffle', label: 'Phase Shuffle', active: state.randomizedPhase },
  ];
}

/** Stage touch-action: pan is disabled while Touch-Hold or Aperture owns finger drags. */
export function stageTouchAction(touchHoldReveal: boolean, apertureEnabled: boolean): 'none' | 'auto' {
  return touchHoldReveal || apertureEnabled ? 'none' : 'auto';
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
