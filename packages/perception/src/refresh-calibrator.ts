import { ProtectionMode, RefreshBucket, createPrng } from '@phantomframe/shared';
import { BLUE_NOISE_SIZE } from './blue-noise.js';

export interface RefreshCalibratorOptions {
  /** Number of valid rAF intervals used for median calibration (default: 45). */
  calibrationSamples?: number;
  /** Rolling window length for frame-drop ratio tracking (default: 30). */
  dropWindowSize?: number;
}

export interface CalibrationSnapshot {
  sampleCount: number;
  medianDtMs: number;
  measuredHz: number;
  bucketHz: RefreshBucket;
  dropRate: number;
  calibrated: boolean;
}

export interface ExposureBalancedClockOptions {
  /** Number of temporal shares (2, 3, or 4; default: 2). */
  shareCount?: number;
  /** Number of complete share cycles/pairs between LCD Vcom DC-balance UV jitter rotations (default: 60). */
  jitterPeriodPairs?: number;
  /** Deterministic seed for UV jitter rotation and balanced phase shuffling. */
  seed?: number;
  /**
   * Enables Zero-DC Balanced Pair/Cycle Shuffle (default: true).
   * Each 2-frame pair randomly selects (0, 1) or (1, 0) (and for N>=3 shuffles each N-frame
   * permutation), guaranteeing exact zero net exposure drift every N frames while breaking
   * 30fps/60fps screen-recorder phase-locking on high-refresh displays.
   */
  randomizedPhase?: boolean;
}

export interface ClockTickResult {
  phase: 1 | -1;
  shareIndex: number;
  heldFrames: number;
  exposureError: number;
  uvJitter: readonly [number, number];
  jitterRotated: boolean;
  frameCount: number;
}

export interface AdaptivePreset {
  defaultMode: ProtectionMode;
  alphaL: number;
  alphaC: number;
  zeroLeakageUnlocked: boolean;
}

const DEFAULT_DT_MS = 1000 / 60;
const MIN_VALID_DT_MS = 2;
const MAX_VALID_DT_MS = 50;
const MAX_TRACKED_DROP_DT_MS = 1000;
const DEFAULT_CLOCK_SEED = 0x5046_434c; // 'PFCL'
const PHASE_SEED_SALT = 0x5be0_cd19; // SHA-256 H7 constant for independent phase PRNG stream

/**
 * Buckets a measured display refresh rate (Hz) into canonical PhantomFrame tiers.
 */
export function bucketRefreshRate(hz: number): RefreshBucket {
  if (!Number.isFinite(hz) || hz < 75) return 60;
  if (hz < 105) return 90;
  if (hz < 132) return 120;
  if (hz < 192) return 144;
  return 240;
}

/**
 * Returns the perceptual & photosensitivity-safe default parameters for a refresh bucket.
 */
export function getAdaptivePreset(bucketHz: RefreshBucket): AdaptivePreset {
  switch (bucketHz) {
    case 60:
      return {
        defaultMode: 'chromatic-metamer',
        alphaL: 0.18,
        alphaC: 0.85,
        zeroLeakageUnlocked: false,
      };
    case 90:
      return {
        defaultMode: 'spatial-temporal-split',
        alphaL: 0.5,
        alphaC: 0.85,
        zeroLeakageUnlocked: false,
      };
    case 120:
      return {
        defaultMode: 'spatial-temporal-split',
        alphaL: 0.9,
        alphaC: 0.85,
        zeroLeakageUnlocked: true,
      };
    case 144:
    case 240:
      return {
        defaultMode: 'spatial-temporal-split',
        alphaL: 1.0,
        alphaC: 0.85,
        zeroLeakageUnlocked: true,
      };
  }
}

function computeMedian(values: readonly number[]): number {
  if (values.length === 0) return DEFAULT_DT_MS;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >>> 1;
  return sorted.length % 2 === 1
    ? sorted[mid]
    : 0.5 * (sorted[mid - 1] + sorted[mid]);
}

/**
 * Collects requestAnimationFrame timestamps (filtering 2ms < dt < 50ms), computes median
 * frame period `dt_med`, buckets Hz into {60, 90, 120, 144, 240}, and tracks rolling
 * 30-frame drop rate (`dt > 1.5 * dt_med`). Works identically in browser and headless tests.
 */
