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
} from '@phantomframe/shared';
import {
  ClearKeyAdapter,
  MseEmePlayer,
  type MseEmeError,
  probeDrmCapabilities,
} from '@phantomframe/drm';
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
};

function resolveAbsoluteUrl(baseUrl: string, path: string): string {
  if (/^https?:\/\//i.test(path)) return path;
  const cleanBase = baseUrl.endsWith('/') ? baseUrl.slice(0, -1) : baseUrl;
  const cleanPath = path.startsWith('/') ? path : `/${path}`;
  return `${cleanBase}${cleanPath}`;
}

/**
 * High-level PhantomFrame viewer facade orchestrating:
 * - Ephemeral HMAC session init & binary WebSocket / HTTP fallback streaming (`PhantomStreamClient`)
 * - Hardened WebGL2 closed-Shadow-DOM temporal renderer (`WebGL2Renderer` + `installCanvasGuardrails`)
 * - OS/tab/shortcut blackout shield (`BlackoutShield`)
 * - EME/MSE DRM playback (`probeDrmCapabilities`, `MseEmePlayer`, `ClearKeyAdapter`) with graceful fallback
 */
export class PhantomFrameViewer {
  private readonly host: HTMLElement;
  private readonly apiBaseUrl: string;
  private readonly fetchImpl: typeof fetch;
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
    this.drmAdapterFactory = options?.drmAdapterFactory;
    this.onStatusChange = options?.onStatusChange;
    this.onTamper = options?.onTamper;
    this.onRevoke = options?.onRevoke;
    this.onError = options?.onError;

    this.config = {
      ...DEFAULT_VIEWER_CONFIG,
      safeMode: Boolean(options?.safeMode),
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
        onTileLut: ({ lut, cols, rows }) => {
          this.renderer.setTileLut(lut, cols, rows);
        },
        onShareChunk: ({ shareIndex, rgba, width, height }) => {
          this.renderer.uploadShare(shareIndex, rgba, width, height);
        },
        onWatermarkPlane: ({ rgba, width, height }) => {
          this.renderer.uploadWatermark(rgba, width, height);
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
      onBlackoutChange: (active, reason) => {
        this.blackout = active;
        this.blackoutReason = reason;
        this.renderer.setBlackout(active, reason);
        if (this.drmVideoEl) {
          this.drmVideoEl.style.visibility = active ? 'hidden' : 'visible';
        }
        if (!this.revoked && !this.destroyed) {
          if (active) {
            this.state = 'blackout';
          } else if (this.transport === 'drm-mse') {
            this.state = 'drm-active';
          } else if (this.assetId) {
            this.state = 'active';
          }
        }
        this.emitStatus();
      },
      onTamper: (ev) => this.recordTamper(ev),
    });
    this.shield.attach();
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
    }

    this.assetId = assetId;
    this.revoked = false;
    this.revokeReason = undefined;
    this.lastError = undefined;
    this.state = 'loading';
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

  getStatus(): ViewerStatus {
    const safety = this.renderer.getSafetyStatus();
    let securityTier: SecurityTier = 'WEBGL_TEMPORAL';
    if (safety.safeModeActive || this.config.mode === 'safe-static') {
      securityTier = 'SAFE_STATIC';
    } else if (this.transport === 'drm-mse' && this.drmCapabilities) {
      securityTier = this.drmCapabilities.tier;
    }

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
    this.shield.destroy();
    this.teardownDrmPlayer();
    this.streamClient.destroy();
    this.renderer.destroy();
    this.state = 'destroyed';
    this.transport = 'disconnected';
    this.emitStatus();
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
    void this.streamClient.sendTelemetry(ev);
    this.emitStatus();
  }

  private handleRevocation(reason: string): void {
    this.revoked = true;
    this.revokeReason = reason;
    this.state = 'revoked';
    this.renderer.setBlackout(true, `Session Revoked: ${reason}`);
    this.renderer.stop();
    this.teardownDrmPlayer();
    this.onRevoke?.(reason);
    this.emitStatus();
  }

  private emitStatus(): void {
    this.onStatusChange?.(this.getStatus());
  }
}
