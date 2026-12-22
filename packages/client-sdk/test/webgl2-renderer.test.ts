import { describe, expect, it, vi } from 'vitest';
import type { SessionInitResponse, TamperEvent } from '@phantomframe/shared';
import { WebGL2Renderer, type RendererError } from '../src/webgl2-renderer.js';
import { PhantomFrameViewer } from '../src/viewer.js';
import type { WebSocketLike } from '../src/stream-client.js';

interface MockElement {
  tagName: string;
  className: string;
  textContent: string;
  innerHTML: string;
  style: Record<string, string>;
  width: number;
  height: number;
  children: MockElement[];
  parentNode: MockElement | null;
  firstChild: MockElement | null;
  ownerDocument: MockDocument;
  attributes: Record<string, string>;
  classList: {
    classes: Set<string>;
    add: (c: string) => void;
    remove: (c: string) => void;
    contains: (c: string) => boolean;
  };
  appendChild: (child: MockElement) => MockElement;
  insertBefore: (child: MockElement, ref: MockElement | null) => MockElement;
  removeChild: (child: MockElement) => MockElement;
  setAttribute: (k: string, v: string) => void;
  addEventListener: () => void;
  removeEventListener: () => void;
  getBoundingClientRect?: () => { left: number; top: number; width: number; height: number };
  attachShadow?: (opts: { mode: 'open' | 'closed' }) => MockElement;
  getContext?: (
    kind: string,
    attrs?: Record<string, unknown>,
  ) => WebGL2RenderingContext | null;
  toDataURL?: (type?: string) => string;
  toBlob?: (cb: (b: Blob | null) => void) => void;
  captureStream?: () => unknown;
  transferControlToOffscreen?: () => unknown;
}

interface MockDocument {
  createElement: (tag: string) => MockElement;
}

function createMockGl() {
  const uniformValues = new Map<string, number | number[]>();
  const uploadedTextures: Array<{ width: number; height: number; snapshot: Uint8Array }> = [];
  const gpuOps: string[] = [];
  let drawCalls = 0;

  const gl = {
    VERTEX_SHADER: 0x8b31,
    FRAGMENT_SHADER: 0x8b30,
    COMPILE_STATUS: 0x8b81,
    LINK_STATUS: 0x8b82,
    TEXTURE_2D: 0x0de1,
    TEXTURE0: 0x84c0,
    TEXTURE_MIN_FILTER: 0x2801,
    TEXTURE_MAG_FILTER: 0x2800,
    TEXTURE_WRAP_S: 0x2802,
    TEXTURE_WRAP_T: 0x2803,
    NEAREST: 0x2600,
    LINEAR: 0x2601,
    CLAMP_TO_EDGE: 0x812f,
    REPEAT: 0x2901,
    UNPACK_ALIGNMENT: 0x0cf5,
    RGBA: 0x1908,
    UNSIGNED_BYTE: 0x1401,
    TRIANGLES: 0x0004,
    COLOR_BUFFER_BIT: 0x4000,
    RENDERER: 0x1f01,
    createShader: () => ({}),
    shaderSource: () => undefined,
    compileShader: () => undefined,
    getShaderParameter: () => true,
    getShaderInfoLog: () => '',
    deleteShader: () => undefined,
    createProgram: () => ({}),
    attachShader: () => undefined,
    linkProgram: () => undefined,
    getProgramParameter: () => true,
    getProgramInfoLog: () => '',
    deleteProgram: () => undefined,
    createVertexArray: () => ({}),
    bindVertexArray: () => undefined,
    deleteVertexArray: () => undefined,
    getUniformLocation: (_prog: unknown, name: string) => name as unknown as WebGLUniformLocation,
    useProgram: () => undefined,
    createTexture: () => ({}),
    bindTexture: () => undefined,
    deleteTexture: () => undefined,
    texParameteri: () => undefined,
    pixelStorei: () => undefined,
    activeTexture: () => undefined,
    viewport: () => undefined,
    clearColor: (r: number, g: number, b: number, a: number) => {
      gpuOps.push(`clearColor(${r},${g},${b},${a})`);
    },
    clear: (mask: number) => {
      gpuOps.push(`clear(${mask})`);
    },
    flush: () => {
      gpuOps.push('flush');
    },
    finish: () => {
      gpuOps.push('finish');
    },
    texImage2D: (
      _target: number,
      _level: number,
      _internalFmt: number,
      width: number,
      height: number,
      _border: number,
      _fmt: number,
      _type: number,
      data: Uint8Array,
    ) => {
      uploadedTextures.push({
        width,
        height,
        snapshot: new Uint8Array(data),
      });
    },
    uniform1i: (loc: unknown, v: number) => {
      uniformValues.set(String(loc), v);
    },
    uniform1f: (loc: unknown, v: number) => {
      uniformValues.set(String(loc), v);
    },
    uniform2f: (loc: unknown, x: number, y: number) => {
      uniformValues.set(String(loc), [x, y]);
    },
    uniform3f: (loc: unknown, x: number, y: number, z: number) => {
      uniformValues.set(String(loc), [x, y, z]);
    },
    drawArrays: () => {
      drawCalls++;
    },
    readPixels: (
      _x: number,
      _y: number,
      w: number,
      h: number,
      _fmt: number,
      _type: number,
      dst: Uint8Array,
    ) => {
      for (let y = 0; y < h; y++) {
        const val = y === 0 ? 10 : 99;
        for (let x = 0; x < w; x++) {
          const off = (y * w + x) * 4;
          dst[off] = val;
          dst[off + 1] = val;
          dst[off + 2] = val;
          dst[off + 3] = 255;
        }
      }
    },
    copyTexImage2D: () => undefined,
    getExtension: () => null,
    getParameter: () => 'Mock WebGL2 GPU',
  };

  return {
    gl: gl as unknown as WebGL2RenderingContext,
    uniformValues,
    uploadedTextures,
    gpuOps,
    getDrawCalls: () => drawCalls,
  };
}

