import { RefreshBucket, SafetyStatus, ShareConfig } from '@phantomframe/shared';
import { bucketRefreshRate } from './refresh-calibrator.js';

export const SEIZURE_MIN_HZ = 55;
export const SEIZURE_MAX_DROP_RATE = 0.08;
export const CONSENT_GATE_ALPHA_L_THRESHOLD = 0.1;

export interface SafetyGuardOptions {
  /** Override prefers-reduced-motion detection (auto-detects in browser if omitted). */
  reducedMotion?: boolean;
  /** Start with explicit Safe Static Mode enabled (default: false). */
  safeMode?: boolean;
  /** Initial measured refresh rate in Hz (default: 60). */
  initialHz?: number;
  /** Per-step ramp decrement when smoothly ramping alphaL -> 0 (default: 0.1). */
  rampDownStep?: number;
}

export interface SafetyMetricsInput {
  measuredHz: number;
  dropRate: number;
  bucketHz?: RefreshBucket;
}

/**
 * Returns the maximum WCAG 2.3.1 / ISO 9241-391 safe luminance modulation strength
 * `alphaL` permitted for a given display refresh bucket.
 */
export function getMaxAlphaLForBucket(bucketHz: RefreshBucket): number {
  switch (bucketHz) {
    case 60:
      return 0.3;
    case 90:
      return 0.55;
    case 120:
    case 144:
    case 240:
      return 1.0;
  }
}

/**
 * Returns true if the requested ShareConfig requires an explicit Photosensitivity Warning
 * & Opt-In Consent Gate before activating temporal modulation (`alphaL > 0.10` or
 * full-contrast `zero-leakage-crypto`).
 */
export function requiresConsentGate(cfg: ShareConfig): boolean {
  if (cfg.safeMode || cfg.mode === 'safe-static' || cfg.mode === 'drm-loop') {
    return false;
  }
  return cfg.alphaL > CONSENT_GATE_ALPHA_L_THRESHOLD || cfg.mode === 'zero-leakage-crypto';
}

/**
 * Enforces all PhantomFrame photosensitivity & accessibility safety invariants on a ShareConfig
 * without mutating the input object:
 * - `prefers-reduced-motion`, `safeMode`, or `seizureCutoffTriggered` forces `safe-static`
 *   with `alphaL = 0`, `alphaC = 0`.
 * - Caps `alphaL` by refresh bucket (`<= 0.30` at 60Hz, `<= 0.55` at 90Hz, `<= 1.0` at 120Hz+).
 * - Prevents `zero-leakage-crypto` on displays below 120Hz.
 * - Enforces `redFlashGuard = true` whenever temporal luminance modulation is active.
 */
export function clampShareConfig(cfg: ShareConfig, status: SafetyStatus): ShareConfig {
  if (
    cfg.safeMode ||
    status.safeModeActive ||
    status.reducedMotion ||
    status.seizureCutoffTriggered
  ) {
    return {
      ...cfg,
      mode: 'safe-static',
      alphaL: 0,
      alphaC: 0,
      safeMode: true,
      redFlashGuard: true,
    };
  }

  const maxAlphaL = getMaxAlphaLForBucket(status.bucketHz);
  const clampedAlphaL = Math.max(0, Math.min(cfg.alphaL, maxAlphaL));
  const clampedAlphaC = Math.max(0, Math.min(cfg.alphaC, 1));

  let mode = cfg.mode;
  let effectiveAlphaL = clampedAlphaL;
  let effectiveAlphaC = clampedAlphaC;

  if (mode === 'zero-leakage-crypto' && status.bucketHz < 120) {
    mode = effectiveAlphaL > 0 ? 'spatial-temporal-split' : 'chromatic-metamer';
    effectiveAlphaC = Math.max(effectiveAlphaC, 0.85);
  }

  if (mode === 'chromatic-metamer') {
    effectiveAlphaL = 0;
  } else if (mode === 'safe-static' || mode === 'drm-loop') {
    effectiveAlphaL = 0;
    effectiveAlphaC = 0;
  }

  return {
    ...cfg,
    mode,
    alphaL: effectiveAlphaL,
    alphaC: effectiveAlphaC,
    safeMode: false,
    redFlashGuard: effectiveAlphaL > 0 ? true : cfg.redFlashGuard,
  };
}

function detectPrefersReducedMotion(): boolean {
  try {
    const g = globalThis as unknown as {
      matchMedia?: (query: string) => { matches: boolean };
    };
    if (typeof g.matchMedia === 'function') {
      return Boolean(g.matchMedia('(prefers-reduced-motion: reduce)').matches);
    }
  } catch {
    // Headless or restricted environments default to false.
  }
  return false;
}

/**
 * Stateful WCAG 2.3.1 / ISO 9241-391 photosensitivity safety monitor & enforcer.
 *
 * Tracks reduced-motion preference, manual Safe Static Mode override, and real-time
 * frame cadence to trigger an automatic seizure-band cutoff (`measuredHz < 55` or
 * `dropRate > 0.08`) that latches and ramps luminance modulation down to 0.
 */
