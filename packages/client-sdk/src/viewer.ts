import {
  type DrmCapabilityReport,
  type DrmProviderAdapter,
  type ProtectionMode,
  type SafetyStatus,
  type SecurityTier,
  type SessionInitResponse,
  type ShareConfig,
  type TamperEvent,
  type TileGrid,
  type WirePerformanceStats,
} from '@phantomframe/shared';
import {
  ClearKeyAdapter,
  MseEmePlayer,
  type MseEmeError,
  probeDrmCapabilities,
} from '@phantomframe/drm';
import {
  MobileApertureGuard,
  detectTouchDevice,
} from './mobile-guard.js';
import {
  BlackoutShield,
  type ClientSignals,
  collectClientSignals,
} from './shield.js';
import {
  PhantomStreamClient,
  type StreamTransportMode,
  type WebSocketLike,
} from './stream-client.js';
import {
  type DiagnosticFrameCapture,
  WebGL2Renderer,
} from './webgl2-renderer.js';

export type ViewerLifecycleState =
  | 'idle'
  | 'loading'
  | 'active'
  | 'drm-active'
  | 'blackout'
  | 'revoked'
  | 'error'
  | 'destroyed';

export interface ViewerStatus {
  state: ViewerLifecycleState;
  assetId: string | null;
  sessionId: string | null;
  forensicTag: string | null;
  epoch: number;
  mode: ProtectionMode;
  securityTier: SecurityTier;
  transport: StreamTransportMode | 'drm-mse';
  blackout: boolean;
  blackoutReason?: string;
  revoked: boolean;
  revokeReason?: string;
  drmCapabilities: DrmCapabilityReport | null;
  safety: SafetyStatus;
  tamperEvents: TamperEvent[];
  clientSignals: ClientSignals;
  webglAvailable: boolean;
  wireStats: WirePerformanceStats | null;
  lastBlackoutLatencyMs: number | null;
  attentionLock: boolean;
  touchHoldReveal: boolean;
  apertureEnabled: boolean;
  apertureRadius: number;
  randomizedPhase: boolean;
  isTouchDevice: boolean;
  lastError?: string;
}

export interface GuardrailTrapResult {
  kind: 'toDataURL' | 'readPixels';
  blocked: boolean;
  outputPreview: string;
  errorName?: string;
  tamperEvent: TamperEvent | null;
}

export interface DiagnosticState {
  allowDiagnosticFreeze: boolean;
  pausedShareIndex: number | null;
  bypassUnscramble: boolean;
  width: number;
  height: number;
  shareCount: number;
  tileGrid: TileGrid;
  lastShareIndex: number;
}

export interface PhantomFrameViewerOptions {
  apiBaseUrl?: string;
  /** Opt-in flag enabling Attack Simulator single-frame freeze & raw tile inspection (default: false). */
  allowDiagnosticFreeze?: boolean;
  safeMode?: boolean;
  reducedMotion?: boolean;
  printScreenCooldownMs?: number;
  /** Enable Attention-Lock pointer-leave blackout (default: false). */
  attentionLock?: boolean;
  /** Enable mobile Touch-Hold Reveal blackout gating (default: false). */
  touchHoldReveal?: boolean;
  /** Enable GLSL Optical Aperture ("Spotlight Lens") mode (default: false). */
  apertureEnabled?: boolean;
  /** Optical Aperture radius in normalized height units [0.05..1.0] (default: 0.26). */
  apertureRadius?: number;
  /** Enable Zero-DC Balanced Pair Shuffle on ExposureBalancedClock (default: true). */
  randomizedPhase?: boolean;
  /** Override deflate-raw compression negotiation with server. */
  supportsCompression?: boolean;
  /** Local tamper strike count that triggers immediate (< 1 ms) lockout (default: 3). */
  tamperThreshold?: number;
  /** Optional custom DRM adapter factory (defaults to `ClearKeyAdapter` using session's `drmLicenseUrl`). */
  drmAdapterFactory?: (session: SessionInitResponse) => DrmProviderAdapter;
  fetchImpl?: typeof fetch;
  webSocketFactory?: (url: string) => WebSocketLike;
  onStatusChange?: (status: ViewerStatus) => void;
  onTamper?: (ev: TamperEvent) => void;
  onRevoke?: (reason: string) => void;
  onError?: (err: Error) => void;
}

