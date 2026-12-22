import { describe, expect, it } from 'vitest';
import {
  reconstructLinearAverage,
  requiresConsentGate,
  splitImageToShares,
} from '@phantomframe/perception';
import { createEncryptedLoopFmp4, inspectIsoBoxes } from '@phantomframe/drm';
import {
  HONEST_THREAT_MODEL,
  MODE_ORDER,
  MODE_PRESETS,
  OFFLINE_FALLBACK_ASSETS,
  buildInitialShareConfig,
  computeMeanRgbDelta,
  formatIsoBoxTree,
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
      if (
        mode === 'spatial-temporal-split' ||
        mode === 'watermark-cancel' ||
        mode === 'zero-leakage-crypto'
      ) {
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
});