export class RefreshCalibrator {
  private readonly maxSamples: number;
  private readonly dropWindowSize: number;
  private readonly dtSamples: number[] = [];
  private readonly dropHistory: number[] = [];
  private prevTimestampMs: number | null = null;
  private medianDtMs: number = DEFAULT_DT_MS;

  constructor(opts?: RefreshCalibratorOptions) {
    this.maxSamples = Math.max(5, Math.round(opts?.calibrationSamples ?? 45));
    this.dropWindowSize = Math.max(5, Math.round(opts?.dropWindowSize ?? 30));
  }

  /**
   * Records a frame timestamp (in ms, e.g. from requestAnimationFrame) and returns
   * the updated calibration snapshot.
   */
  recordFrame(timestampMs: number): CalibrationSnapshot {
    if (!Number.isFinite(timestampMs)) {
      return this.getSnapshot();
    }
    if (this.prevTimestampMs === null) {
      this.prevTimestampMs = timestampMs;
      return this.getSnapshot();
    }

    const dt = timestampMs - this.prevTimestampMs;
    this.prevTimestampMs = timestampMs;

    // Reject duplicate / non-monotonic callbacks.
    if (dt <= MIN_VALID_DT_MS) {
      return this.getSnapshot();
    }

    // Track rolling drop rate once we have a baseline frame period.
    if (this.dtSamples.length >= 3 && dt < MAX_TRACKED_DROP_DT_MS) {
      const dropped = dt > 1.5 * this.medianDtMs ? 1 : 0;
      this.dropHistory.push(dropped);
      if (this.dropHistory.length > this.dropWindowSize) {
        this.dropHistory.shift();
      }
    }

    // Keep valid refresh intervals in (2ms, 50ms) for median vsync estimation.
    if (dt > MIN_VALID_DT_MS && dt < MAX_VALID_DT_MS) {
      this.dtSamples.push(dt);
      if (this.dtSamples.length > this.maxSamples) {
        this.dtSamples.shift();
      }
      this.medianDtMs = computeMedian(this.dtSamples);
    }

    return this.getSnapshot();
  }

  getMedianDtMs(): number {
    return this.medianDtMs;
  }

  getMeasuredHz(): number {
    return this.medianDtMs > 0 ? 1000 / this.medianDtMs : 60;
  }

  getBucketHz(): RefreshBucket {
    return bucketRefreshRate(this.getMeasuredHz());
  }

  getDropRate(): number {
    if (this.dropHistory.length === 0) return 0;
    let drops = 0;
    for (let i = 0; i < this.dropHistory.length; i++) {
      drops += this.dropHistory[i];
    }
    return drops / this.dropHistory.length;
  }

  isCalibrated(): boolean {
    return this.dtSamples.length >= this.maxSamples;
  }

  getSnapshot(): CalibrationSnapshot {
    const measuredHz = this.getMeasuredHz();
    return {
      sampleCount: this.dtSamples.length,
      medianDtMs: this.medianDtMs,
      measuredHz,
      bucketHz: bucketRefreshRate(measuredHz),
      dropRate: this.getDropRate(),
      calibrated: this.isCalibrated(),
    };
  }

  reset(): void {
    this.dtSamples.length = 0;
    this.dropHistory.length = 0;
    this.prevTimestampMs = null;
    this.medianDtMs = DEFAULT_DT_MS;
  }
}

/**
 * Frame-drop resilient exposure-balanced vsync clock with LCD Vcom DC-balance UV jitter rotation.
 *
 * Unlike naive `frame++ % 2`, tracks how many vsync intervals the previous share was actually
 * held (`held = max(1, round(dt / dt_med))`), accumulates signed exposure error clamped to
 * [-4, +4], and selects the next phase/share to cancel any residual exposure imbalance.
 */
export class ExposureBalancedClock {
  private shareCount: number;
  private readonly jitterPeriodPairs: number;
  private readonly seed: number;
  private randomizedPhase: boolean;
  private rand: () => number;
  private phaseRand: () => number;

