export type ProtectionMode =
  | 'chromatic-metamer'
  | 'spatial-temporal-split'
  | 'watermark-cancel'
  | 'zero-leakage-crypto'
  | 'drm-loop'
  | 'safe-static';

export type SecurityTier =
  | 'HARDWARE_DRM'
  | 'SOFTWARE_DRM'
  | 'CLEARKEY_DEMO'
  | 'WEBGL_TEMPORAL'
  | 'SAFE_STATIC';

export type RefreshBucket = 60 | 90 | 120 | 144 | 240;

export interface TileGrid {
  cols: number;
  rows: number;
}

export interface ShareConfig {
  mode: ProtectionMode;
  shareCount: 2 | 3 | 4;
  alphaL: number;
  alphaC: number;
  epsilon: number;
  tileGrid: TileGrid;
  watermarkText?: string;
  watermarkStrength?: number;
  safeMode: boolean;
  redFlashGuard: boolean;
  targetHz?: RefreshBucket;
  attentionLock?: boolean;
  touchHoldReveal?: boolean;
  apertureEnabled?: boolean;
  apertureRadius?: number;
  randomizedPhase?: boolean;
}

export interface SafetyStatus {
  safeModeActive: boolean;
  reducedMotion: boolean;
  measuredHz: number;
  bucketHz: RefreshBucket;
  dropRate: number;
  seizureCutoffTriggered: boolean;
  reason?: string;
}

export interface DrmSystemSupport {
  keySystem: string;
  robustness: string;
  supported: boolean;
}

export interface DrmCapabilityReport {
  tier: SecurityTier;
  keySystem: string | null;
  robustness: string | null;
  hardwareBlackoutGuaranteed: boolean;
  supportedSystems: DrmSystemSupport[];
}

export interface DrmLicenseContext {
  sessionToken: string;
  assetId: string;
}

export interface DrmProviderAdapter {
  readonly name: string;
  readonly keySystem: string;
  probe(): Promise<DrmCapabilityReport>;
  createMediaKeys(video: HTMLVideoElement): Promise<MediaKeys>;
  requestLicense(challenge: ArrayBuffer, ctx: DrmLicenseContext): Promise<ArrayBuffer>;
}

export interface SessionInitResponse {
  sessionToken: string;
  sessionId: string;
  expiresAt: number;
  wsUrl: string;
  fallbackChunkUrl: string;
  drmLoopUrl: string;
  drmLicenseUrl: string;
  forensicTag: string;
  tileGrid: TileGrid;
  shareCount: number;
  width: number;
  height: number;
  supportsCompression?: boolean;
  serverSplitMs?: number;
}

export interface WirePerformanceStats {
  serverSplitMs: number;
  rawBytes: number;
  wireBytes: number;
  compressionRatio: number;
  compressed: boolean;
}

export type TamperEventType =
  | 'toDataURL'
  | 'toBlob'
  | 'readPixels'
  | 'captureStream'
  | 'printScreen'
  | 'beforePrint'
  | 'headlessDetected';

export interface TamperEvent {
  type: TamperEventType;
  timestamp: number;
  detail?: string;
}

export interface RendererBackend {
  mount(host: HTMLElement): void;
  setTileLut(lut: Uint8Array, cols: number, rows: number): void;
  uploadShare(index: number, rgba: Uint8Array, width: number, height: number): void;
  uploadWatermark(rgba: Uint8Array, width: number, height: number): void;
  setConfig(cfg: Partial<ShareConfig>): void;
  setBlackout(active: boolean, reason?: string): void;
  start(): void;
  stop(): void;
  destroy(): void;
}

export interface AssetInfo {
  id: string;
  title: string;
  width: number;
  height: number;
  description: string;
}

export interface ShareSplitResult {
  shares: Uint8Array[];
  width: number;
  height: number;
  shareCount: number;
  mode: ProtectionMode;
  effectiveAlphaL: number;
  effectiveAlphaC: number;
}