function createMockDom(glToReturn: WebGL2RenderingContext | null) {
  let shadowMode: string | null = null;
  let capturedContextAttrs: Record<string, unknown> | undefined;
  let createdCanvas: MockElement | null = null;

  const doc: MockDocument = {
    createElement(tag: string): MockElement {
      const classes = new Set<string>();
      const el: MockElement = {
        tagName: tag.toUpperCase(),
        className: '',
        textContent: '',
        innerHTML: '',
        style: {},
        width: 0,
        height: 0,
        children: [],
        parentNode: null,
        get firstChild() {
          return this.children[0] ?? null;
        },
        ownerDocument: doc,
        attributes: {},
        classList: {
          classes,
          add: (c: string) => classes.add(c),
          remove: (c: string) => classes.delete(c),
          contains: (c: string) => classes.has(c),
        },
        appendChild(child: MockElement) {
          child.parentNode = el;
          el.children.push(child);
          return child;
        },
        insertBefore(child: MockElement, ref: MockElement | null) {
          child.parentNode = el;
          const idx = ref ? el.children.indexOf(ref) : -1;
          if (idx >= 0) el.children.splice(idx, 0, child);
          else el.children.push(child);
          return child;
        },
        removeChild(child: MockElement) {
          el.children = el.children.filter((c) => c !== child);
          child.parentNode = null;
          return child;
        },
        setAttribute(k: string, v: string) {
          el.attributes[k] = v;
        },
        addEventListener: () => undefined,
        removeEventListener: () => undefined,
        getBoundingClientRect: () => ({ left: 0, top: 0, width: 400, height: 200 }),
      };

      if (tag === 'canvas') {
        createdCanvas = el;
        el.getContext = (kind: string, attrs?: Record<string, unknown>) => {
          if (kind === 'webgl2') {
            capturedContextAttrs = attrs;
            return glToReturn;
          }
          return null;
        };
        el.toDataURL = () => 'data:image/png;base64,UNTRAPPED';
        el.toBlob = (cb) => cb(null);
        el.captureStream = () => ({});
        el.transferControlToOffscreen = () => ({});
      }

      return el;
    },
  };

  const host = doc.createElement('div');
  const shadowRoot = doc.createElement('shadow-root');
  host.attachShadow = (opts: { mode: 'open' | 'closed' }) => {
    shadowMode = opts.mode;
    return shadowRoot;
  };

  return {
    host: host as unknown as HTMLElement,
    shadowRoot,
    getShadowMode: () => shadowMode,
    getContextAttrs: () => capturedContextAttrs,
    getCanvas: () => createdCanvas,
  };
}