const DEFAULT_VIEWER_CONFIG: ShareConfig = {
  mode: 'chromatic-metamer',
  shareCount: 2,
  alphaL: 0.18,
  alphaC: 0.85,
  epsilon: 0.06,
  tileGrid: { cols: 8, rows: 8 },
  watermarkStrength: 0,
  safeMode: false,
  redFlashGuard: true,
  attentionLock: false,
  touchHoldReveal: false,
  apertureEnabled: false,
  apertureRadius: 0.26,
  randomizedPhase: true,
};

function clamp(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v));
}

function resolveAbsoluteUrl(baseUrl: string, path: string): string {
  if (/^https?:\/\//i.test(path)) return path;
  const cleanBase = baseUrl.endsWith('/') ? baseUrl.slice(0, -1) : baseUrl;
  const cleanPath = path.startsWith('/') ? path : `/${path}`;
  return `${cleanBase}${cleanPath}`;
}

/**
 * High-level PhantomFrame viewer facade orchestrating:
 * - Ephemeral HMAC session init & compressed binary WebSocket / HTTP fallback streaming (`PhantomStreamClient`)
 * - Hardened watermark-free WebGL2 closed-Shadow-DOM temporal renderer (`WebGL2Renderer` + Optical Aperture)
 * - Zero-latency (< 1 ms) local lockout + OS/tab/recorder/Attention-Lock blackout shield (`BlackoutShield`)
 * - Mobile Touch-Hold Reveal & live Optical Aperture tracking (`MobileApertureGuard`)
 * - EME/MSE DRM playback (`probeDrmCapabilities`, `MseEmePlayer`, `ClearKeyAdapter`) with graceful fallback
 */
export class PhantomFrameViewer {
  private readonly host: HTMLElement;
  private readonly apiBaseUrl: string;
  private readonly fetchImpl: typeof fetch;
  private readonly tamperThreshold: number;
  private readonly isTouchDevice: boolean;
  private readonly drmAdapterFactory?: (
    session: SessionInitResponse,
  ) => DrmProviderAdapter;
  private readonly onStatusChange?: (status: ViewerStatus) => void;
  private readonly onTamper?: (ev: TamperEvent) => void;
  private readonly onRevoke?: (reason: string) => void;
  private readonly onError?: (err: Error) => void;

  private readonly renderer: WebGL2Renderer;
  private readonly streamClient: PhantomStreamClient;
  private readonly shield: BlackoutShield;
  private readonly mobileGuard: MobileApertureGuard;

  private drmPlayer: MseEmePlayer | null = null;
  private drmVideoEl: HTMLVideoElement | null = null;
  private drmCapabilities: DrmCapabilityReport | null = null;
  private clientSignals: ClientSignals;

  private config: ShareConfig;
  private previousNonSafeMode: ProtectionMode = 'chromatic-metamer';
  private state: ViewerLifecycleState = 'idle';
  private assetId: string | null = null;
  private sessionId: string | null = null;
  private forensicTag: string | null = null;
  private epoch = 0;
  private transport: StreamTransportMode | 'drm-mse' = 'disconnected';
  private shieldBlackout = false;
  private shieldBlackoutReason: string | undefined;
  private mobileBlackout = false;
  private mobileBlackoutReason: string | undefined;
  private blackout = false;
  private blackoutReason: string | undefined;
  private revoked = false;
  private revokeReason: string | undefined;
  private lastError: string | undefined;
  private tamperEvents: TamperEvent[] = [];
  private destroyed = false;

  constructor(host: HTMLElement, options?: PhantomFrameViewerOptions) {
    this.host = host;
    this.apiBaseUrl = options?.apiBaseUrl ?? '';
    this.fetchImpl = options?.fetchImpl ?? globalThis.fetch.bind(globalThis);
    this.tamperThreshold = Math.max(1, Math.round(options?.tamperThreshold ?? 3));
    this.isTouchDevice = detectTouchDevice();
    this.drmAdapterFactory = options?.drmAdapterFactory;
    this.onStatusChange = options?.onStatusChange;
    this.onTamper = options?.onTamper;
    this.onRevoke = options?.onRevoke;
    this.onError = options?.onError;

    this.config = {
      ...DEFAULT_VIEWER_CONFIG,
      safeMode: Boolean(options?.safeMode),
      attentionLock: Boolean(options?.attentionLock),
      touchHoldReveal: Boolean(options?.touchHoldReveal),
      apertureEnabled: Boolean(options?.apertureEnabled),
      apertureRadius: clamp(options?.apertureRadius ?? 0.26, 0.05, 1.0),
      randomizedPhase: options?.randomizedPhase ?? true,
    };

    this.renderer = new WebGL2Renderer({
      allowDiagnosticFreeze: options?.allowDiagnosticFreeze,
      initialConfig: this.config,
      reducedMotion: options?.reducedMotion,
      safeMode: this.config.safeMode,
      onTamper: (ev) => this.recordTamper(ev),
      onSafetyChange: () => this.emitStatus(),
      onError: (err) => {
        this.lastError = err.message;
        this.onError?.(new Error(`${err.code}: ${err.message}`));
        this.emitStatus();
      },
    });
    this.renderer.mount(host);

    this.clientSignals = collectClientSignals(this.renderer.getGlContextForSignals());

    this.streamClient = new PhantomStreamClient({
      apiBaseUrl: this.apiBaseUrl,
      fetchImpl: this.fetchImpl,
      webSocketFactory: options?.webSocketFactory,
      supportsCompression: options?.supportsCompression,
      callbacks: {
        onHandshakeMeta: (meta) => {
          this.sessionId = meta.sessionId;
          this.forensicTag = meta.forensicTag;
          this.epoch = meta.epoch;
          this.renderer.setConfig({
            mode: meta.mode,
            shareCount: (meta.shareCount === 3
              ? 3
              : meta.shareCount === 4
                ? 4
                : 2) as 2 | 3 | 4,
            alphaL: meta.effectiveAlphaL,
            alphaC: meta.effectiveAlphaC,
            tileGrid: meta.tileGrid,
          });
          this.emitStatus();
        },
        onWireStats: () => {
          this.emitStatus();
        },
        onTileLut: ({ lut, cols, rows }) => {
          this.renderer.setTileLut(lut, cols, rows);
        },
        onShareChunk: ({ shareIndex, rgba, width, height }) => {
          this.renderer.uploadShare(shareIndex, rgba, width, height);
        },
        onRotateEpoch: ({ epoch }) => {
          this.epoch = epoch;
          this.emitStatus();
        },
        onRevoke: ({ reason }) => {
          this.handleRevocation(reason);
        },
        onTransportChange: (mode) => {
          if (this.transport !== 'drm-mse') {
            this.transport = mode;
            this.emitStatus();
          }
        },
        onError: (err) => {
          this.lastError = err.message;
          this.onError?.(err);
          this.emitStatus();
        },
      },
    });

    this.shield = new BlackoutShield({
      printScreenCooldownMs: options?.printScreenCooldownMs,
      attentionLock: this.config.attentionLock,
      onBlackoutChange: (active, reason) => {
        this.shieldBlackout = active;
        this.shieldBlackoutReason = reason;
        this.syncBlackoutState();
      },
      onTamper: (ev) => this.recordTamper(ev),
    });
    this.shield.attach();

    this.mobileGuard = new MobileApertureGuard({
      host,
      touchHoldReveal: this.config.touchHoldReveal,
      apertureEnabled: this.config.apertureEnabled,
      apertureRadius: this.config.apertureRadius,
      onBlackoutChange: (active, reason) => {
        this.mobileBlackout = active;
        this.mobileBlackoutReason = reason;
        this.syncBlackoutState();
      },
      onApertureMove: (enabled, u, v, radius) => {
        this.renderer.setAperture(enabled, u, v, radius);
      },
    });
    this.mobileGuard.attach();
  }

  /**
   * Loads and displays a protected asset using the requested protection configuration.
   */
  async load(
    assetId: string,
    config?: Partial<ShareConfig>,
  ): Promise<ViewerStatus> {
    if (this.destroyed) {
      throw new Error('Cannot load on a destroyed PhantomFrameViewer');
    }

    if (config) {
      this.config = {
        ...this.config,
        ...config,
        tileGrid: config.tileGrid ?? this.config.tileGrid,
      };
      if (config.mode && config.mode !== 'safe-static') {
        this.previousNonSafeMode = config.mode;
      }
      this.applyClientDefenseConfig(config);
    }

    this.assetId = assetId;
    this.revoked = false;
    this.revokeReason = undefined;
    this.lastError = undefined;
    this.state = 'loading';
    this.syncBlackoutState(false);
    this.emitStatus();

    if (!this.drmCapabilities) {
      this.drmCapabilities = await probeDrmCapabilities();
    }

    this.clientSignals = {
      ...collectClientSignals(this.renderer.getGlContextForSignals()),
      hz: Math.round(this.renderer.getSafetyStatus().measuredHz),
    };

    if (this.clientSignals.suspicious) {
      this.recordTamper({
        type: 'headlessDetected',
        timestamp: Date.now(),
        detail: this.clientSignals.reasons.join('; '),
      });
    }

    this.teardownDrmPlayer();
    this.renderer.setConfig(this.config);

    let session: SessionInitResponse;
    try {
      session = await this.streamClient.initSession({
        assetId,
        mode: this.config.safeMode ? 'safe-static' : this.config.mode,
        shareCount: this.config.shareCount,
        alphaL: this.config.alphaL,
        alphaC: this.config.alphaC,
        watermarkText: this.config.watermarkText,
        safeMode: this.config.safeMode,
        attentionLock: this.config.attentionLock,
        touchHoldReveal: this.config.touchHoldReveal,
        apertureEnabled: this.config.apertureEnabled,
        apertureRadius: this.config.apertureRadius,
        randomizedPhase: this.config.randomizedPhase,
        clientSignals: {
          webdriver: this.clientSignals.webdriver,
          renderer: this.clientSignals.renderer,
          hz: this.clientSignals.hz,
          suspicious: this.clientSignals.suspicious,
        },
      });
    } catch (err) {
      const error = err instanceof Error ? err : new Error(String(err));
      this.lastError = error.message;
      this.state = 'error';
      this.onError?.(error);
      this.emitStatus();
      throw error;
    }

    this.sessionId = session.sessionId;
    this.forensicTag = session.forensicTag;

    // Attempt EME + MSE DRM loop when mode === 'drm-loop' and not forced safe-static.
    if (this.config.mode === 'drm-loop' && !this.config.safeMode) {
      const drmOk = await this.startDrmLoop(session, assetId);
      if (drmOk) {
        this.transport = 'drm-mse';
        this.state = this.blackout ? 'blackout' : 'drm-active';
        this.emitStatus();
        return this.getStatus();
      }
      // Graceful fallback to hardened WebGL2 temporal mode.
      this.teardownDrmPlayer();
    }

    this.renderer.setCanvasVisible(true);
    const chosenTransport = await this.streamClient.connect(session, assetId);
    this.transport = chosenTransport;

    if (!this.revoked && !this.destroyed) {
      this.renderer.start();
      this.state = this.blackout ? 'blackout' : 'active';
      this.emitStatus();
    }

    return this.getStatus();
  }

  /**
   * Updates viewer protection parameters; automatically re-initializes the server
   * stream when server-side share generation parameters change.
   */
  async updateConfig(partial: Partial<ShareConfig>): Promise<ViewerStatus> {
    if (this.destroyed) return this.getStatus();

    const prev = this.config;
    this.config = {
      ...this.config,
      ...partial,
      tileGrid: partial.tileGrid ?? this.config.tileGrid,
    };
    if (partial.mode && partial.mode !== 'safe-static') {
      this.previousNonSafeMode = partial.mode;
    }

    this.applyClientDefenseConfig(partial);
    this.renderer.setConfig(partial);

    const needsReload =
      this.assetId !== null &&
      !this.revoked &&
      (partial.mode !== undefined && partial.mode !== prev.mode ||
        partial.shareCount !== undefined && partial.shareCount !== prev.shareCount ||
        partial.alphaL !== undefined && partial.alphaL !== prev.alphaL ||
        partial.alphaC !== undefined && partial.alphaC !== prev.alphaC ||
        partial.watermarkText !== undefined &&
          partial.watermarkText !== prev.watermarkText ||
        partial.safeMode !== undefined && partial.safeMode !== prev.safeMode);

    if (needsReload && this.assetId) {
      return await this.load(this.assetId, this.config);
    }

    this.emitStatus();
    return this.getStatus();
  }

  /**
   * Immediately toggles Photosensitivity Safe Static Mode (zero temporal modulation).
   */
  setSafeStatic(enabled: boolean): void {
    if (this.destroyed) return;
    const nextMode: ProtectionMode = enabled
      ? 'safe-static'
      : this.previousNonSafeMode;
    this.config = {
      ...this.config,
      safeMode: enabled,
      mode: nextMode,
    };
    this.renderer.setConfig({ safeMode: enabled, mode: nextMode });
    this.emitStatus();
  }

  /**
   * Runtime toggle for Attention-Lock (instant pointer-leave blackout).
   */
  setAttentionLock(enabled: boolean): void {
    if (this.destroyed) return;
    this.config = { ...this.config, attentionLock: enabled };
    this.shield.setAttentionLock(enabled);
    this.emitStatus();
  }

  /**
   * Runtime toggle for Mobile Touch-Hold Reveal blackout gating.
   */
  setTouchHoldReveal(enabled: boolean): void {
    if (this.destroyed) return;
    this.config = { ...this.config, touchHoldReveal: enabled };
    this.mobileGuard.setTouchHoldReveal(enabled);
    this.emitStatus();
  }

  /**
   * Runtime toggle for the GLSL Optical Aperture ("Spotlight Lens").
   */
  setAperture(enabled: boolean, radius?: number): void {
    if (this.destroyed) return;
    const nextRadius =
      radius !== undefined && Number.isFinite(radius)
        ? clamp(radius, 0.05, 1.0)
        : this.mobileGuard.getApertureRadius();
    this.config = {
      ...this.config,
      apertureEnabled: enabled,
      apertureRadius: nextRadius,
    };
    this.mobileGuard.setAperture(enabled, nextRadius);
    const pos = this.mobileGuard.getAperturePosition();
    this.renderer.setAperture(enabled, pos.u, pos.v, nextRadius);
    this.emitStatus();
  }

  /**
   * Runtime toggle for Zero-DC Balanced Pair Shuffle on `ExposureBalancedClock`.
   */
  setRandomizedPhase(enabled: boolean): void {
    if (this.destroyed) return;
    this.config = { ...this.config, randomizedPhase: enabled };
    this.renderer.setRandomizedPhase(enabled);
    this.emitStatus();
  }

  getStatus(): ViewerStatus {
    const safety = this.renderer.getSafetyStatus();
    let securityTier: SecurityTier = 'WEBGL_TEMPORAL';
    if (safety.safeModeActive || this.config.mode === 'safe-static') {
      securityTier = 'SAFE_STATIC';
    } else if (this.transport === 'drm-mse' && this.drmCapabilities) {
      securityTier = this.drmCapabilities.tier;
    }

    const aperture = this.renderer.getApertureState();

    return {
      state: this.state,
      assetId: this.assetId,
      sessionId: this.sessionId,
      forensicTag: this.forensicTag,
      epoch: this.epoch,
      mode: this.renderer.getMode(),
      securityTier,
      transport: this.transport,
      blackout: this.blackout,
      ...(this.blackoutReason ? { blackoutReason: this.blackoutReason } : {}),
      revoked: this.revoked,
      ...(this.revokeReason ? { revokeReason: this.revokeReason } : {}),
      drmCapabilities: this.drmCapabilities,
      safety,
      tamperEvents: [...this.tamperEvents],
      clientSignals: { ...this.clientSignals },
      webglAvailable: this.renderer.isWebGLAvailable(),
      wireStats: this.streamClient.getWireStats(),
      lastBlackoutLatencyMs: this.renderer.getLastBlackoutLatencyMs(),
      attentionLock: this.shield.isAttentionLockEnabled(),
      touchHoldReveal: this.mobileGuard.isTouchHoldRevealEnabled(),
      apertureEnabled: aperture.enabled,
      apertureRadius: aperture.radius,
      randomizedPhase: this.renderer.isRandomizedPhase(),
      isTouchDevice: this.isTouchDevice,
      ...(this.lastError ? { lastError: this.lastError } : {}),
    };
  }

  /**
   * Invokes the trapped `canvas.toDataURL()` or `gl.readPixels()` method on the
   * closed-Shadow-DOM canvas so the Demo Attack Simulator can verify guardrails live.
   */
  testGuardrailTrap(kind: 'toDataURL' | 'readPixels'): GuardrailTrapResult {
    const prevCount = this.tamperEvents.length;
    const res = this.renderer.invokeGuardrailTrapTest(kind);
    const newEvent =
      this.tamperEvents.length > prevCount
        ? this.tamperEvents[this.tamperEvents.length - 1]
        : null;
    return {
      kind,
      blocked: res.blocked,
      outputPreview: res.outputPreview,
      ...(res.errorName ? { errorName: res.errorName } : {}),
      tamperEvent: newEvent,
    };
  }

  getDiagnosticState(): DiagnosticState {
    const dims = this.renderer.getDimensions();
    return {
      allowDiagnosticFreeze: this.renderer.isAllowDiagnosticFreeze(),
      pausedShareIndex: this.renderer.getPausedShareIndex(),
      bypassUnscramble: this.renderer.isBypassUnscramble(),
      width: dims.width,
      height: dims.height,
      shareCount: this.renderer.getUploadedShareCount() || this.config.shareCount,
      tileGrid: this.renderer.getTileGrid(),
      lastShareIndex: this.renderer.getLastShareIndex(),
    };
  }

  setDiagnosticFreeze(shareIndex: number | null): void {
    this.renderer.setPausedShareIndex(shareIndex);
  }

  setDiagnosticBypassUnscramble(bypass: boolean): void {
    this.renderer.setBypassUnscramble(bypass);
  }

  captureDiagnosticSingleFrame(): DiagnosticFrameCapture | null {
    return this.renderer.captureDiagnosticSingleFrame();
  }

  resetSafetyCutoff(): void {
    this.renderer.resetSafetyCutoff();
    this.emitStatus();
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.mobileGuard.destroy();
    this.shield.destroy();
    this.teardownDrmPlayer();
    this.streamClient.destroy();
    this.renderer.destroy();
    this.state = 'destroyed';
    this.transport = 'disconnected';
    this.emitStatus();
  }

  private applyClientDefenseConfig(partial: Partial<ShareConfig>): void {
    if (partial.attentionLock !== undefined) {
      this.shield.setAttentionLock(partial.attentionLock);
    }
    if (partial.touchHoldReveal !== undefined) {
      this.mobileGuard.setTouchHoldReveal(partial.touchHoldReveal);
    }
    if (partial.apertureEnabled !== undefined || partial.apertureRadius !== undefined) {
      const enabled = partial.apertureEnabled ?? this.mobileGuard.isApertureEnabled();
      const radius = partial.apertureRadius ?? this.mobileGuard.getApertureRadius();
      this.mobileGuard.setAperture(enabled, radius);
      const pos = this.mobileGuard.getAperturePosition();
      this.renderer.setAperture(enabled, pos.u, pos.v, radius);
    }
    if (partial.randomizedPhase !== undefined) {
      this.renderer.setRandomizedPhase(partial.randomizedPhase);
    }
  }

  private syncBlackoutState(shouldEmit = true): void {
    let nextActive = false;
    let nextReason: string | undefined;

    if (this.revoked) {
      nextActive = true;
      nextReason = this.revokeReason
        ? `Session Revoked: ${this.revokeReason}`
        : 'Session Revoked';
    } else if (this.shieldBlackout) {
      nextActive = true;
      nextReason = this.shieldBlackoutReason;
    } else if (this.mobileBlackout) {
      nextActive = true;
      nextReason = this.mobileBlackoutReason;
    }

    this.blackout = nextActive;
    this.blackoutReason = nextReason;
    this.renderer.setBlackout(nextActive, nextReason);

    if (this.drmVideoEl) {
      this.drmVideoEl.style.visibility = nextActive ? 'hidden' : 'visible';
    }

    if (!this.revoked && !this.destroyed) {
      if (nextActive) {
        this.state = 'blackout';
      } else if (this.transport === 'drm-mse') {
        this.state = 'drm-active';
      } else if (this.assetId) {
        this.state = 'active';
      }
    }

    if (shouldEmit) {
      this.emitStatus();
    }
  }

  private async startDrmLoop(
    session: SessionInitResponse,
    assetId: string,
  ): Promise<boolean> {
    const stage = this.renderer.getClosedStageElement();
    const doc =
      this.host.ownerDocument ??
      (typeof globalThis !== 'undefined' && 'document' in globalThis
        ? globalThis.document
        : null);
    if (!stage || !doc) {
      return false;
    }

    const licenseUrl = resolveAbsoluteUrl(this.apiBaseUrl, session.drmLicenseUrl);
    const loopUrl = resolveAbsoluteUrl(this.apiBaseUrl, session.drmLoopUrl);

    const adapter =
      this.drmAdapterFactory?.(session) ??
      new ClearKeyAdapter({
        licenseUrl,
        fetchImpl: this.fetchImpl,
      });

    const video = doc.createElement('video');
    video.style.width = '100%';
    video.style.height = '100%';
    video.style.objectFit = 'contain';
    video.style.pointerEvents = 'none';
    video.style.userSelect = 'none';
    if (this.blackout) {
      video.style.visibility = 'hidden';
    }

    this.renderer.stop();
    this.renderer.setCanvasVisible(false);
    stage.insertBefore(video, stage.firstChild);
    this.drmVideoEl = video;

    const player = new MseEmePlayer({
      adapter,
      licenseContext: {
        sessionToken: session.sessionToken,
        assetId,
      },
      onError: (err: MseEmeError) => {
        this.lastError = `DRM fallback (${err.code}): ${err.message}`;
      },
    });
    this.drmPlayer = player;
    player.attach(video);

    const ok = await player.loadFromUrl(loopUrl, undefined, this.fetchImpl);
    return ok;
  }

  private teardownDrmPlayer(): void {
    if (this.drmPlayer) {
      this.drmPlayer.destroy();
      this.drmPlayer = null;
    }
    if (this.drmVideoEl && this.drmVideoEl.parentNode) {
      this.drmVideoEl.parentNode.removeChild(this.drmVideoEl);
    }
    this.drmVideoEl = null;
  }

  private recordTamper(ev: TamperEvent): void {
    this.tamperEvents.push(ev);
    if (this.tamperEvents.length > 50) {
      this.tamperEvents.shift();
    }
    this.onTamper?.(ev);

    // Zero-latency (< 1 ms) local lockout BEFORE any server RTT!
    const isSevere = ev.type === 'readPixels' || ev.type === 'captureStream';
    const reachedThreshold = this.tamperEvents.length >= this.tamperThreshold;
    if (!this.revoked && (isSevere || reachedThreshold)) {
      const reason = isSevere
        ? `Immediate local lockout: severe extraction tamper (${ev.type})`
        : `Immediate local lockout: tamper threshold (${this.tamperThreshold}) exceeded`;
      this.handleRevocation(reason);
    }

    // Fire telemetry asynchronously (non-blocking WS / HTTP keepalive + sendBeacon fallback)
    void this.streamClient.sendTelemetry(ev);
    this.emitStatus();
  }

  private handleRevocation(reason: string): void {
    if (this.revoked) return;
    this.revoked = true;
    this.revokeReason = reason;
    this.state = 'revoked';
    this.blackout = true;
    this.blackoutReason = `Session Revoked: ${reason}`;
    this.renderer.setBlackout(true, this.blackoutReason);
    this.renderer.stop();
    this.teardownDrmPlayer();
    this.onRevoke?.(reason);
    this.emitStatus();
  }

  private emitStatus(): void {
    this.onStatusChange?.(this.getStatus());
  }
}
