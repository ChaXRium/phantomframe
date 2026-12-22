import { describe, expect, it } from 'vitest';
import {
  reconstructLinearAverage,
  requiresConsentGate,
  splitImageToShares,
} from '@phantomframe/perception';
import { createEncryptedLoopFmp4, inspectIsoBoxes } from '@phantomframe/drm';
import type { WirePerformanceStats } from '@phantomframe/shared';
import {
  APERTURE_RADIUS_DEFAULT,
  APERTURE_RADIUS_MAX,
  APERTURE_RADIUS_MIN,
  HONEST_THREAT_MODEL,
  MODE_ORDER,
  MODE_PRESETS,
  OFFLINE_FALLBACK_ASSETS,
  buildInitialShareConfig,
  buildShieldPills,
  clampApertureRadius,
  computeMeanRgbDelta,
  formatBlackoutLatency,
  formatBytes,
  formatIsoBoxTree,
  formatServerSplitTime,
  formatWirePayload,
  stageTouchAction,
  toDemoMode,
} from '../src/demo-helpers.js';

describe('@phantomframe/demo helpers & safety invariants', () => {
  it('starts in WCAG-safe chromatic-metamer by default and safe-static under prefers-reduced-motion', () => {
    const normalCfg = buildInitialShareConfig(false);
    expect(normalCfg.mode).toBe('chromatic-metamer');
    expect(normalCfg.safeMode).toBe(false);
    expect(normalCfg.alphaL).toBe(0);
    expect(normalCfg.alphaC).toBeGreaterThan(0);
    expect(requiresConsentGate(normalCfg)).toBe(false);

    const reducedCfg = buildInitialShareConfig(true);
    expect(reducedCfg.mode).toBe('safe-static');
    expect(reducedCfg.safeMode).toBe(true);
    expect(reducedCfg.alphaL).toBe(0);
    expect(reducedCfg.alphaC).toBe(0);
    expect(requiresConsentGate(reducedCfg)).toBe(false);
  });

  it('exposes exactly the five clean v2 modes with zero watermark artifacts anywhere', () => {
    expect(MODE_ORDER).toEqual([
      'chromatic-metamer',
      'spatial-temporal-split',
      'zero-leakage-crypto',
      'drm-loop',
      'safe-static',
    ]);
    expect(Object.keys(MODE_PRESETS).sort()).toEqual([...MODE_ORDER].sort());
    expect(MODE_ORDER as string[]).not.toContain('watermark-cancel');
    expect(toDemoMode('watermark-cancel')).toBe('chromatic-metamer');
    expect(toDemoMode('zero-leakage-crypto')).toBe('zero-leakage-crypto');

    const cfg = buildInitialShareConfig(false) as unknown as Record<string, unknown>;
    expect('watermarkText' in cfg).toBe(false);
    expect('watermarkStrength' in cfg).toBe(false);
    expect('watermarkText' in (buildInitialShareConfig(true) as object)).toBe(false);

    const everything = JSON.stringify({
      presets: MODE_PRESETS,
      threats: HONEST_THREAT_MODEL,
      assets: OFFLINE_FALLBACK_ASSETS,
    }).toLowerCase();
    expect(everything).not.toContain('watermark');
  });

  it('defaults v2 shields: phase shuffle ON, others opt-in, aperture radius in range', () => {
    const cfg = buildInitialShareConfig(false);
    expect(cfg.randomizedPhase).toBe(true);
    expect(cfg.attentionLock).toBe(false);
    expect(cfg.touchHoldReveal).toBe(false);
    expect(cfg.apertureEnabled).toBe(false);
    expect(cfg.apertureRadius).toBe(APERTURE_RADIUS_DEFAULT);
    expect(APERTURE_RADIUS_DEFAULT).toBe(0.26);
    expect(APERTURE_RADIUS_MIN).toBe(0.14);
    expect(APERTURE_RADIUS_MAX).toBe(0.42);
    expect(clampApertureRadius(0.01)).toBe(0.14);
    expect(clampApertureRadius(5)).toBe(0.42);
    expect(clampApertureRadius(0.3)).toBe(0.3);
    expect(clampApertureRadius(Number.NaN)).toBe(0.26);
  });

  it('disables page scroll (touch-action: none) only while Touch-Hold or Aperture is enabled', () => {
    expect(stageTouchAction(false, false)).toBe('auto');
    expect(stageTouchAction(true, false)).toBe('none');
    expect(stageTouchAction(false, true)).toBe('none');
    expect(stageTouchAction(true, true)).toBe('none');
  });

  it('triggers the Photosensitivity Consent Gate for luminance-modulating modes only', () => {
    const base = buildInitialShareConfig(false);

    for (const mode of MODE_ORDER) {
      const preset = MODE_PRESETS[mode];
      const cfg = {
        ...base,
        mode,
        safeMode: mode === 'safe-static',
        alphaL: preset.defaultAlphaL,
        alphaC: preset.defaultAlphaC,
      };
      const gated = requiresConsentGate(cfg);
      if (mode === 'spatial-temporal-split' || mode === 'zero-leakage-crypto') {
        expect(gated).toBe(true);
      } else {
        expect(gated).toBe(false);
      }
    }
  });

  it('formats live CENC fMP4 ISO BMFF box trees including all key DRM boxes', () => {
    const kid = new Uint8Array(16).fill(0x11);
    const key = new Uint8Array(16).fill(0x22);
    const fmp4 = createEncryptedLoopFmp4({
      kid,
      key,
      width: 128,
      height: 80,
      durationMs: 1000,
    });
    const boxes = inspectIsoBoxes(fmp4.combined);
    const tree = formatIsoBoxTree(boxes);

    for (const expectedBox of [
      'ftyp',
      'moov',
      'encv',
      'sinf',
      'tenc',
      'pssh',
      'moof',
      'senc',
      'mdat',
    ]) {
      expect(tree).toContain(`[${expectedBox}]`);
    }
  });

  it('quantifies single-frame screenshot divergence vs linear-light retinal fusion', () => {
    const width = 32;
    const height = 32;
    const src = new Uint8Array(width * height * 4);
    for (let i = 0; i < width * height; i++) {
      src[i * 4] = 110;
      src[i * 4 + 1] = 135;
      src[i * 4 + 2] = 150;
      src[i * 4 + 3] = 255;
    }

    const cfg = buildInitialShareConfig(false);
    const split = splitImageToShares(src, width, height, cfg);
    expect(split.shares.length).toBe(2);

    const fused = reconstructLinearAverage(split.shares, width, height);
    const singleVsFusedDelta = computeMeanRgbDelta(split.shares[0], fused);
    expect(singleVsFusedDelta).toBeGreaterThan(8);
    expect(computeMeanRgbDelta(fused, fused)).toBe(0);
  });

  it('formats hosted performance telemetry (server split, wire payload, blackout latency)', () => {
    expect(formatServerSplitTime(3.4)).toBe('3.4 ms');
    expect(formatServerSplitTime(null)).toBe('—');

    expect(formatBytes(540554)).toBe('541 KB');
    expect(formatBytes(1310720)).toBe('1.31 MB');
    expect(formatBytes(512)).toBe('512 B');

    const stats: WirePerformanceStats = {
      serverSplitMs: 3.4,
      rawBytes: 1_310_720,
      wireBytes: 540_554,
      compressionRatio: 2.42,
      compressed: true,
    };
    const payload = formatWirePayload(stats);
    expect(payload).toContain('541 KB');
    expect(payload).toContain('1.31 MB');
    expect(payload).toContain('2.42× deflate-raw');
    expect(formatWirePayload({ ...stats, compressed: false, compressionRatio: 1 })).toContain(
      '1.00× uncompressed',
    );
    expect(formatWirePayload(null)).toBe('—');

    expect(formatBlackoutLatency(0.24)).toBe('0.24 ms (local GPU, 0 ms server wait)');
    expect(formatBlackoutLatency(null)).toContain('< 1 ms');
    expect(formatBlackoutLatency(null)).toContain('0 ms server wait');
  });

  it('builds active shield pills reflecting watchdog, attention-lock, touch-hold, aperture and phase shuffle', () => {
    const idle = buildShieldPills({
      attentionLock: false,
      touchHoldReveal: false,
      apertureEnabled: false,
      randomizedPhase: true,
    });
    expect(idle.map((p) => p.label)).toEqual([
      'Focus Watchdog 50ms',
      'Attention-Lock',
      'Touch-Hold',
      'Optical Aperture',
      'Phase Shuffle',
    ]);
    expect(idle.filter((p) => p.active).map((p) => p.id)).toEqual([
      'focus-watchdog',
      'phase-shuffle',
    ]);

    const all = buildShieldPills({
      attentionLock: true,
      touchHoldReveal: true,
      apertureEnabled: true,
      randomizedPhase: true,
    });
    expect(all.every((p) => p.active)).toBe(true);
  });

  it('provides offline fallback assets and complete honest threat model coverage', () => {
    expect(OFFLINE_FALLBACK_ASSETS.map((a) => a.id)).toEqual([
      'observatory',
      'blueprint',
      'botanical',
    ]);
    expect(HONEST_THREAT_MODEL.length).toBeGreaterThanOrEqual(6);
    const joined = HONEST_THREAT_MODEL.map((r) => r.vector.toLowerCase()).join(' ');
    expect(joined).toContain('screenshot');
    expect(joined).toContain('scraper');
    expect(joined).toContain('temporal averaging');
    expect(joined).toContain('camera');
    expect(joined).toContain('drm');
  });

  it('covers Windows screenshot, background recording and mobile screenshot threat rows honestly', () => {
    const find = (needle: string) =>
      HONEST_THREAT_MODEL.find((r) => r.vector.toLowerCase().includes(needle.toLowerCase()));

    const win = find('Win+Shift+S');
    expect(win).toBeDefined();
    expect(win!.vector).toContain('PrtSc');
    expect(win!.temporalLayer).toContain('< 1 ms');
    expect(win!.temporalLayer).toContain('GPU blackout');

    const rec = find('Background Screen Recording');
    expect(rec).toBeDefined();
    for (const tool of ['OBS', 'Game Bar', 'Snipping Tool Video']) {
      expect(rec!.vector).toContain(tool);
    }
    for (const defense of ['Attention-Lock', 'Optical Aperture', 'Randomized Phase', '30/60 fps']) {
      expect(rec!.temporalLayer).toContain(defense);
    }
    expect(rec!.fullStackLayer).toContain('PlayReady SL3000');
    expect(rec!.fullStackLayer).toContain('Widevine L1');

    const mobile = find('Mobile Screenshots');
    expect(mobile).toBeDefined();
    expect(mobile!.vector).toContain('iOS');
    expect(mobile!.vector).toContain('Android');
    expect(mobile!.temporalLayer).toContain('Touch-Hold');
    expect(mobile!.temporalLayer).toContain('touchcancel');
    expect(mobile!.temporalLayer).toContain('Optical Aperture');
    expect(mobile!.temporalLayer).toContain('120 Hz');
    expect(mobile!.fullStackLayer).toContain('FairPlay');
    expect(mobile!.fullStackLayer).toContain('Widevine L1');
    expect(mobile!.honestReality.toLowerCase()).toContain('without firing');
  });
});
