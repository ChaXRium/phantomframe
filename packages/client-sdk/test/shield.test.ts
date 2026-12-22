import { afterEach, describe, expect, it, vi } from 'vitest';
import type { TamperEvent } from '@phantomframe/shared';
import {
  BlackoutShield,
  collectClientSignals,
  type ShieldDocumentLike,
} from '../src/shield.js';

class MockEventTarget implements EventTarget {
  private listeners = new Map<string, Set<EventListenerOrEventListenerObject>>();

  addEventListener(
    type: string,
    listener: EventListenerOrEventListenerObject | null,
  ): void {
    if (!listener) return;
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(listener);
  }

  removeEventListener(
    type: string,
    listener: EventListenerOrEventListenerObject | null,
  ): void {
    if (!listener) return;
    this.listeners.get(type)?.delete(listener);
  }

  dispatchEvent(event: Event): boolean {
    const set = this.listeners.get(event.type);
    if (!set) return true;
    for (const listener of set) {
      if (typeof listener === 'function') {
        listener(event);
      } else {
        listener.handleEvent(event);
      }
    }
    return true;
  }
}

function makeEvent(type: string, extra: Record<string, unknown> = {}): Event {
  let defaultPrevented = false;
  return {
    type,
    preventDefault: () => {
      defaultPrevented = true;
    },
    get defaultPrevented() {
      return defaultPrevented;
    },
    ...extra,
  } as unknown as Event;
}

describe('BlackoutShield & collectClientSignals', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('triggers blackout on visibilitychange, blur, beforeprint, PrintScreen, and recovers cleanly', () => {
    vi.useFakeTimers();

    const win = new MockEventTarget();
    const doc = Object.assign(new MockEventTarget(), {
      hidden: false,
      visibilityState: 'visible',
    }) as ShieldDocumentLike & { hidden: boolean; visibilityState: string };

    const setCaptureHandleConfig = vi.fn();
    const states: Array<{ active: boolean; reason?: string }> = [];
    const tampers: TamperEvent[] = [];

    const shield = new BlackoutShield({
      windowTarget: win,
      documentTarget: doc,
      navigatorTarget: {
        mediaDevices: { setCaptureHandleConfig },
      },
      printScreenCooldownMs: 500,
      onBlackoutChange: (active, reason) => states.push({ active, reason }),
      onTamper: (ev) => tampers.push(ev),
    });

    shield.attach();
    expect(setCaptureHandleConfig).toHaveBeenCalledWith({
      exposeOrigin: false,
      handle: '',
      permittedOrigins: [],
    });

    // 1. visibilitychange -> hidden & visible
    doc.hidden = true;
    doc.visibilityState = 'hidden';
    doc.dispatchEvent(makeEvent('visibilitychange'));
    expect(shield.isBlackedOut()).toBe(true);

    doc.hidden = false;
    doc.visibilityState = 'visible';
    doc.dispatchEvent(makeEvent('visibilitychange'));
    expect(shield.isBlackedOut()).toBe(false);

    // 2. window blur + beforeprint precedence: focus alone must NOT clear print blackout
    win.dispatchEvent(makeEvent('blur'));
    expect(shield.isBlackedOut()).toBe(true);
    win.dispatchEvent(makeEvent('beforeprint'));
    expect(tampers.at(-1)?.type).toBe('beforePrint');

    win.dispatchEvent(makeEvent('focus'));
    expect(shield.isBlackedOut()).toBe(true); // print still active!

    win.dispatchEvent(makeEvent('afterprint'));
    expect(shield.isBlackedOut()).toBe(false);

    // 3. PrintScreen triggers blackout + TamperEvent and recovers after cooldown
    const psEv = makeEvent('keyup', { key: 'PrintScreen', code: 'PrintScreen' });
    win.dispatchEvent(psEv);
    expect(shield.isBlackedOut()).toBe(true);
    expect(tampers.at(-1)?.type).toBe('printScreen');
    expect(psEv.defaultPrevented).toBe(true);

    vi.advanceTimersByTime(500);
    expect(shield.isBlackedOut()).toBe(false);

    // 4. macOS Cmd+Shift+4 shortcut
    const macEv = makeEvent('keydown', {
      metaKey: true,
      shiftKey: true,
      code: 'Digit4',
      key: '$',
    });
    win.dispatchEvent(macEv);
    expect(shield.isBlackedOut()).toBe(true);
    expect(macEv.defaultPrevented).toBe(true);
    expect(tampers.at(-1)?.type).toBe('printScreen');

    vi.advanceTimersByTime(500);
    expect(shield.isBlackedOut()).toBe(false);

    // 5. contextmenu / dragstart / copy preventDefault
    const ctxEv = makeEvent('contextmenu');
    doc.dispatchEvent(ctxEv);
    expect(ctxEv.defaultPrevented).toBe(true);

    shield.destroy();
    expect(states.length).toBeGreaterThan(0);
  });

  it('detects webdriver, headless UA, and SwiftShader renderer signals', () => {
    const mockGl = {
      RENDERER: 0x1f01,
      getExtension: () => ({ UNMASKED_RENDERER_WEBGL: 0x9246 }),
      getParameter: (p: number) =>
        p === 0x9246 ? 'Google SwiftShader' : 'WebGL 2.0',
    } as unknown as WebGL2RenderingContext;

    const suspicious = collectClientSignals(mockGl, {
      webdriver: true,
      userAgent: 'Mozilla/5.0 HeadlessChrome/125.0',
    });
    expect(suspicious.webdriver).toBe(true);
    expect(suspicious.renderer).toBe('Google SwiftShader');
    expect(suspicious.suspicious).toBe(true);
    expect(suspicious.reasons.length).toBe(3);

    const cleanGl = {
      RENDERER: 0x1f01,
      getExtension: () => ({ UNMASKED_RENDERER_WEBGL: 0x9246 }),
      getParameter: () => 'ANGLE (NVIDIA GeForce RTX 4080)',
    } as unknown as WebGL2RenderingContext;

    const clean = collectClientSignals(cleanGl, {
      webdriver: false,
      userAgent: 'Mozilla/5.0 Chrome/125.0',
    });
    expect(clean.suspicious).toBe(false);
    expect(clean.reasons).toEqual([]);
  });
});