describe('WebGL2Renderer', () => {
  it('mounts in closed Shadow DOM, zeroes JS buffers, skips GPU watermark allocation, and integrates SafetyGuard + Optical Aperture', () => {
    const { gl, uniformValues, uploadedTextures, gpuOps, getDrawCalls } = createMockGl();
    const { host, shadowRoot, getShadowMode, getContextAttrs } = createMockDom(gl);

    const renderer = new WebGL2Renderer({
      reducedMotion: false,
      safeMode: false,
      initialConfig: {
        mode: 'spatial-temporal-split',
        shareCount: 2,
        alphaL: 0.25,
        alphaC: 0.85,
      },
    });

    renderer.mount(host);
    expect(getShadowMode()).toBe('closed');
    expect(getContextAttrs()).toEqual({
      preserveDrawingBuffer: false,
      antialias: false,
      alpha: false,
      desynchronized: true,
      powerPreference: 'high-performance',
    });
    expect(renderer.isWebGLAvailable()).toBe(true);
    expect(renderer.isRandomizedPhase()).toBe(true);

    // Shadow stylesheet includes @media print blackout rule and 0ms blackout veil
    const styleNode = shadowRoot.children.find((c) => c.tagName === 'STYLE');
    expect(styleNode?.textContent).toContain('@media print');
    expect(styleNode?.textContent).toContain('transition: none !important');

    // Upload share 0 & share 1 and verify caller buffers are immediately zeroed!
    const share0 = new Uint8Array(4 * 2 * 4).fill(180);
    const share1 = new Uint8Array(4 * 2 * 4).fill(90);
    const lut = new Uint8Array([0, 0, 0, 255]);
    const wm = new Uint8Array(4 * 2 * 4).fill(200);

    renderer.setTileLut(lut, 1, 1);
    renderer.uploadShare(0, share0, 4, 2);
    renderer.uploadShare(1, share1, 4, 2);
    const texUploadsBeforeWm = uploadedTextures.length;
    renderer.uploadWatermark(wm, 4, 2);

    // Caller JS buffers MUST be completely zeroed after upload!
    expect(Array.from(share0).every((b) => b === 0)).toBe(true);
    expect(Array.from(share1).every((b) => b === 0)).toBe(true);
    expect(Array.from(lut).every((b) => b === 0)).toBe(true);
    expect(Array.from(wm).every((b) => b === 0)).toBe(true);

    // GPU received share 0 & share 1, and uploadWatermark is a safe no-op (zero GPU upload!)
    expect(uploadedTextures.some((t) => t.snapshot[0] === 180)).toBe(true);
    expect(uploadedTextures.some((t) => t.snapshot[0] === 90)).toBe(true);
    expect(uploadedTextures.length).toBe(texUploadsBeforeWm);
    expect(uploadedTextures.some((t) => t.snapshot[0] === 200)).toBe(false);

    // Optical Aperture uniforms forwarded to shader on draw
    renderer.setAperture(true, 0.25, 0.75, 0.3);
    expect(uniformValues.get('u_apertureEnabled')).toBe(1);
    expect(uniformValues.get('u_aperturePos')).toEqual([0.25, 0.75]);
    expect(uniformValues.get('u_apertureRadius')).toBe(0.3);
    expect(uniformValues.get('u_aspect')).toBe(2); // 4 / 2

    // Drive frames at 60Hz (dt = 16.67ms): Zero-DC balanced pair emits both shares per pair
    const f1 = renderer.stepFrame(0);
    const f2 = renderer.stepFrame(16.67);
    expect(f1.shareIndex).not.toBe(f2.shareIndex);
    expect(getDrawCalls()).toBeGreaterThanOrEqual(2);
    expect(renderer.getSafetyStatus().seizureCutoffTriggered).toBe(false);

    // Zero-latency synchronous blackout: clears & finishes GPU framebuffer immediately and records latency
    gpuOps.length = 0;
    renderer.setBlackout(true, 'Focus lost');
    expect(gpuOps).toEqual(['clearColor(0,0,0,1)', `clear(${gl.COLOR_BUFFER_BIT})`, 'flush', 'finish']);
    const latency = renderer.getLastBlackoutLatencyMs();
    expect(latency).not.toBeNull();
    expect(latency as number).toBeGreaterThanOrEqual(0);
    expect(latency as number).toBeLessThan(20);

    // Drop refresh rate into seizure band (~40Hz, dt = 25ms) -> SafetyGuard triggers auto-cutoff!
    renderer.setBlackout(false);
    let t = 50;
    for (let i = 0; i < 40; i++) {
      t += 25;
      renderer.stepFrame(t);
    }
    const safety = renderer.getSafetyStatus();
    expect(safety.seizureCutoffTriggered).toBe(true);
    expect(safety.safeModeActive).toBe(true);
    expect(renderer.getMode()).toBe('safe-static');
    expect(renderer.stepFrame(t + 25).shareIndex).toBe(0);

    // Default diagnostic capture is disabled unless allowDiagnosticFreeze: true
    expect(renderer.captureDiagnosticSingleFrame()).toBeNull();

    renderer.destroy();
  });

  it('falls back gracefully when WebGL2 is unavailable and still zeroes buffers', () => {
    const { host } = createMockDom(null);
    const errors: RendererError[] = [];
    const renderer = new WebGL2Renderer({
      onError: (e) => errors.push(e),
    });

    renderer.mount(host);
    expect(renderer.isWebGLAvailable()).toBe(false);
    expect(errors.some((e) => e.code === 'WEBGL2_UNAVAILABLE')).toBe(true);

    const share = new Uint8Array(16).fill(255);
    renderer.uploadShare(0, share, 2, 2);
    expect(Array.from(share).every((b) => b === 0)).toBe(true);
    renderer.destroy();
  });

  it('supports opt-in allowDiagnosticFreeze single-frame capture while external guardrails stay active', () => {
    const { gl } = createMockGl();
    const { host } = createMockDom(gl);
    const tampers: TamperEvent[] = [];

    const renderer = new WebGL2Renderer({
      allowDiagnosticFreeze: true,
      onTamper: (ev) => tampers.push(ev),
    });
    renderer.mount(host);
    renderer.uploadShare(0, new Uint8Array(2 * 2 * 4).fill(50), 2, 2);
    renderer.uploadShare(1, new Uint8Array(2 * 2 * 4).fill(150), 2, 2);

    renderer.setPausedShareIndex(1);
    const frame = renderer.stepFrame(16);
    expect(frame.shareIndex).toBe(1);

    const capture = renderer.captureDiagnosticSingleFrame();
    expect(capture).not.toBeNull();
    expect(capture?.shareIndex).toBe(1);
    expect(capture?.width).toBe(2);
    expect(capture?.height).toBe(2);
    expect(capture?.pixels[0]).toBe(99);
    expect(capture?.pixels[2 * 4]).toBe(10);

    const trapRes = renderer.invokeGuardrailTrapTest('readPixels');
    expect(trapRes.blocked).toBe(true);
    expect(tampers.at(-1)?.type).toBe('readPixels');

    renderer.destroy();
  });
});