  private prevTimestampMs: number | null = null;
  private prevSign: 1 | -1 = -1;
  private exposureError = 0;
  private shareIndex = 0;
  private shareExposures: number[];
  private cycleQueue: number[] = [];
  private cycleCursor = 0;
  private frameCount = 0;
  private ticksSinceJitter = 0;
  private uvJitter: [number, number] = [0, 0];

  constructor(opts?: ExposureBalancedClockOptions) {
    this.shareCount = Math.max(2, Math.min(4, Math.round(opts?.shareCount ?? 2)));
    this.jitterPeriodPairs = Math.max(1, Math.round(opts?.jitterPeriodPairs ?? 60));
    this.seed = (opts?.seed ?? DEFAULT_CLOCK_SEED) >>> 0;
    this.randomizedPhase = opts?.randomizedPhase ?? true;
    this.rand = createPrng(this.seed);
    this.phaseRand = createPrng((this.seed ^ PHASE_SEED_SALT) >>> 0);
    this.shareExposures = new Array<number>(this.shareCount).fill(0);
  }

  private refillCycleQueue(): void {
    const n = this.shareCount;
    const arr = new Array<number>(n);
    for (let i = 0; i < n; i++) arr[i] = i;
    if (this.randomizedPhase) {
      for (let i = n - 1; i > 0; i--) {
        const j = Math.floor(this.phaseRand() * (i + 1));
        const tmp = arr[i];
        arr[i] = arr[j];
        arr[j] = tmp;
      }
    }
    this.cycleQueue = arr;
    this.cycleCursor = 0;
  }

  setShareCount(shareCount: number): void {
    const clamped = Math.max(2, Math.min(4, Math.round(shareCount)));
    if (clamped !== this.shareCount) {
      this.shareCount = clamped;
      this.shareExposures = new Array<number>(this.shareCount).fill(0);
      this.cycleQueue = [];
      this.cycleCursor = 0;
      this.shareIndex = 0;
      this.exposureError = 0;
      this.prevSign = -1;
    }
  }

  setRandomizedPhase(enabled: boolean): void {
    this.randomizedPhase = enabled;
  }

  isRandomizedPhase(): boolean {
    return this.randomizedPhase;
  }

  getUvJitter(): readonly [number, number] {
    return this.uvJitter;
  }

  getExposureError(): number {
    return this.exposureError;
  }