export class SafetyGuard {
  private reducedMotion: boolean;
  private safeModeActive: boolean;
  private measuredHz: number;
  private bucketHz: RefreshBucket;
  private dropRate = 0;
  private seizureCutoffTriggered = false;
  private reason: string | undefined;
  private alphaLRampScale = 1.0;
  private readonly rampDownStep: number;

  constructor(opts?: SafetyGuardOptions) {
    this.reducedMotion =
      opts?.reducedMotion !== undefined
        ? opts.reducedMotion
        : detectPrefersReducedMotion();
    this.safeModeActive = Boolean(opts?.safeMode);
    this.measuredHz = opts?.initialHz ?? 60;
    this.bucketHz = bucketRefreshRate(this.measuredHz);
    this.rampDownStep = Math.max(0.01, Math.min(1.0, opts?.rampDownStep ?? 0.1));

    if (this.reducedMotion) {
      this.alphaLRampScale = 0;
      this.reason = 'prefers-reduced-motion is active';
    } else if (this.safeModeActive) {
      this.alphaLRampScale = 0;
      this.reason = 'Safe Static Mode enabled by user';
    }
  }

  setReducedMotion(reduced: boolean): void {
    this.reducedMotion = reduced;
    if (reduced) {
      this.alphaLRampScale = 0;
      this.reason = 'prefers-reduced-motion is active';
    } else if (!this.safeModeActive && !this.seizureCutoffTriggered) {
      this.alphaLRampScale = 1.0;
      this.reason = undefined;
    }
  }

  setSafeMode(active: boolean): void {
    this.safeModeActive = active;
    if (active) {
      this.alphaLRampScale = 0;
      this.reason = 'Safe Static Mode enabled by user';
    } else if (!this.reducedMotion && !this.seizureCutoffTriggered) {
      this.alphaLRampScale = 1.0;
      this.reason = undefined;
    }
  }

  /**
   * Evaluates live refresh-rate & frame-drop telemetry.
   * Triggers seizure-band auto-cutoff if `measuredHz < 55` or `dropRate > 0.08`.
   */
  evaluate(metrics: SafetyMetricsInput): SafetyStatus {
    this.measuredHz = metrics.measuredHz;
    this.bucketHz = metrics.bucketHz ?? bucketRefreshRate(metrics.measuredHz);
    this.dropRate = Math.max(0, Math.min(1, metrics.dropRate));

    if (this.measuredHz < SEIZURE_MIN_HZ) {
      this.seizureCutoffTriggered = true;
      this.reason = `Seizure-band auto-cutoff: measured refresh rate ${this.measuredHz.toFixed(1)} Hz < ${SEIZURE_MIN_HZ} Hz`;
    } else if (this.dropRate > SEIZURE_MAX_DROP_RATE) {
      this.seizureCutoffTriggered = true;
      this.reason = `Seizure-band auto-cutoff: frame drop rate ${(this.dropRate * 100).toFixed(1)}% > ${(SEIZURE_MAX_DROP_RATE * 100).toFixed(0)}%`;
    }

    if (this.seizureCutoffTriggered || this.reducedMotion || this.safeModeActive) {
      this.alphaLRampScale = Math.max(0, this.alphaLRampScale - this.rampDownStep);
    } else {
      this.alphaLRampScale = 1.0;
    }

    return this.getStatus();
  }

  /**
   * Steps the smooth luminance ramp factor (useful for per-frame WebGL uniform fade-out
   * toward 0 after seizure-band cutoff triggers).
   */
  getAlphaLRampScale(): number {
    return this.alphaLRampScale;
  }

  /**
   * Explicitly clears a latched seizure-band cutoff (e.g. after user acknowledges recovery).
   */
  resetCutoff(): void {
    this.seizureCutoffTriggered = false;
    if (this.reducedMotion) {
      this.reason = 'prefers-reduced-motion is active';
      this.alphaLRampScale = 0;
    } else if (this.safeModeActive) {
      this.reason = 'Safe Static Mode enabled by user';
      this.alphaLRampScale = 0;
    } else {
      this.reason = undefined;
      this.alphaLRampScale = 1.0;
    }
  }

  getStatus(): SafetyStatus {
    return {
      safeModeActive: this.safeModeActive || this.reducedMotion || this.seizureCutoffTriggered,
      reducedMotion: this.reducedMotion,
      measuredHz: this.measuredHz,
      bucketHz: this.bucketHz,
      dropRate: this.dropRate,
      seizureCutoffTriggered: this.seizureCutoffTriggered,
      ...(this.reason !== undefined ? { reason: this.reason } : {}),
    };
  }

  clampConfig(cfg: ShareConfig): ShareConfig {
    return clampShareConfig(cfg, this.getStatus());
  }
}
