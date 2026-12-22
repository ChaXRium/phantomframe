import { describe, expect, it, vi } from 'vitest';
import type { TamperEvent } from '@phantomframe/shared';
import {
  BLANK_PNG_DATA_URL,
  capturePreTrapCanvasRefs,
  installCanvasGuardrails,
} from '../src/guardrails.js';

function createMockCanvasAndGl() {
  const realToDataURL = vi.fn(() => 'data:image/png;base64,REAL_PIXELS');
  const realToBlob = vi.fn((cb: (b: Blob | null) => void) =>
    cb({ size: 123 } as Blob),
  );
  const realCaptureStream = vi.fn(() => ({ id: 'stream-1' }));
  const realTransferControl = vi.fn(() => ({ id: 'offscreen-1' }));

  const canvas = {
    toDataURL: realToDataURL,
    toBlob: realToBlob,
    captureStream: realCaptureStream,
    transferControlToOffscreen: realTransferControl,
  } as unknown as HTMLCanvasElement;

  const realReadPixels = vi.fn(
    (
      _x: number,
      _y: number,
      _w: number,
      _h: number,
      _fmt: number,
      _type: number,
      dst: Uint8Array,
    ) => {
      dst.fill(42);
    },
  );
  const realCopyTexImage2D = vi.fn();

  const gl = {
    RGBA: 0x1908,
    UNSIGNED_BYTE: 0x1401,
    readPixels: realReadPixels,
    copyTexImage2D: realCopyTexImage2D,
  } as unknown as WebGL2RenderingContext;

  return {
    canvas,
    gl,
    realToDataURL,
    realToBlob,
    realCaptureStream,
    realReadPixels,
    realCopyTexImage2D,
  };
}

describe('installCanvasGuardrails', () => {
  it('blocks toDataURL, toBlob, captureStream, transferControlToOffscreen, readPixels, and copyTexImage2D with TamperEvents', () => {
    const { canvas, gl, realToDataURL, realReadPixels } = createMockCanvasAndGl();
    const events: TamperEvent[] = [];

    // Capture pre-trap reference privately before locking down the instance.
    const preTrap = capturePreTrapCanvasRefs(gl);

    const teardown = installCanvasGuardrails(canvas, gl, (ev) => events.push(ev));

    // Properties must be non-configurable to prevent runtime deletion/redefinition.
    expect(Object.getOwnPropertyDescriptor(canvas, 'toDataURL')?.configurable).toBe(false);
    expect(Object.getOwnPropertyDescriptor(canvas, 'toBlob')?.configurable).toBe(false);
    expect(Object.getOwnPropertyDescriptor(canvas, 'captureStream')?.configurable).toBe(false);
    expect(Object.getOwnPropertyDescriptor(gl, 'readPixels')?.configurable).toBe(false);
    expect(() =>
      Object.defineProperty(canvas, 'toDataURL', { value: () => 'hacked' }),
    ).toThrow(TypeError);

    // 1. toDataURL -> blank PNG + TamperEvent
    const dataUrl = canvas.toDataURL('image/png');
    expect(dataUrl).toBe(BLANK_PNG_DATA_URL);
    expect(realToDataURL).not.toHaveBeenCalled();

    // 2. toBlob -> null + TamperEvent
    let receivedBlob: Blob | null | undefined = undefined;
    canvas.toBlob((b) => {
      receivedBlob = b;
    }, 'image/png');
    expect(receivedBlob).toBeNull();

    // 3. captureStream -> throws SecurityError + TamperEvent
    expect(() =>
      (canvas as unknown as { captureStream: () => unknown }).captureStream(),
    ).toThrow(/PhantomFrame blocked canvas\.captureStream/);

    // 4. transferControlToOffscreen -> throws SecurityError + TamperEvent
    expect(() => canvas.transferControlToOffscreen()).toThrow(
      /PhantomFrame blocked canvas\.transferControlToOffscreen/,
    );

    // 5. gl.readPixels -> zeroes destination buffer + TamperEvent
    const buf = new Uint8Array(16).fill(255);
    gl.readPixels(0, 0, 2, 2, gl.RGBA, gl.UNSIGNED_BYTE, buf);
    expect(Array.from(buf).every((v) => v === 0)).toBe(true);
    expect(realReadPixels).not.toHaveBeenCalled();

    // 6. gl.copyTexImage2D -> throws SecurityError + TamperEvent
    expect(() => gl.copyTexImage2D(0, 0, 0, 0, 0, 2, 2, 0)).toThrow(
      /PhantomFrame blocked gl\.copyTexImage2D/,
    );

    // Pre-trap reference still works for opt-in diagnostic capture!
    const diagBuf = new Uint8Array(16).fill(0);
    preTrap.readPixels?.(0, 0, 2, 2, gl.RGBA, gl.UNSIGNED_BYTE, diagBuf);
    expect(Array.from(diagBuf).every((v) => v === 42)).toBe(true);
    expect(realReadPixels).toHaveBeenCalledTimes(1);

    // Verify exact TamperEvent sequence
    expect(events.map((e) => e.type)).toEqual([
      'toDataURL',
      'toBlob',
      'captureStream',
      'captureStream',
      'readPixels',
      'readPixels',
    ]);

    // Teardown disarms traps and stops emitting events
    teardown();
    const countAfterTeardown = events.length;
    expect(canvas.toDataURL()).toBe('data:image/png;base64,REAL_PIXELS');
    expect(events.length).toBe(countAfterTeardown);
  });
});