  /**
   * Advances the clock for the current vsync callback at `nowMs` given median frame interval `dtMedMs`.
   */
  tick(nowMs: number, dtMedMs: number = DEFAULT_DT_MS): ClockTickResult {
    const safeDtMed = Math.max(1, Number.isFinite(dtMedMs) ? dtMedMs : DEFAULT_DT_MS);
    let heldFrames = 1;
    let nextSign: 1 | -1;
    let nextIndex: number;

    if (this.prevTimestampMs === null) {
      this.prevTimestampMs = nowMs;
      this.exposureError = 0;
      if (this.shareCount === 2) {
        nextSign = this.randomizedPhase ? (this.phaseRand() < 0.5 ? 1 : -1) : 1;
        nextIndex = nextSign > 0 ? 0 : 1;
      } else {
        this.refillCycleQueue();
        nextIndex = this.cycleQueue[this.cycleCursor++];
        nextSign = nextIndex % 2 === 0 ? 1 : -1;
      }
    } else {
      const dt = Math.max(0, nowMs - this.prevTimestampMs);
      this.prevTimestampMs = nowMs;
      heldFrames = Math.max(1, Math.round(dt / safeDtMed));

      if (this.shareCount === 2) {
        this.exposureError = Math.max(
          -4,
          Math.min(4, this.exposureError + this.prevSign * heldFrames),
        );
        if (this.exposureError > 0) {
          nextSign = -1;
        } else if (this.exposureError < 0) {
          nextSign = 1;
        } else if (this.randomizedPhase) {
          // Exact zero-DC pair boundary: randomly choose (0, 1) or (1, 0) pair order.
          nextSign = this.phaseRand() < 0.5 ? 1 : -1;
        } else {
          nextSign = this.prevSign === 1 ? -1 : 1;
        }
        nextIndex = nextSign > 0 ? 0 : 1;
      } else {
        this.shareExposures[this.shareIndex] += heldFrames;
        let minExp = Infinity;
        for (let i = 0; i < this.shareCount; i++) {
          if (this.shareExposures[i] < minExp) minExp = this.shareExposures[i];
        }
        let maxExp = 0;
        let minCount = 0;
        for (let i = 0; i < this.shareCount; i++) {
          this.shareExposures[i] = Math.min(4, this.shareExposures[i] - minExp);
          if (this.shareExposures[i] > maxExp) maxExp = this.shareExposures[i];
          if (this.shareExposures[i] === 0) minCount++;
        }

        let chosen: number;
        if (this.randomizedPhase) {
          if (minCount === this.shareCount) {
            // Exact N-frame zero-drift cycle boundary: shuffle a fresh permutation of [0..N-1].
            this.refillCycleQueue();
            chosen = this.cycleQueue[this.cycleCursor++];
          } else if (
            this.cycleCursor < this.cycleQueue.length &&
            this.shareExposures[this.cycleQueue[this.cycleCursor]] === 0
          ) {
            chosen = this.cycleQueue[this.cycleCursor++];
          } else {
            // Frame-drop recovery: randomly pick among the most under-exposed shares (exposure === 0).
            const underExposed: number[] = [];
            for (let i = 0; i < this.shareCount; i++) {
              if (this.shareExposures[i] === 0) underExposed.push(i);
            }
            chosen = underExposed[Math.floor(this.phaseRand() * underExposed.length)] ?? 0;
          }
        } else {
          // Deterministic round-robin tie-breaking for the most under-exposed share.
          chosen = (this.shareIndex + 1) % this.shareCount;
          let bestExp = this.shareExposures[chosen];
          for (let offset = 2; offset <= this.shareCount; offset++) {
            const idx = (this.shareIndex + offset) % this.shareCount;
            if (this.shareExposures[idx] < bestExp) {
              bestExp = this.shareExposures[idx];
              chosen = idx;
            }
          }
        }

        nextIndex = chosen;
        nextSign = nextIndex % 2 === 0 ? 1 : -1;
        this.exposureError = Math.max(-4, Math.min(4, maxExp));
      }
    }

    this.prevSign = nextSign;
    this.shareIndex = nextIndex;
    this.frameCount++;
    this.ticksSinceJitter++;

    // Rotate UV spatial carrier offset every `jitterPeriodPairs` pairs (~2s at 60Hz)
    // to prevent phase-locking with LCD Vcom polarity inversion (prevents image retention).
    let jitterRotated = false;
    const ticksPerRotation = this.jitterPeriodPairs * this.shareCount;
    if (this.ticksSinceJitter >= ticksPerRotation) {
      this.ticksSinceJitter = 0;
      let jx = Math.floor(this.rand() * BLUE_NOISE_SIZE);
      let jy = Math.floor(this.rand() * BLUE_NOISE_SIZE);
      if (jx === this.uvJitter[0] && jy === this.uvJitter[1]) {
        jx = (jx + 17) & (BLUE_NOISE_SIZE - 1);
        jy = (jy + 29) & (BLUE_NOISE_SIZE - 1);
      }
      this.uvJitter = [jx, jy];
      jitterRotated = true;
    }

    return {
      phase: nextSign,
      shareIndex: nextIndex,
      heldFrames,
      exposureError: this.exposureError,
      uvJitter: this.uvJitter,
      jitterRotated,
      frameCount: this.frameCount,
    };
  }

  reset(): void {
    this.rand = createPrng(this.seed);
    this.phaseRand = createPrng((this.seed ^ PHASE_SEED_SALT) >>> 0);
    this.prevTimestampMs = null;
    this.prevSign = -1;
    this.exposureError = 0;
    this.shareIndex = 0;
    this.shareExposures = new Array<number>(this.shareCount).fill(0);
    this.cycleQueue = [];
    this.cycleCursor = 0;
    this.frameCount = 0;
    this.ticksSinceJitter = 0;
    this.uvJitter = [0, 0];
  }
}
