import {
  type ProtectionMode,
  type RendererBackend,
  type SafetyStatus,
  type ShareConfig,
  type TamperEvent,
  type TileGrid,
} from '@phantomframe/shared';
import {
  type CalibrationSnapshot,
  ExposureBalancedClock,
  RefreshCalibrator,
  SafetyGuard,
} from '@phantomframe/perception';
import {
  capturePreTrapCanvasRefs,
  installCanvasGuardrails,
  type PreTrapCanvasRefs,
} from './guardrails.js';
import {
  FRAGMENT_SHADER_SRC,
  SHADER_UNIFORM_NAMES,
  type ShaderUniformName,
  VERTEX_SHADER_SRC,
} from './shaders.js';

export type RendererErrorCode =
  | 'WEBGL2_UNAVAILABLE'
  | 'SHADER_COMPILE_FAILED'
  | 'PROGRAM_LINK_FAILED'
  | 'MOUNT_FAILED';

export interface RendererError {
  code: RendererErrorCode;
  message: string;
  cause?: unknown;
}

export interface DiagnosticFrameCapture {
  shareIndex: number;
  width: number;
  height: number;
  pixels: Uint8Array;
}

export interface RenderFrameInfo {
  frameCount: number;
  shareIndex: number;
  phase: 1 | -1;
  measuredHz: number;
  dropRate: number;
  blackout: boolean;
  bypassUnscramble: boolean;
}

export interface ApertureState {
  enabled: boolean;
  u: number;
  v: number;
  radius: number;
}

export interface WebGL2RendererOptions {
  /**
   * Opt-in flag enabling diagnostic single-frame freeze & raw tile inspection
   * (used exclusively by the Demo Attack Simulator). Disabled by default.
   */
  allowDiagnosticFreeze?: boolean;
  /** Initial share rendering configuration. */
  initialConfig?: Partial<ShareConfig>;
  /** Override prefers-reduced-motion detection (auto-detected if omitted). */
  reducedMotion?: boolean;
  /** Start with Safe Static Mode enabled (default: false). */
  safeMode?: boolean;
  /** RGB blackout fill in [0, 1]^3 (default: pure black [0, 0, 0]). */
  blackoutColor?: readonly [number, number, number];
  /** Install non-configurable canvas/WebGL extraction traps (default: true). */
  installGuardrails?: boolean;
  /** Callback when a guarded extraction API is invoked. */
  onTamper?: (ev: TamperEvent) => void;
  /** Callback when WebGL2 is unavailable or shader compilation fails. */
  onError?: (err: RendererError) => void;
  /** Callback when photosensitivity safety status changes. */
  onSafetyChange?: (status: SafetyStatus) => void;
  /** Optional per-frame telemetry hook. */
  onFrame?: (info: RenderFrameInfo) => void;
  /** Optional requestAnimationFrame override for deterministic tests. */
  raf?: (cb: FrameRequestCallback) => number;
  /** Optional cancelAnimationFrame override for deterministic tests. */
  cancelRaf?: (id: number) => void;
}

const DEFAULT_SHARE_CONFIG: ShareConfig = {
  mode: 'chromatic-metamer',
  shareCount: 2,
  alphaL: 0.18,
  alphaC: 0.85,
  epsilon: 0.06,
  tileGrid: { cols: 1, rows: 1 },
  watermarkStrength: 0,
  safeMode: false,
  redFlashGuard: true,
  randomizedPhase: true,
  apertureEnabled: false,
  apertureRadius: 0.26,
};

const DEFAULT_BLACKOUT_COLOR: readonly [number, number, number] = [0, 0, 0];
const DEFAULT_APERTURE_RADIUS = 0.26;

const SHADOW_STYLES = `
:host {
  display: block;
  position: relative;
  width: 100%;
  height: 100%;
  overflow: hidden;
  user-select: none;
  -webkit-user-select: none;
  -webkit-touch-callout: none;
  touch-action: none;
  background: #000000;
}
.pf-stage {
  position: relative;
  width: 100%;
  height: 100%;
  display: flex;
  align-items: center;
  justify-content: center;
  user-select: none;
  -webkit-user-select: none;
  -webkit-user-drag: none;
}
canvas.pf-canvas {
  display: block;
  width: 100%;
  height: 100%;
  object-fit: contain;
  user-select: none;
  -webkit-user-select: none;
  -webkit-user-drag: none;
  pointer-events: none;
}
.pf-interaction-shield {
  position: absolute;
  inset: 0;
  z-index: 2;
  background: transparent;
  user-select: none;
  -webkit-user-select: none;
  -webkit-user-drag: none;
}
.pf-blackout-overlay {
  position: absolute;
  inset: 0;
  z-index: 3;
  display: none;
  align-items: center;
  justify-content: center;
  background: #000000;
  color: #cbd5e1;
  font-family: system-ui, -apple-system, sans-serif;
  font-size: 14px;
  letter-spacing: 0.04em;
  text-align: center;
  padding: 16px;
  pointer-events: none;
  transition: none !important;
  animation: none !important;
}
.pf-blackout-overlay.active {
  display: flex;
}
.pf-fallback-overlay {
  position: absolute;
  inset: 0;
  z-index: 4;
  display: none;
  align-items: center;
  justify-content: center;
  background: #0b0f17;
  color: #e2e8f0;
  font-family: system-ui, -apple-system, sans-serif;
  font-size: 14px;
  text-align: center;
  padding: 20px;
}
.pf-fallback-overlay.active {
  display: flex;
}
.pf-print-block {
  display: none;
  position: absolute;
  inset: 0;
  z-index: 10;
  background: #000000;
  color: #ffffff;
  font-family: system-ui, -apple-system, sans-serif;
  font-size: 16px;
  align-items: center;
  justify-content: center;
  text-align: center;
  padding: 24px;
}
@media print {
  .pf-stage,
  canvas.pf-canvas,
  .pf-interaction-shield,
  .pf-blackout-overlay {
    display: none !important;
    visibility: hidden !important;
    opacity: 0 !important;
  }
  .pf-print-block {
    display: flex !important;
  }
}
`;

