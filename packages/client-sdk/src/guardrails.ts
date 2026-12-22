import type { TamperEvent, TamperEventType } from '@phantomframe/shared';

/**
 * Valid 1x1 opaque black PNG data URL returned when `canvas.toDataURL` is trapped.
 */
export const BLANK_PNG_DATA_URL =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNgYGAAAAAEAAH2FzhVAAAAAElFTkSuQmCC';

/**
 * Private pre-trap handles captured before `installCanvasGuardrails` locks down
 * the canvas and WebGL2 context instances. Used exclusively by opt-in diagnostic
 * inspection when `allowDiagnosticFreeze: true`.
 */
export interface PreTrapCanvasRefs {
  readPixels: WebGL2RenderingContext['readPixels'] | null;
}

export function capturePreTrapCanvasRefs(
  gl: WebGL2RenderingContext | null,
): PreTrapCanvasRefs {
  return {
    readPixels:
      gl && typeof gl.readPixels === 'function' ? gl.readPixels.bind(gl) : null,
  };
}

/**
 * Constructs a `SecurityError` (preferring `DOMException` when available in browsers).
 */
export function createSecurityError(message: string): Error {
  if (typeof DOMException === 'function') {
    try {
      return new DOMException(message, 'SecurityError');
    } catch {
      // Fall through to plain Error
    }
  }
  const err = new Error(message);
  err.name = 'SecurityError';
  return err;
}

function zeroBufferView(dst: unknown): boolean {
  if (dst && ArrayBuffer.isView(dst)) {
    new Uint8Array(dst.buffer, dst.byteOffset, dst.byteLength).fill(0);
    return true;
  }
  return false;
}

function defineLockedMethod(
  target: object,
  key: string,
  fn: (...args: unknown[]) => unknown,
): void {
  Object.defineProperty(target, key, {
    value: fn,
    writable: false,
    configurable: false,
    enumerable: false,
  });
}

/**
 * Installs non-configurable extraction traps on a specific `<canvas>` instance
 * (`toDataURL`, `toBlob`, `captureStream`, `transferControlToOffscreen`) and
 * `WebGL2RenderingContext` instance (`readPixels`, `copyTexImage2D`).
 *
 * - Never mutates global prototypes (`HTMLCanvasElement.prototype`, etc.) so other
 *   canvases on the page remain unaffected.
 * - Trapped calls return blank/black data or throw `SecurityError` and emit a
 *   structured `TamperEvent` via `onTamper`.
 * - Returns a clean teardown function that disarms telemetry & restores pass-through
 *   behavior for cleanup on destroy.
 */
export function installCanvasGuardrails(
  canvas: HTMLCanvasElement,
  gl: WebGL2RenderingContext | null,
  onTamper: (ev: TamperEvent) => void,
): () => void {
  let active = true;
  let listener: ((ev: TamperEvent) => void) | null = onTamper;

  const emit = (type: TamperEventType, detail: string): void => {
    if (!active || !listener) return;
    listener({
      type,
      timestamp: Date.now(),
      detail,
    });
  };

  // Preserve original bound methods for clean teardown delegation.
  const origToDataURL =
    typeof canvas.toDataURL === 'function' ? canvas.toDataURL.bind(canvas) : null;
  const origToBlob =
    typeof canvas.toBlob === 'function' ? canvas.toBlob.bind(canvas) : null;
  const canvasAny = canvas as unknown as Record<string, unknown>;
  const origCaptureStream =
    typeof canvasAny.captureStream === 'function'
      ? (canvasAny.captureStream as (...a: unknown[]) => unknown).bind(canvas)
      : null;
  const origTransferControl =
    typeof canvasAny.transferControlToOffscreen === 'function'
      ? (canvasAny.transferControlToOffscreen as (...a: unknown[]) => unknown).bind(canvas)
      : null;

  defineLockedMethod(canvas, 'toDataURL', (...args: unknown[]) => {
    if (!active && origToDataURL) {
      return origToDataURL(
        args[0] as string | undefined,
        args[1] as number | undefined,
      );
    }
    const mime = typeof args[0] === 'string' ? args[0] : 'image/png';
    emit('toDataURL', `Blocked canvas.toDataURL(${mime})`);
    return BLANK_PNG_DATA_URL;
  });

  defineLockedMethod(canvas, 'toBlob', (...args: unknown[]) => {
    if (!active && origToBlob) {
      return origToBlob(
        args[0] as BlobCallback,
        args[1] as string | undefined,
        args[2] as number | undefined,
      );
    }
    const cb = args[0];
    const mime = typeof args[1] === 'string' ? args[1] : 'image/png';
    emit('toBlob', `Blocked canvas.toBlob(${mime})`);
    if (typeof cb === 'function') {
      cb(null);
    }
    return undefined;
  });

  defineLockedMethod(canvas, 'captureStream', (...args: unknown[]) => {
    if (!active && origCaptureStream) {
      return origCaptureStream(...args);
    }
    emit('captureStream', 'Blocked canvas.captureStream()');
    throw createSecurityError('PhantomFrame blocked canvas.captureStream()');
  });

  defineLockedMethod(canvas, 'transferControlToOffscreen', (...args: unknown[]) => {
    if (!active && origTransferControl) {
      return origTransferControl(...args);
    }
    emit('captureStream', 'Blocked canvas.transferControlToOffscreen()');
    throw createSecurityError(
      'PhantomFrame blocked canvas.transferControlToOffscreen()',
    );
  });

  if (gl) {
    const origReadPixels =
      typeof gl.readPixels === 'function' ? gl.readPixels.bind(gl) : null;
    const origCopyTexImage2D =
      typeof gl.copyTexImage2D === 'function' ? gl.copyTexImage2D.bind(gl) : null;

    defineLockedMethod(gl, 'readPixels', (...args: unknown[]) => {
      if (!active && origReadPixels) {
        return origReadPixels(
          ...(args as Parameters<WebGL2RenderingContext['readPixels']>),
        );
      }
      const w = typeof args[2] === 'number' ? args[2] : 0;
      const h = typeof args[3] === 'number' ? args[3] : 0;
      emit('readPixels', `Blocked gl.readPixels(${w}x${h})`);
      const dst = args[6];
      if (zeroBufferView(dst)) {
        return undefined;
      }
      throw createSecurityError('PhantomFrame blocked gl.readPixels()');
    });

    defineLockedMethod(gl, 'copyTexImage2D', (...args: unknown[]) => {
      if (!active && origCopyTexImage2D) {
        return origCopyTexImage2D(
          ...(args as Parameters<WebGL2RenderingContext['copyTexImage2D']>),
        );
      }
      emit('readPixels', 'Blocked gl.copyTexImage2D()');
      throw createSecurityError('PhantomFrame blocked gl.copyTexImage2D()');
    });
  }

  return () => {
    active = false;
    listener = null;
  };
}