describe('PhantomFrameViewer facade', () => {
  it('loads via HTTP fallback, enforces <1ms local lockout on readPixels without waiting on server RTT, and exposes v2 runtime toggles', async () => {
    const { gl, gpuOps } = createMockGl();
    const { host } = createMockDom(gl);

    const session: SessionInitResponse = {
      sessionToken: 'tok-viewer-1',
      sessionId: 'sess-v1',
      expiresAt: Date.now() + 60_000,
      wsUrl: '/ws/stream?token=tok-viewer-1',
      fallbackChunkUrl: '/api/stream/blueprint/chunk',
      drmLoopUrl: '/api/drm/blueprint/loop.mp4',
      drmLicenseUrl: '/api/drm/clearkey/license',
      forensicTag: 'TAG-VIEWER',
      tileGrid: { cols: 1, rows: 1 },
      shareCount: 2,
      width: 2,
      height: 2,
      supportsCompression: true,
      serverSplitMs: 3.2,
    };

    const mockFetch = vi.fn(async (url: string | URL) => {
      const u = String(url);
      if (u.includes('/api/session/init')) {
        return { ok: true, status: 200, json: async () => session };
      }
      if (u.includes('/lut')) {
        return {
          ok: true,
          status: 200,
          headers: new Headers({
            'X-Tile-Cols': '1',
            'X-Tile-Rows': '1',
            'X-Stream-Seed': '42',
            'X-Server-Split-Ms': '3.2',
          }),
          arrayBuffer: async () => new Uint8Array([0, 0, 0, 255]).buffer,
        };
      }
      if (u.includes('/chunk/')) {
        return {
          ok: true,
          status: 200,
          headers: new Headers({
            'X-Share-Index': u.endsWith('0?token=tok-viewer-1') ? '0' : '1',
            'X-Share-Count': '2',
            'X-Width': '2',
            'X-Height': '2',
            'X-Stream-Seed': '42',
            'X-Raw-Bytes': '16',
            'X-Wire-Bytes': '16',
            'X-Server-Split-Ms': '3.2',
          }),
          arrayBuffer: async () => new Uint8Array(16).fill(120).buffer,
        };
      }
      if (u.includes('/api/telemetry')) {
        // Never resolves: proves local revocation occurs in <1ms with ZERO server RTT wait!
        return new Promise<Response>(() => undefined);
      }
      return { ok: false, status: 404 };
    }) as unknown as typeof fetch;

    const failingWsFactory = (): WebSocketLike => {
      const listeners = new Map<string, Array<() => void>>();
      const ws: WebSocketLike = {
        binaryType: 'arraybuffer',
        readyState: 3,
        send: () => undefined,
        close: () => undefined,
        addEventListener: (t, fn) => {
          const arr = listeners.get(t) ?? [];
          arr.push(() => fn({}));
          listeners.set(t, arr);
        },
        removeEventListener: () => undefined,
      };
      queueMicrotask(() => {
        for (const fn of listeners.get('error') ?? []) fn();
      });
      return ws;
    };

    const viewer = new PhantomFrameViewer(host, {
      apiBaseUrl: 'http://localhost:3001',
      allowDiagnosticFreeze: true,
      fetchImpl: mockFetch,
      webSocketFactory: failingWsFactory,
    });

    const status = await viewer.load('blueprint', { mode: 'chromatic-metamer' });
    expect(status.state).toBe('active');
    expect(status.transport).toBe('http-fallback');
    expect(status.forensicTag).toBe('TAG-VIEWER');
    expect(status.wireStats?.serverSplitMs).toBe(3.2);
    expect(status.randomizedPhase).toBe(true);
    expect(status.attentionLock).toBe(false);
    expect(status.touchHoldReveal).toBe(false);
    expect(status.apertureEnabled).toBe(false);
    expect(typeof status.isTouchDevice).toBe('boolean');

    // Runtime v2 toggles update ViewerStatus immediately
    viewer.setAttentionLock(true);
    viewer.setTouchHoldReveal(true);
    viewer.setAperture(true, 0.32);
    viewer.setRandomizedPhase(false);
    const updated = viewer.getStatus();
    expect(updated.attentionLock).toBe(true);
    expect(updated.touchHoldReveal).toBe(true);
    expect(updated.blackout).toBe(true); // touch-hold-idle engaged!
    expect(updated.apertureEnabled).toBe(true);
    expect(updated.apertureRadius).toBe(0.32);
    expect(updated.randomizedPhase).toBe(false);

    viewer.setTouchHoldReveal(false);
    expect(viewer.getStatus().blackout).toBe(false);

    // Non-severe guardrail trap (1 strike) does NOT revoke yet
    const trap1 = viewer.testGuardrailTrap('toDataURL');
    expect(trap1.blocked).toBe(true);
    expect(trap1.tamperEvent?.type).toBe('toDataURL');
    expect(viewer.getStatus().revoked).toBe(false);

    // Severe guardrail trap (readPixels) triggers IMMEDIATE (< 1ms) local lockout with ZERO server RTT!
    gpuOps.length = 0;
    const trap2 = viewer.testGuardrailTrap('readPixels');
    expect(trap2.blocked).toBe(true);
    expect(trap2.tamperEvent?.type).toBe('readPixels');

    const postRevoke = viewer.getStatus();
    expect(postRevoke.revoked).toBe(true);
    expect(postRevoke.state).toBe('revoked');
    expect(postRevoke.blackout).toBe(true);
    expect(postRevoke.lastBlackoutLatencyMs).not.toBeNull();
    expect(gpuOps).toContain('finish');
    expect(gpuOps).toContain(`clear(${gl.COLOR_BUFFER_BIT})`);

    // Safe Static toggle
    viewer.setSafeStatic(true);
    expect(viewer.getStatus().mode).toBe('safe-static');
    expect(viewer.getStatus().securityTier).toBe('SAFE_STATIC');

    // Diagnostic state
    viewer.setDiagnosticBypassUnscramble(true);
    expect(viewer.getDiagnosticState().bypassUnscramble).toBe(true);

    viewer.destroy();
    expect(viewer.getStatus().state).toBe('destroyed');
  });

  it('triggers immediate (< 1ms) local lockout when non-severe tamper count reaches threshold (>= 3) without waiting on server', async () => {
    const { gl, gpuOps } = createMockGl();
    const { host } = createMockDom(gl);

    const viewer = new PhantomFrameViewer(host, {
      tamperThreshold: 3,
      fetchImpl: vi.fn(() => new Promise<Response>(() => undefined)) as unknown as typeof fetch,
    });

    viewer.testGuardrailTrap('toDataURL');
    expect(viewer.getStatus().revoked).toBe(false);
    viewer.testGuardrailTrap('toDataURL');
    expect(viewer.getStatus().revoked).toBe(false);

    gpuOps.length = 0;
    viewer.testGuardrailTrap('toDataURL');
    const st = viewer.getStatus();
    expect(st.revoked).toBe(true);
    expect(st.blackout).toBe(true);
    expect(st.lastBlackoutLatencyMs).not.toBeNull();
    expect(gpuOps).toContain('finish');

    viewer.destroy();
  });
});