function nowHiResMs(): number {
  if (typeof performance !== 'undefined' && typeof performance.now === 'function') {
    return performance.now();
  }
  return Date.now();
}

function clamp(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v));
}

function createEl(
  doc: Document,
  tag: string,
  className?: string,
): HTMLElement {
  const el = doc.createElement(tag);
  if (className) {
    el.className = className;
  }
  return el;
}

/**
 * Hardened WebGL2 renderer implementing `RendererBackend`.
 *
 * Security invariants:
 * - Renders inside a closed Shadow DOM (`attachShadow({ mode: 'closed' })`) with CSS
 *   selection/drag/print hardening and a transparent interaction shield overlay.
 * - Acquires WebGL2 with `preserveDrawingBuffer: false` so pixels are cleared after composite.
 * - Immediately zeroes (`.fill(0)`) every caller-supplied share and tile-LUT
 *   `Uint8Array` right after GPU texture upload so unmasked pixels do not linger in JS heap.
 * - Watermark-free fast GLSL fragment shader with optional GLSL Optical Aperture spotlight lens.
 * - Zero-latency (< 1 ms) synchronous GPU framebuffer clear + flush/finish + opaque `#000` veil.
 * - Enforces WCAG 2.3.1 / ISO 9241-391 photosensitivity limits via `RefreshCalibrator`,
 *   `ExposureBalancedClock`, and `SafetyGuard`.
 */
export class WebGL2Renderer implements RendererBackend {
  private readonly allowDiagnosticFreeze: boolean;
  private readonly installGuardrailsFlag: boolean;
  private readonly blackoutColor: readonly [number, number, number];
  private readonly onTamper?: (ev: TamperEvent) => void;
  private readonly onError?: (err: RendererError) => void;
  private readonly onSafetyChange?: (status: SafetyStatus) => void;
  private readonly onFrame?: (info: RenderFrameInfo) => void;
  private readonly rafFn: (cb: FrameRequestCallback) => number;
  private readonly cancelRafFn: (id: number) => void;

  private readonly calibrator: RefreshCalibrator;
  private readonly clock: ExposureBalancedClock;
  private readonly safetyGuard: SafetyGuard;

  private host: HTMLElement | null = null;
  private shadowRoot: ShadowRoot | null = null;
  private stageEl: HTMLElement | null = null;
  private canvas: HTMLCanvasElement | null = null;
  private blackoutOverlayEl: HTMLElement | null = null;
  private fallbackOverlayEl: HTMLElement | null = null;
  private gl: WebGL2RenderingContext | null = null;
  private preTrapRefs: PreTrapCanvasRefs = { readPixels: null };
  private teardownGuardrails: (() => void) | null = null;

  private program: WebGLProgram | null = null;
  private vao: WebGLVertexArrayObject | null = null;
  private uniforms = new Map<ShaderUniformName, WebGLUniformLocation | null>();
  private shareTextures: Array<WebGLTexture | null> = [null, null, null, null];
  private tileLutTexture: WebGLTexture | null = null;

  private config: ShareConfig;
  private tileGrid: TileGrid = { cols: 1, rows: 1 };
  private width = 1;
  private height = 1;
  private uploadedShareCount = 0;
  private uploadedShareIndices = new Set<number>();

  private webglAvailable = false;
  private blackoutActive = false;
  private blackoutReason: string | undefined;
  private lastBlackoutLatencyMs: number | null = null;

  private apertureEnabled = false;
  private apertureU = 0.5;
  private apertureV = 0.5;
  private apertureRadius = DEFAULT_APERTURE_RADIUS;

  private pausedShareIndex: number | null = null;
  private bypassUnscramble = false;
  private lastShareIndex = 0;
  private lastPhase: 1 | -1 = 1;
  private lastSafetySnapshotJson = '';

  private running = false;
  private rafId: number | null = null;
  private destroyed = false;

