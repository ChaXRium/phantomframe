import { describe, expect, it } from 'vitest';
import {
  type ApertureHostLike,
  MobileApertureGuard,
  TOUCH_HOLD_IDLE_REASON,
  detectTouchDevice,
} from '../src/mobile-guard.js';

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
  return {
    type,
    ...extra,
  } as unknown as Event;
}

describe('detectTouchDevice', () => {
  it('detects coarse pointer or maxTouchPoints > 0 and returns false on desktop / null', () => {
    expect(
      detectTouchDevice({
        matchMedia: (q) => ({ matches: q === '(pointer: coarse)' }),
        navigator: { maxTouchPoints: 0 },
      }),
    ).toBe(true);

    expect(
      detectTouchDevice({
        matchMedia: () => ({ matches: false }),
        navigator: { maxTouchPoints: 5 },
      }),
    ).toBe(true);

    expect(
      detectTouchDevice({
        matchMedia: () => ({ matches: false }),
        navigator: { maxTouchPoints: 0 },
      }),
    ).toBe(false);

    expect(detectTouchDevice(null)).toBe(false);
  });
});

describe('MobileApertureGuard', () => {
  it('enforces touch-hold-idle blackout -> pointerdown reveal -> pointerup / touchcancel / multi-touch / resize instant blackout', () => {
    const win = new MockEventTarget();
    const host = Object.assign(new MockEventTarget(), {
      getBoundingClientRect: () => ({ left: 100, top: 50, width: 400, height: 200 }),
    }) as ApertureHostLike;

    const blackoutLog: Array<{ active: boolean; reason?: string }> = [];
    const apertureLog: Array<{ enabled: boolean; u: number; v: number; radius: number }> = [];

    const guard = new MobileApertureGuard({
      host,
      windowTarget: win,
      touchHoldReveal: true,
      apertureEnabled: true,
      apertureRadius: 0.28,
      onBlackoutChange: (active, reason) => blackoutLog.push({ active, reason }),
      onApertureMove: (enabled, u, v, radius) =>
        apertureLog.push({ enabled, u, v, radius }),
    });

    guard.attach();

    // Idle with touchHoldReveal enabled -> immediately blacked out with 'touch-hold-idle'
    expect(guard.isBlackedOut()).toBe(true);
    expect(blackoutLog.at(-1)).toEqual({
      active: true,
      reason: TOUCH_HOLD_IDLE_REASON,
    });

    // Single pointerdown lifts blackout immediately & tracks normalized (u, v)
    host.dispatchEvent(makeEvent('pointerdown', { pointerId: 1, clientX: 200, clientY: 150 }));
    expect(guard.isHolding()).toBe(true);
    expect(guard.isBlackedOut()).toBe(false);
    expect(apertureLog.at(-1)).toEqual({
      enabled: true,
      u: 0.25,
      v: 0.5,
      radius: 0.28,
    });

    // pointermove updates live (u, v) aperture coordinates (works on both desktop hover and touch drag)
    host.dispatchEvent(makeEvent('pointermove', { pointerId: 1, clientX: 400, clientY: 100 }));
    expect(guard.getAperturePosition()).toEqual({ u: 0.75, v: 0.25 });
    expect(apertureLog.at(-1)).toEqual({
      enabled: true,
      u: 0.75,
      v: 0.25,
      radius: 0.28,
    });

    // pointerup synchronously re-engages blackout
    host.dispatchEvent(makeEvent('pointerup', { pointerId: 1 }));
    expect(guard.isHolding()).toBe(false);
    expect(guard.isBlackedOut()).toBe(true);
    expect(blackoutLog.at(-1)?.reason).toBe(TOUCH_HOLD_IDLE_REASON);

    // touchstart (1 finger) reveals -> touchcancel immediately re-engages blackout
    host.dispatchEvent(
      makeEvent('touchstart', { touches: [{ clientX: 300, clientY: 150 }] }),
    );
    expect(guard.isBlackedOut()).toBe(false);
    expect(guard.getAperturePosition()).toEqual({ u: 0.5, v: 0.5 });

    host.dispatchEvent(makeEvent('touchcancel', { touches: [] }));
    expect(guard.isBlackedOut()).toBe(true);

    // Multi-touch (2 fingers during touchstart) synchronously triggers blackout!
    host.dispatchEvent(
      makeEvent('touchstart', { touches: [{ clientX: 300, clientY: 150 }] }),
    );
    expect(guard.isBlackedOut()).toBe(false);
    host.dispatchEvent(
      makeEvent('touchstart', {
        touches: [
          { clientX: 300, clientY: 150 },
          { clientX: 350, clientY: 160 },
        ],
      }),
    );
    expect(guard.isBlackedOut()).toBe(true);

    // Viewport resize while holding synchronously re-engages blackout!
    host.dispatchEvent(makeEvent('pointerdown', { pointerId: 7, clientX: 250, clientY: 150 }));
    expect(guard.isBlackedOut()).toBe(false);
    win.dispatchEvent(makeEvent('resize'));
    expect(guard.isBlackedOut()).toBe(true);

    // Toggling touchHoldReveal off lifts blackout immediately
    guard.setTouchHoldReveal(false);
    expect(guard.isBlackedOut()).toBe(false);

    // Coordinates clamp safely to [0, 1] even outside host bounds
    host.dispatchEvent(makeEvent('pointermove', { clientX: -50, clientY: 999 }));
    expect(guard.getAperturePosition()).toEqual({ u: 0, v: 1 });

    guard.destroy();
  });
});
