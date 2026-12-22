import { describe, expect, it } from 'vitest';
import type { RefreshBucket, ShareConfig } from '@phantomframe/shared';
import {
  ExposureBalancedClock,
  RefreshCalibrator,
  SafetyGuard,
  bucketRefreshRate,
  clampShareConfig,
  getAdaptivePreset,
  getMaxAlphaLForBucket,
  requiresConsentGate,
} from '../src/index.js';

function makeConfig(overrides: Partial<ShareConfig> = {}): ShareConfig {
  return {
    mode: 'spatial-temporal-split',
    shareCount: 2,
    alphaL: 0.9,
    alphaC: 0.85,
    epsilon: 0.06,
    tileGrid: { cols: 4, rows: 4 },
    safeMode: false,
    redFlashGuard: true,
    ...overrides,
  };
}

describe('@phantomframe/perception RefreshCalibrator & ExposureBalancedClock', () => {
  it('accurately calibrates and buckets 60/90/120/144/240Hz displays while filtering outliers', () => {
    const cases: Array<{ hz: number; expectedBucket: RefreshBucket }> = [
      { hz: 60, expectedBucket: 60 },
      { hz: 90, expectedBucket: 90 },
      { hz: 120, expectedBucket: 120 },
      { hz: 144, expectedBucket: 144 },
      { hz: 240, expectedBucket: 240 },
    ];

    for (const { hz, expectedBucket } of cases) {
      const cal = new RefreshCalibrator({ calibrationSamples: 30, dropWindowSize: 30 });
      const dt = 1000 / hz;
      let t = 1000;
      cal.recordFrame(t);

      // Inject spurious tiny dt (<= 2ms) and huge tab-switch gap (>= 50ms) to verify filtering.
      t += 0.5;
      cal.recordFrame(t);
      t += 250;
      cal.recordFrame(t);

      for (let i = 0; i < 35; i++) {
        t += dt;
        cal.recordFrame(t);
      }

      const snap = cal.getSnapshot();
      expect(snap.calibrated).toBe(true);
      expect(snap.bucketHz).toBe(expectedBucket);
      expect(snap.measuredHz).toBeCloseTo(hz, 0);
      expect(snap.dropRate).toBe(0);
    }

    expect(bucketRefreshRate(59.94)).toBe(60);
    expect(bucketRefreshRate(165)).toBe(144);
  });

  it('tracks rolling 30-frame drop rate accurately when frames exceed 1.5 * dt_med', () => {
    const cal = new RefreshCalibrator({ calibrationSamples: 20, dropWindowSize: 30 });
    const dt = 1000 / 60;
    let t = 0;
    cal.recordFrame(t);

    // Establish baseline 60Hz cadence (10 clean frames).
    for (let i = 0; i < 10; i++) {
      t += dt;
      cal.recordFrame(t);
    }

    // Feed 30 frames where 6 are dropped (dt = 2 * dt_med > 1.5 * dt_med) -> 20% drop rate.
    for (let i = 0; i < 30; i++) {
      const isDrop = i % 5 === 0;
      t += isDrop ? dt * 2 : dt;
      cal.recordFrame(t);
    }

    expect(cal.getDropRate()).toBeCloseTo(6 / 30, 2);
  });

  it('balances signed exposure across dropped frames and rotates uvJitter for LCD DC-balance', () => {
    const clock = new ExposureBalancedClock({
      shareCount: 2,
      jitterPeriodPairs: 60,
      seed: 42,
      randomizedPhase: false,
    });
    const dt = 1000 / 60;

    // Frame 0: +1
    const f0 = clock.tick(0, dt);
    expect(f0.phase).toBe(1);
    expect(f0.shareIndex).toBe(0);

    // Frame 1: normal cadence -> -1
    const f1 = clock.tick(dt, dt);
    expect(f1.phase).toBe(-1);
    expect(f1.heldFrames).toBe(1);

    // Frame 2: normal cadence -> +1
    const f2 = clock.tick(2 * dt, dt);
    expect(f2.phase).toBe(1);

    // Frame 3: DROPPED vsync (+1 was held for 2 intervals, dt = 33.33ms)!
    // Clock must pick -1 twice in a row to restore net exposure error back to 0.
    const f3 = clock.tick(4 * dt, dt);
    expect(f3.heldFrames).toBe(2);
    expect(f3.exposureError).toBe(2);
    expect(f3.phase).toBe(-1);

    const f4 = clock.tick(5 * dt, dt);
    expect(f4.exposureError).toBe(1);
    expect(f4.phase).toBe(-1);

    const f5 = clock.tick(6 * dt, dt);
    expect(f5.exposureError).toBe(0);
    expect(f5.phase).toBe(1);

    // Verify exposure error clamp [-4, 4] on a massive stall.
    const fStall = clock.tick(6 * dt + 20 * dt, dt);
    expect(fStall.exposureError).toBeLessThanOrEqual(4);
    expect(fStall.exposureError).toBeGreaterThanOrEqual(-4);

    // Verify LCD Vcom UV jitter rotates after 60 pairs (120 frames).
    const freshClock = new ExposureBalancedClock({ shareCount: 2, jitterPeriodPairs: 60, seed: 7 });
    const initialJitter = [...freshClock.getUvJitter()];
    let rotatedAt = -1;
    for (let i = 0; i < 125; i++) {
      const tick = freshClock.tick(i * dt, dt);
      if (tick.jitterRotated) {
        rotatedAt = tick.frameCount;
        break;
      }
    }
    expect(rotatedAt).toBe(120);
    expect(freshClock.getUvJitter()).not.toEqual(initialJitter);
  });

  it('supports exposure-balanced 3-share cycling and adaptive refresh presets', () => {
    const clock3 = new ExposureBalancedClock({
      shareCount: 3,
      jitterPeriodPairs: 10,
      randomizedPhase: false,
    });
    const dt = 1000 / 144;
    const indices: number[] = [];
    for (let i = 0; i < 6; i++) {
      indices.push(clock3.tick(i * dt, dt).shareIndex);
    }
    expect(indices).toEqual([0, 1, 2, 0, 1, 2]);

    const p60 = getAdaptivePreset(60);
    expect(p60.defaultMode).toBe('chromatic-metamer');
    expect(p60.zeroLeakageUnlocked).toBe(false);
    expect(p60.alphaL).toBeLessThanOrEqual(0.3);

    const p90 = getAdaptivePreset(90);
    expect(p90.zeroLeakageUnlocked).toBe(false);
    expect(p90.alphaL).toBeLessThanOrEqual(0.55);

    const p120 = getAdaptivePreset(120);
    expect(p120.zeroLeakageUnlocked).toBe(true);
    expect(p120.alphaL).toBeGreaterThanOrEqual(0.85);

    const p240 = getAdaptivePreset(240);
    expect(p240.zeroLeakageUnlocked).toBe(true);
    expect(p240.alphaL).toBe(1.0);
  });

  it('defaults to Zero-DC Balanced Pair Shuffle (randomizedPhase: true) with exact zero DC bias and non-periodic phase', () => {
    const clock2 = new ExposureBalancedClock({ shareCount: 2, seed: 2026 });
    expect(clock2.isRandomizedPhase()).toBe(true);

    const dt = 1000 / 120;
    const seq: number[] = [];
    const phases: number[] = [];
    let pair01Count = 0;
    let pair10Count = 0;
    let consecutiveSame = 0;
    let maxRun = 1;
    let curRun = 1;

    for (let i = 0; i < 200; i++) {
      const tick = clock2.tick(i * dt, dt);
      seq.push(tick.shareIndex);
      phases.push(tick.phase);
      if (i > 0) {
        if (seq[i] === seq[i - 1]) {
          consecutiveSame++;
          curRun++;
          if (curRun > maxRun) maxRun = curRun;
        } else {
          curRun = 1;
        }
      }
    }

    // Every 2-frame pair must contain exactly one 0 and one 1 (exact zero DC bias every pair!)
    let cumulativePhase = 0;
    for (let p = 0; p < 100; p++) {
      const a = seq[p * 2];
      const b = seq[p * 2 + 1];
      expect(a + b).toBe(1);
      cumulativePhase += phases[p * 2] + phases[p * 2 + 1];
      expect(cumulativePhase).toBe(0);
      if (a === 0 && b === 1) pair01Count++;
      else pair10Count++;
    }

    // Both pair orderings must appear -> non-periodic sequence breaking 30/60fps phase-lock
    expect(pair01Count).toBeGreaterThan(25);
    expect(pair10Count).toBeGreaterThan(25);
    expect(consecutiveSame).toBeGreaterThan(20);
    // Max run length never exceeds 2 frames under steady cadence
    expect(maxRun).toBe(2);

    // Verify N=3 shuffled permutations maintain exact zero exposure drift every 3 frames
    const clock3 = new ExposureBalancedClock({ shareCount: 3, seed: 2026 });
    const seq3: number[] = [];
    const distinctPerms = new Set<string>();
    for (let i = 0; i < 90; i++) {
      seq3.push(clock3.tick(i * dt, dt).shareIndex);
    }
    for (let c = 0; c < 30; c++) {
      const triple = seq3.slice(c * 3, c * 3 + 3);
      distinctPerms.add(triple.join(','));
      expect([...triple].sort()).toEqual([0, 1, 2]);
    }
    expect(distinctPerms.size).toBeGreaterThanOrEqual(4);
  });
});