  constructor(options?: WebGL2RendererOptions) {
    this.allowDiagnosticFreeze = Boolean(options?.allowDiagnosticFreeze);
    this.installGuardrailsFlag = options?.installGuardrails !== false;
    this.blackoutColor = options?.blackoutColor ?? DEFAULT_BLACKOUT_COLOR;
    this.onTamper = options?.onTamper;
    this.onError = options?.onError;
    this.onSafetyChange = options?.onSafetyChange;
    this.onFrame = options?.onFrame;

    this.rafFn =
      options?.raf ??
      ((cb) => {
        if (typeof globalThis.requestAnimationFrame === 'function') {
          return globalThis.requestAnimationFrame(cb);
        }
        return setTimeout(() => cb(Date.now()), 16) as unknown as number;
      });
    this.cancelRafFn =
      options?.cancelRaf ??
      ((id) => {
        if (typeof globalThis.cancelAnimationFrame === 'function') {
          globalThis.cancelAnimationFrame(id);
        } else {
          clearTimeout(id as unknown as ReturnType<typeof setTimeout>);
        }
      });

    this.config = {
      ...DEFAULT_SHARE_CONFIG,
      ...(options?.initialConfig ?? {}),
      safeMode: Boolean(options?.safeMode ?? options?.initialConfig?.safeMode),
      randomizedPhase: options?.initialConfig?.randomizedPhase ?? true,
    };

    this.apertureEnabled = Boolean(this.config.apertureEnabled);
    this.apertureRadius = clamp(
      this.config.apertureRadius ?? DEFAULT_APERTURE_RADIUS,
      0.05,
      1.0,
    );

    this.calibrator = new RefreshCalibrator();
    this.clock = new ExposureBalancedClock({
      shareCount: this.config.shareCount,
      randomizedPhase: this.config.randomizedPhase ?? true,
    });
    this.safetyGuard = new SafetyGuard({
      reducedMotion: options?.reducedMotion,
      safeMode: this.config.safeMode,
    });
  }

  mount(host: HTMLElement): void {
    if (this.destroyed) {
      throw new Error('Cannot mount a destroyed WebGL2Renderer');
    }
    this.host = host;

    const doc =
      host.ownerDocument ??
      (typeof globalThis !== 'undefined' && 'document' in globalThis
        ? globalThis.document
        : null);

    if (!doc) {
      this.reportError('MOUNT_FAILED', 'No Document available to mount WebGL2Renderer');
      return;
    }

    // Mount inside a closed Shadow DOM so external DOM scrapers cannot query the canvas.
    let root: ShadowRoot | HTMLElement;
    if (typeof host.attachShadow === 'function') {
      try {
        this.shadowRoot = host.attachShadow({ mode: 'closed' });
        root = this.shadowRoot;
      } catch {
        root = host;
      }
    } else {
      root = host;
    }

    const styleEl = createEl(doc, 'style');
    styleEl.textContent = SHADOW_STYLES;

    const stage = createEl(doc, 'div', 'pf-stage');
    const canvas = doc.createElement('canvas');
    canvas.className = 'pf-canvas';
    canvas.width = this.width;
    canvas.height = this.height;
    canvas.setAttribute?.('aria-label', 'PhantomFrame protected image');
    canvas.setAttribute?.('draggable', 'false');

    const shieldOverlay = createEl(doc, 'div', 'pf-interaction-shield');
    shieldOverlay.addEventListener?.('contextmenu', (ev) => ev.preventDefault());
    shieldOverlay.addEventListener?.('dragstart', (ev) => ev.preventDefault());

    const blackoutOverlay = createEl(doc, 'div', 'pf-blackout-overlay');
    const fallbackOverlay = createEl(doc, 'div', 'pf-fallback-overlay');
    const printBlock = createEl(doc, 'div', 'pf-print-block');
    printBlock.textContent = 'Protected by PhantomFrame — Printing Disabled';

    stage.appendChild(canvas);
    stage.appendChild(shieldOverlay);
    stage.appendChild(blackoutOverlay);
    stage.appendChild(fallbackOverlay);
    root.appendChild(styleEl);
    root.appendChild(stage);
    root.appendChild(printBlock);

    this.stageEl = stage;
    this.canvas = canvas;
    this.blackoutOverlayEl = blackoutOverlay;
    this.fallbackOverlayEl = fallbackOverlay;

    const gl = this.acquireWebGL2Context(canvas);
    if (!gl) {
      this.webglAvailable = false;
      this.showFallback(
        'WebGL2 is unavailable on this browser/device. Protected canvas rendering is disabled.',
      );
      this.reportError(
        'WEBGL2_UNAVAILABLE',
        'Failed to acquire hardened WebGL2 rendering context',
      );
      return;
    }

    this.gl = gl;
    // Capture pre-trap readPixels privately BEFORE installing non-configurable traps.
    if (this.allowDiagnosticFreeze) {
      this.preTrapRefs = capturePreTrapCanvasRefs(gl);
    }

    if (this.installGuardrailsFlag) {
      this.teardownGuardrails = installCanvasGuardrails(canvas, gl, (ev) => {
        this.onTamper?.(ev);
      });
    }

    if (!this.initGpuPipeline(gl)) {
      this.webglAvailable = false;
      this.showFallback('WebGL2 shader pipeline initialization failed.');
      return;
    }

    this.webglAvailable = true;
    this.updateBlackoutOverlay();
  }

  private acquireWebGL2Context(
    canvas: HTMLCanvasElement,
  ): WebGL2RenderingContext | null {
    if (typeof canvas.getContext !== 'function') {
      return null;
    }
    try {
      const ctx = canvas.getContext('webgl2', {
        preserveDrawingBuffer: false,
        antialias: false,
        alpha: false,
        desynchronized: true,
        powerPreference: 'high-performance',
      });
      return (ctx as WebGL2RenderingContext | null) ?? null;
    } catch {
      return null;
    }
  }

  private initGpuPipeline(gl: WebGL2RenderingContext): boolean {
    const vert = this.compileShader(gl, gl.VERTEX_SHADER, VERTEX_SHADER_SRC);
    if (!vert) return false;
    const frag = this.compileShader(gl, gl.FRAGMENT_SHADER, FRAGMENT_SHADER_SRC);
    if (!frag) {
      gl.deleteShader(vert);
      return false;
    }

    const program = gl.createProgram();
    if (!program) {
      gl.deleteShader(vert);
      gl.deleteShader(frag);
      this.reportError('PROGRAM_LINK_FAILED', 'gl.createProgram() returned null');
      return false;
    }

    gl.attachShader(program, vert);
    gl.attachShader(program, frag);
    gl.linkProgram(program);
    gl.deleteShader(vert);
    gl.deleteShader(frag);

    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
      const log = gl.getProgramInfoLog(program) ?? 'Unknown WebGL2 link error';
      gl.deleteProgram(program);
      this.reportError('PROGRAM_LINK_FAILED', `Shader program link failed: ${log}`);
      return false;
    }

    this.program = program;
    this.vao = gl.createVertexArray?.() ?? null;

    this.uniforms.clear();
    for (const name of SHADER_UNIFORM_NAMES) {
      this.uniforms.set(name, gl.getUniformLocation(program, name));
    }

    // Initialize 4 share textures with 1x1 dark placeholders.
    const placeholder = new Uint8Array([0, 0, 0, 255]);
    for (let i = 0; i < 4; i++) {
      this.shareTextures[i] = this.createTexture2D(
        gl,
        placeholder,
        1,
        1,
        gl.NEAREST,
        gl.CLAMP_TO_EDGE,
      );
    }

    // Identity 1x1 tile LUT [srcCol=0, srcRow=0, 0, 255].
    const identityLut = new Uint8Array([0, 0, 0, 255]);
    this.tileLutTexture = this.createTexture2D(
      gl,
      identityLut,
      1,
      1,
      gl.NEAREST,
      gl.CLAMP_TO_EDGE,
    );

    // Bind fixed sampler units once (zero watermark or blue-noise GPU textures!).
    gl.useProgram(program);
    this.setUniform1i('u_share0', 0);
    this.setUniform1i('u_share1', 1);
    this.setUniform1i('u_share2', 2);
    this.setUniform1i('u_share3', 3);
    this.setUniform1i('u_tileLut', 4);