describe('@phantomframe/perception SafetyGuard', () => {
  it('enforces refresh-bucket alphaL caps and prevents zero-leakage-crypto below 120Hz', () => {
    expect(getMaxAlphaLForBucket(60)).toBe(0.3);
    expect(getMaxAlphaLForBucket(90)).toBe(0.55);
    expect(getMaxAlphaLForBucket(120)).toBe(1.0);
    expect(getMaxAlphaLForBucket(240)).toBe(1.0);

    const guard60 = new SafetyGuard({ reducedMotion: false, initialHz: 60 });
    const clamped60 = guard60.clampConfig(makeConfig({ alphaL: 0.95 }));
    expect(clamped60.alphaL).toBeCloseTo(0.3, 6);
    expect(clamped60.mode).toBe('spatial-temporal-split');

    const cryptoAt60 = guard60.clampConfig(
      makeConfig({ mode: 'zero-leakage-crypto', alphaL: 1.0 }),
    );
    expect(cryptoAt60.mode).not.toBe('zero-leakage-crypto');
    expect(cryptoAt60.alphaL).toBeLessThanOrEqual(0.3);

    const guard90 = new SafetyGuard({ reducedMotion: false, initialHz: 90 });
    expect(guard90.clampConfig(makeConfig({ alphaL: 0.95 })).alphaL).toBeCloseTo(0.55, 6);

    const guard120 = new SafetyGuard({ reducedMotion: false, initialHz: 120 });
    const cryptoAt120 = guard120.clampConfig(
      makeConfig({ mode: 'zero-leakage-crypto', alphaL: 1.0 }),
    );
    expect(cryptoAt120.mode).toBe('zero-leakage-crypto');
    expect(cryptoAt120.alphaL).toBe(1.0);
  });

  it('forces safe-static with zero modulation on prefers-reduced-motion and safeMode', () => {
    const rmGuard = new SafetyGuard({ reducedMotion: true, initialHz: 120 });
    const status = rmGuard.getStatus();
    expect(status.reducedMotion).toBe(true);
    expect(status.safeModeActive).toBe(true);

    const clamped = rmGuard.clampConfig(makeConfig({ alphaL: 0.9, alphaC: 0.85 }));
    expect(clamped.mode).toBe('safe-static');
    expect(clamped.alphaL).toBe(0);
    expect(clamped.alphaC).toBe(0);
    expect(clamped.safeMode).toBe(true);

    const manualSafe = clampShareConfig(
      makeConfig({ safeMode: true, alphaL: 0.8, alphaC: 0.8 }),
      {
        safeModeActive: false,
        reducedMotion: false,
        measuredHz: 120,
        bucketHz: 120,
        dropRate: 0,
        seizureCutoffTriggered: false,
      },
    );
    expect(manualSafe.mode).toBe('safe-static');
    expect(manualSafe.alphaL).toBe(0);
    expect(manualSafe.alphaC).toBe(0);
  });

  it('triggers seizure-band auto-cutoff when measuredHz < 55 or dropRate > 0.08', () => {
    // Trigger 1: FPS drops below 55Hz (risk of aliasing into 15-20Hz seizure band).
    const guardLowHz = new SafetyGuard({ reducedMotion: false, initialHz: 60, rampDownStep: 0.25 });
    const okStatus = guardLowHz.evaluate({ measuredHz: 60, dropRate: 0.02 });
    expect(okStatus.seizureCutoffTriggered).toBe(false);
    expect(guardLowHz.getAlphaLRampScale()).toBe(1.0);

    const badHzStatus = guardLowHz.evaluate({ measuredHz: 48, dropRate: 0.01 });
    expect(badHzStatus.seizureCutoffTriggered).toBe(true);
    expect(badHzStatus.safeModeActive).toBe(true);
    expect(badHzStatus.reason).toMatch(/55/);
    expect(guardLowHz.getAlphaLRampScale()).toBeLessThan(1.0);

    // Ramp reaches 0 over subsequent evaluations.
    for (let i = 0; i < 4; i++) {
      guardLowHz.evaluate({ measuredHz: 48, dropRate: 0.01 });
    }
    expect(guardLowHz.getAlphaLRampScale()).toBe(0);

    const clamped = guardLowHz.clampConfig(makeConfig({ alphaL: 0.5, alphaC: 0.85 }));
    expect(clamped.mode).toBe('safe-static');
    expect(clamped.alphaL).toBe(0);
    expect(clamped.alphaC).toBe(0);

    // Trigger 2: Frame drop rate > 8%.
    const guardDrops = new SafetyGuard({ reducedMotion: false, initialHz: 120 });
    const dropStatus = guardDrops.evaluate({ measuredHz: 120, dropRate: 0.12 });
    expect(dropStatus.seizureCutoffTriggered).toBe(true);
    expect(dropStatus.reason).toMatch(/drop/i);

    // Explicit reset recovers once conditions are safe.
    guardDrops.resetCutoff();
    const recovered = guardDrops.evaluate({ measuredHz: 120, dropRate: 0.01 });
    expect(recovered.seizureCutoffTriggered).toBe(false);
    expect(recovered.safeModeActive).toBe(false);
  });

  it('enforces photosensitivity consent gate threshold (alphaL > 0.10)', () => {
    expect(requiresConsentGate(makeConfig({ alphaL: 0.11 }))).toBe(true);
    expect(requiresConsentGate(makeConfig({ alphaL: 0.1 }))).toBe(false);
    expect(requiresConsentGate(makeConfig({ alphaL: 0.05 }))).toBe(false);
    expect(requiresConsentGate(makeConfig({ mode: 'safe-static', alphaL: 0.9 }))).toBe(false);
    expect(requiresConsentGate(makeConfig({ safeMode: true, alphaL: 0.9 }))).toBe(false);
    expect(
      requiresConsentGate(makeConfig({ mode: 'zero-leakage-crypto', alphaL: 0 })),
    ).toBe(true);
  });
});