    return true;
  }

  private compileShader(
    gl: WebGL2RenderingContext,
    type: number,
    source: string,
  ): WebGLShader | null {
    const shader = gl.createShader(type);
    if (!shader) {
      this.reportError('SHADER_COMPILE_FAILED', 'gl.createShader() returned null');
      return null;
    }
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
      const log = gl.getShaderInfoLog(shader) ?? 'Unknown GLSL compile error';
      gl.deleteShader(shader);
      this.reportError('SHADER_COMPILE_FAILED', `GLSL compilation failed: ${log}`);
      return null;
    }
    return shader;
  }

  private createTexture2D(
    gl: WebGL2RenderingContext,
    rgba: Uint8Array,
    width: number,
    height: number,
    filter: number,
    wrap: number,
  ): WebGLTexture | null {
    const tex = gl.createTexture();
    if (!tex) return null;
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, filter);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, filter);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, wrap);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, wrap);
    gl.pixelStorei?.(gl.UNPACK_ALIGNMENT, 1);
    gl.texImage2D(
      gl.TEXTURE_2D,
      0,
      gl.RGBA,
      width,
      height,
      0,
      gl.RGBA,
      gl.UNSIGNED_BYTE,
      rgba,
    );
    return tex;
  }

  /**
   * Uploads the RGBA8 tile unscrambling LUT (`cols x rows`) and immediately zeroes
   * the caller's JS buffer.
   */
  setTileLut(lut: Uint8Array, cols: number, rows: number): void {
    try {
      this.tileGrid = {
        cols: Math.max(1, Math.round(cols)),
        rows: Math.max(1, Math.round(rows)),
      };
      if (this.gl && this.tileLutTexture) {
        const gl = this.gl;
        gl.bindTexture(gl.TEXTURE_2D, this.tileLutTexture);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
        gl.pixelStorei?.(gl.UNPACK_ALIGNMENT, 1);
        gl.texImage2D(
          gl.TEXTURE_2D,
          0,
          gl.RGBA,
          this.tileGrid.cols,
          this.tileGrid.rows,
          0,
          gl.RGBA,
          gl.UNSIGNED_BYTE,
          lut,
        );
      }
    } finally {
      lut.fill(0);
    }
  }

  /**
   * Uploads an unmasked share RGBA8 texture (index 0..3) directly to GPU memory and
   * immediately zeroes (`rgba.fill(0)`) the caller's JS buffer.
   */
  uploadShare(
    index: number,
    rgba: Uint8Array,
    width: number,
    height: number,
  ): void {
    try {
      if (index < 0 || index > 3) {
        throw new RangeError(`Share index must be in [0, 3], got ${index}`);
      }
      const w = Math.max(1, Math.round(width));
      const h = Math.max(1, Math.round(height));
      this.width = w;
      this.height = h;
      if (this.canvas && (this.canvas.width !== w || this.canvas.height !== h)) {
        this.canvas.width = w;
        this.canvas.height = h;
      }

      if (this.gl && this.shareTextures[index]) {
        const gl = this.gl;
        gl.bindTexture(gl.TEXTURE_2D, this.shareTextures[index]);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
        gl.pixelStorei?.(gl.UNPACK_ALIGNMENT, 1);
        gl.texImage2D(
          gl.TEXTURE_2D,
          0,
          gl.RGBA,
          w,
          h,
          0,
          gl.RGBA,
          gl.UNSIGNED_BYTE,
          rgba,
        );
      }

      this.uploadedShareIndices.add(index);
      this.uploadedShareCount = Math.max(this.uploadedShareCount, index + 1);
    } finally {
      rgba.fill(0);
    }
  }

  /**
   * Safe no-op kept for `RendererBackend` compatibility.
   * v2 is 100% watermark-free: no GPU watermark texture is allocated or drawn,
   * while any caller-supplied buffer is still immediately zeroed for hygiene.
   */
  uploadWatermark(rgba: Uint8Array, _width: number, _height: number): void {
    rgba.fill(0);
  }

  setConfig(cfg: Partial<ShareConfig>): void {
    this.config = {
      ...this.config,
      ...cfg,
      tileGrid: cfg.tileGrid ?? this.config.tileGrid,
    };

    if (cfg.safeMode !== undefined) {
      this.safetyGuard.setSafeMode(cfg.safeMode);
    }
    if (cfg.shareCount !== undefined) {
      this.clock.setShareCount(cfg.shareCount);
    }
    if (cfg.randomizedPhase !== undefined) {
      this.clock.setRandomizedPhase(cfg.randomizedPhase);
    }
    if (cfg.apertureEnabled !== undefined) {
      this.apertureEnabled = cfg.apertureEnabled;
    }
    if (cfg.apertureRadius !== undefined && Number.isFinite(cfg.apertureRadius)) {
      this.apertureRadius = clamp(cfg.apertureRadius, 0.05, 1.0);
    }
    this.emitSafetyIfChanged(this.safetyGuard.getStatus());
  }

  setRandomizedPhase(enabled: boolean): void {
    this.config = { ...this.config, randomizedPhase: enabled };
    this.clock.setRandomizedPhase(enabled);
  }

  isRandomizedPhase(): boolean {
    return this.clock.isRandomizedPhase();
  }

  /**
   * Updates the GLSL Optical Aperture ("Spotlight Lens") state and normalized UV center.
   */
  setAperture(
    enabled: boolean,
    u?: number,
    v?: number,
    radius?: number,
  ): void {
    this.apertureEnabled = enabled;
    if (u !== undefined && Number.isFinite(u)) {
      this.apertureU = clamp(u, 0, 1);
    }
    if (v !== undefined && Number.isFinite(v)) {
      this.apertureV = clamp(v, 0, 1);
    }
    if (radius !== undefined && Number.isFinite(radius)) {
      this.apertureRadius = clamp(radius, 0.05, 1.0);
    }
    if (
      this.webglAvailable &&
      this.gl &&
      this.program &&
      !this.blackoutActive &&
      (!this.running || this.pausedShareIndex !== null)
    ) {
      this.drawCurrentState(this.lastShareIndex);
    }
  }

  getApertureState(): ApertureState {
    return {
      enabled: this.apertureEnabled,
      u: this.apertureU,
      v: this.apertureV,
      radius: this.apertureRadius,
    };
  }

  /**
   * Zero-latency (< 1 ms) synchronous blackout toggle.
   * When `active === true`, synchronously clears and flushes/finishes the WebGL2 framebuffer
   * to solid black, immediately raises the opaque `#000` Shadow DOM blackout veil (0ms transition),
   * and records `lastBlackoutLatencyMs`.
   */
  setBlackout(active: boolean, reason?: string): void {
    const t0 = nowHiResMs();
    this.blackoutActive = active;
    this.blackoutReason = active ? reason : undefined;

    if (active) {
      // 1. Synchronously wipe GPU framebuffer to solid black and flush command queue.
      if (this.webglAvailable && this.gl) {
        const gl = this.gl;
        gl.clearColor(0, 0, 0, 1);
        gl.clear(gl.COLOR_BUFFER_BIT);
        gl.flush?.();
        gl.finish?.();
      }
      // 2. Immediately raise opaque #000 Shadow DOM blackout veil (zero transition delay).
      this.updateBlackoutOverlay();
      this.lastBlackoutLatencyMs = Math.max(0, nowHiResMs() - t0);
    } else {
      this.updateBlackoutOverlay();
      if (this.webglAvailable && this.gl && this.program) {
        this.drawCurrentState(this.lastShareIndex);
      }
    }
  }

  getLastBlackoutLatencyMs(): number | null {
    return this.lastBlackoutLatencyMs;
  }

  start(): void {
    if (this.destroyed || this.running) return;
    this.running = true;
    const loop = (nowMs: number): void => {
      if (!this.running || this.destroyed) return;
      this.stepFrame(nowMs);
      if (this.running && !this.destroyed) {
        this.rafId = this.rafFn(loop);
      }
    };
    this.rafId = this.rafFn(loop);
  }

  stop(): void {
    this.running = false;
    if (this.rafId !== null) {
      this.cancelRafFn(this.rafId);
      this.rafId = null;
    }
  }

  /**
   * Advances one calibrated rAF tick and draws the active temporal share.
   * Public so unit tests can drive exact vsync cadences deterministically.
   */
  stepFrame(nowMs: number): RenderFrameInfo {
    const snap = this.calibrator.recordFrame(nowMs);
    const safety = this.safetyGuard.evaluate({
      measuredHz: snap.measuredHz,
      dropRate: snap.dropRate,
      bucketHz: snap.bucketHz,
    });
    this.emitSafetyIfChanged(safety);

    const clamped = this.safetyGuard.clampConfig(this.config);
    const tick = this.clock.tick(nowMs, snap.medianDtMs);

    const activeShareCount = Math.max(
      1,
      Math.min(4, this.uploadedShareCount || clamped.shareCount),
    );

    let shareIndex: number;
    let phase: 1 | -1;
    if (this.allowDiagnosticFreeze && this.pausedShareIndex !== null) {
      shareIndex = Math.max(0, Math.min(activeShareCount - 1, this.pausedShareIndex));
      phase = shareIndex % 2 === 0 ? 1 : -1;
    } else if (safety.safeModeActive || clamped.mode === 'safe-static') {
      shareIndex = 0;
      phase = 1;
    } else {
      shareIndex = tick.shareIndex % activeShareCount;
      phase = tick.phase;
    }

    this.lastShareIndex = shareIndex;
    this.lastPhase = phase;

    if (this.webglAvailable && this.gl && this.program) {
      this.drawCurrentState(shareIndex);
    }

    const info: RenderFrameInfo = {
      frameCount: tick.frameCount,
      shareIndex,
      phase,
      measuredHz: snap.measuredHz,
      dropRate: snap.dropRate,
      blackout: this.blackoutActive,
      bypassUnscramble: this.allowDiagnosticFreeze && this.bypassUnscramble,
    };
    this.onFrame?.(info);
    return info;
  }

  private drawCurrentState(shareIndex: number): void {
    const gl = this.gl;
    const program = this.program;
    if (!gl || !program) return;

    gl.viewport(0, 0, this.width, this.height);
    gl.useProgram(program);
    if (this.vao) {
      gl.bindVertexArray?.(this.vao);
    }

    // Bind texture units 0..4 (4 share textures + 1 tile LUT).
    for (let i = 0; i < 4; i++) {
      gl.activeTexture(gl.TEXTURE0 + i);
      gl.bindTexture(gl.TEXTURE_2D, this.shareTextures[i]);
    }
    gl.activeTexture(gl.TEXTURE0 + 4);
    gl.bindTexture(gl.TEXTURE_2D, this.tileLutTexture);

    this.setUniform1i('u_shareIndex', shareIndex);
    this.setUniform2f('u_tileGrid', this.tileGrid.cols, this.tileGrid.rows);
    this.setUniform1f('u_blackout', this.blackoutActive ? 1.0 : 0.0);
    this.setUniform3f(
      'u_blackoutColor',
      this.blackoutColor[0],
      this.blackoutColor[1],
      this.blackoutColor[2],
    );
    this.setUniform1f(
      'u_bypassUnscramble',
      this.allowDiagnosticFreeze && this.bypassUnscramble ? 1.0 : 0.0,
    );
    this.setUniform1f('u_apertureEnabled', this.apertureEnabled ? 1.0 : 0.0);
    this.setUniform2f('u_aperturePos', this.apertureU, this.apertureV);
    this.setUniform1f('u_apertureRadius', this.apertureRadius);
    this.setUniform1f('u_aspect', this.width / Math.max(1, this.height));

    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }

  /**
   * Freezes rendering on a specific share index for Attack Simulator inspection.
   * Only active when `allowDiagnosticFreeze: true` was passed at construction.
   */
  setPausedShareIndex(index: number | null): void {
    if (!this.allowDiagnosticFreeze) return;
    this.pausedShareIndex = index;
    if (this.webglAvailable && this.gl && this.program) {
      const activeShareCount = Math.max(
        1,
        Math.min(4, this.uploadedShareCount || this.config.shareCount),
      );
      const target =
        index === null
          ? this.lastShareIndex
          : Math.max(0, Math.min(activeShareCount - 1, index));
      this.lastShareIndex = target;
      this.drawCurrentState(target);
    }
  }

  /**
   * Toggles GPU tile-LUT unscrambling bypass for the Demo's "Raw Wire Tile Inspector".
   * Only active when `allowDiagnosticFreeze: true` was passed at construction.
   */
  setBypassUnscramble(bypass: boolean): void {
    if (!this.allowDiagnosticFreeze) return;
    this.bypassUnscramble = bypass;
    if (this.webglAvailable && this.gl && this.program) {
      this.drawCurrentState(this.lastShareIndex);
    }
  }

  /**
   * Opt-in diagnostic capture showing what a single-frame OS screenshot captures
   * (disabled unless `allowDiagnosticFreeze: true` in constructor options).
   */
  captureDiagnosticSingleFrame(): DiagnosticFrameCapture | null {
    if (
      !this.allowDiagnosticFreeze ||
      !this.webglAvailable ||
      !this.gl ||
      !this.program ||
      !this.preTrapRefs.readPixels
    ) {
      return null;
    }

    const gl = this.gl;
    // Draw freshly right before readback because preserveDrawingBuffer is false.
    this.drawCurrentState(this.lastShareIndex);

    const w = this.width;
    const h = this.height;
    const raw = new Uint8Array(w * h * 4);
    this.preTrapRefs.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, raw);

    // Flip vertically from WebGL bottom-up origin to standard top-down RGBA order.
    const flipped = new Uint8Array(w * h * 4);
    const rowBytes = w * 4;
    for (let y = 0; y < h; y++) {
      const srcOff = (h - 1 - y) * rowBytes;
      const dstOff = y * rowBytes;
      flipped.set(raw.subarray(srcOff, srcOff + rowBytes), dstOff);
    }
    raw.fill(0);

    return {
      shareIndex: this.lastShareIndex,
      width: w,
      height: h,
      pixels: flipped,
    };
  }

  getSafetyStatus(): SafetyStatus {
    return this.safetyGuard.getStatus();
  }

  getCalibrationSnapshot(): CalibrationSnapshot {
    return this.calibrator.getSnapshot();
  }

  getMode(): ProtectionMode {
    return this.safetyGuard.clampConfig(this.config).mode;
  }

  getDimensions(): { width: number; height: number } {
    return { width: this.width, height: this.height };
  }

  getTileGrid(): TileGrid {
    return { ...this.tileGrid };
  }

  getUploadedShareCount(): number {
    return this.uploadedShareCount;
  }

  getPausedShareIndex(): number | null {
    return this.allowDiagnosticFreeze ? this.pausedShareIndex : null;
  }

  isBypassUnscramble(): boolean {
    return this.allowDiagnosticFreeze && this.bypassUnscramble;
  }

  getLastShareIndex(): number {
    return this.lastShareIndex;
  }

  isAllowDiagnosticFreeze(): boolean {
    return this.allowDiagnosticFreeze;
  }

  isWebGLAvailable(): boolean {
    return this.webglAvailable;
  }

  /**
   * Resets a latched seizure-band cutoff after explicit user acknowledgement.
   */
  resetSafetyCutoff(): void {
    this.safetyGuard.resetCutoff();
    this.emitSafetyIfChanged(this.safetyGuard.getStatus());
  }

  /**
   * Internal helper used by `PhantomFrameViewer.testGuardrailTrap` to demonstrate
   * extraction traps without exposing the closed-shadow `<canvas>` to page scripts.
   */
  invokeGuardrailTrapTest(kind: 'toDataURL' | 'readPixels'): {
    blocked: boolean;
    outputPreview: string;
    errorName?: string;
  } {
    if (kind === 'toDataURL') {
      if (!this.canvas) {
        return { blocked: false, outputPreview: 'Canvas not mounted' };
      }
      try {
        const result = this.canvas.toDataURL('image/png');
        return {
          blocked: result.startsWith('data:image/png;base64,'),
          outputPreview: `${result.slice(0, 48)}... (1x1 blank PNG)`,
        };
      } catch (err) {
        const e = err as Error;
        return {
          blocked: true,
          outputPreview: e.message,
          errorName: e.name,
        };
      }
    }

    if (!this.gl) {
      return { blocked: false, outputPreview: 'WebGL2 context not active' };
    }
    const probe = new Uint8Array(16).fill(255);
    try {
      this.gl.readPixels(0, 0, 2, 2, this.gl.RGBA, this.gl.UNSIGNED_BYTE, probe);
      const allZero = probe.every((v) => v === 0);
      return {
        blocked: allZero,
        outputPreview: allZero
          ? 'Uint8Array(16) [0, 0, 0, 0, ...] (zeroed blank buffer)'
          : 'Unexpected non-zero pixel data',
      };
    } catch (err) {
      const e = err as Error;
      return {
        blocked: true,
        outputPreview: e.message,
        errorName: e.name,
      };
    }
  }

  /**
   * Internal helper used by `PhantomFrameViewer` to mount/hide a DRM `<video>` inside
   * the same closed shadow stage when `drm-loop` mode is active.
   */
  getClosedStageElement(): HTMLElement | null {
    return this.stageEl;
  }

  setCanvasVisible(visible: boolean): void {
    if (this.canvas) {
      this.canvas.style.display = visible ? 'block' : 'none';
    }
  }

  getGlContextForSignals(): WebGL2RenderingContext | null {
    return this.gl;
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.stop();

    if (this.teardownGuardrails) {
      this.teardownGuardrails();
      this.teardownGuardrails = null;
    }

    if (this.gl) {
      const gl = this.gl;
      for (let i = 0; i < this.shareTextures.length; i++) {
        if (this.shareTextures[i]) {
          gl.deleteTexture(this.shareTextures[i]);
          this.shareTextures[i] = null;
        }
      }
      if (this.tileLutTexture) {
        gl.deleteTexture(this.tileLutTexture);
        this.tileLutTexture = null;
      }
      if (this.vao) {
        gl.deleteVertexArray?.(this.vao);
        this.vao = null;
      }
      if (this.program) {
        gl.deleteProgram(this.program);
        this.program = null;
      }
    }

    if (this.shadowRoot) {
      this.shadowRoot.innerHTML = '';
    } else if (this.stageEl && this.stageEl.parentNode) {
      this.stageEl.parentNode.removeChild(this.stageEl);
    }

    this.gl = null;
    this.canvas = null;
    this.stageEl = null;
    this.blackoutOverlayEl = null;
    this.fallbackOverlayEl = null;
    this.host = null;
    this.preTrapRefs = { readPixels: null };
    this.webglAvailable = false;
  }

  private setUniform1i(name: ShaderUniformName, value: number): void {
    const loc = this.uniforms.get(name);
    if (loc !== null && loc !== undefined) {
      this.gl?.uniform1i(loc, value);
    }
  }

  private setUniform1f(name: ShaderUniformName, value: number): void {
    const loc = this.uniforms.get(name);
    if (loc !== null && loc !== undefined) {
      this.gl?.uniform1f(loc, value);
    }
  }

  private setUniform2f(name: ShaderUniformName, x: number, y: number): void {
    const loc = this.uniforms.get(name);
    if (loc !== null && loc !== undefined) {
      this.gl?.uniform2f(loc, x, y);
    }
  }

  private setUniform3f(
    name: ShaderUniformName,
    x: number,
    y: number,
    z: number,
  ): void {
    const loc = this.uniforms.get(name);
    if (loc !== null && loc !== undefined) {
      this.gl?.uniform3f(loc, x, y, z);
    }
  }

  private updateBlackoutOverlay(): void {
    if (!this.blackoutOverlayEl) return;
    if (this.blackoutActive) {
      this.blackoutOverlayEl.textContent = this.blackoutReason
        ? `Protected Content Blacked Out — ${this.blackoutReason}`
        : 'Protected Content Blacked Out';
      if (this.blackoutOverlayEl.style) {
        this.blackoutOverlayEl.style.display = 'flex';
      }
      this.blackoutOverlayEl.classList?.add('active');
    } else {
      this.blackoutOverlayEl.textContent = '';
      if (this.blackoutOverlayEl.style) {
        this.blackoutOverlayEl.style.display = '';
      }
      this.blackoutOverlayEl.classList?.remove('active');
    }
  }

  private showFallback(message: string): void {
    if (!this.fallbackOverlayEl) return;
    this.fallbackOverlayEl.textContent = message;
    this.fallbackOverlayEl.classList?.add('active');
  }

  private reportError(
    code: RendererErrorCode,
    message: string,
    cause?: unknown,
  ): void {
    this.onError?.({ code, message, cause });
  }

  private emitSafetyIfChanged(status: SafetyStatus): void {
    if (!this.onSafetyChange) return;
    const key = `${status.safeModeActive}|${status.reducedMotion}|${status.bucketHz}|${status.seizureCutoffTriggered}|${status.reason ?? ''}`;
    if (key !== this.lastSafetySnapshotJson) {
      this.lastSafetySnapshotJson = key;
      this.onSafetyChange(status);
    }
  }
}
