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

    // 4. contextmenu / dragstart / copy preventDefault
    const ctxEv = makeEvent('contextmenu');
    doc.dispatchEvent(ctxEv);
    expect(ctxEv.defaultPrevented).toBe(true);

    shield.destroy();
    expect(states.length).toBeGreaterThan(0);
  });

  it('catches OS overlays via 50ms document.hasFocus() watchdog and Picture-in-Picture events', () => {
    vi.useFakeTimers();

    let focused = true;
    const win = new MockEventTarget();
    const doc = Object.assign(new MockEventTarget(), {
      hidden: false,
      visibilityState: 'visible',
      hasFocus: () => focused,
      pictureInPictureElement: null as Element | null,
    }) as ShieldDocumentLike & {
      hidden: boolean;
      visibilityState: string;
      hasFocus: () => boolean;
      pictureInPictureElement: Element | null;
    };

    const tampers: TamperEvent[] = [];
    const shield = new BlackoutShield({
      windowTarget: win,
      documentTarget: doc,
      focusWatchdogIntervalMs: 50,
      onBlackoutChange: () => undefined,
      onTamper: (ev) => tampers.push(ev),
    });

    shield.attach();
    expect(shield.isBlackedOut()).toBe(false);

    // Simulate Snipping Tool Video bar / Xbox Game Bar stealing focus without emitting window.blur
    focused = false;
    vi.advanceTimersByTime(50);
    expect(shield.isBlackedOut()).toBe(true);
    expect(shield.getActiveReasons().some((r) => r.includes('focus'))).toBe(true);

    // Focus returns -> watchdog restores within 50ms
    focused = true;
    vi.advanceTimersByTime(50);
    expect(shield.isBlackedOut()).toBe(false);

    // Picture-in-Picture event -> instant blackout + tamper
    doc.dispatchEvent(makeEvent('enterpictureinpicture'));
    expect(shield.isBlackedOut()).toBe(true);
    expect(tampers.at(-1)?.type).toBe('captureStream');

    doc.dispatchEvent(makeEvent('leavepictureinpicture'));
    expect(shield.isBlackedOut()).toBe(false);

    // PiP element detected by watchdog
    doc.pictureInPictureElement = {} as Element;
    vi.advanceTimersByTime(50);
    expect(shield.isBlackedOut()).toBe(true);

    doc.pictureInPictureElement = null;
    vi.advanceTimersByTime(50);
    expect(shield.isBlackedOut()).toBe(false);

    shield.destroy();
  });

  it('blocks screen-recorder hotkeys (Meta+Alt+R, Meta+G, Meta+Shift+R, Meta+Shift+S, Alt+F9, Ctrl+Shift+E, Meta+Shift+5)', () => {
    vi.useFakeTimers();

    const win = new MockEventTarget();
    const doc = Object.assign(new MockEventTarget(), {
      hidden: false,
      visibilityState: 'visible',
    }) as ShieldDocumentLike;

    const tampers: TamperEvent[] = [];
    const shield = new BlackoutShield({
      windowTarget: win,
      documentTarget: doc,
      printScreenCooldownMs: 300,
      onBlackoutChange: () => undefined,
      onTamper: (ev) => tampers.push(ev),
    });
    shield.attach();

    const hotkeys: Array<{ label: string; props: Record<string, unknown> }> = [
      { label: 'Meta+Alt+R', props: { metaKey: true, altKey: true, key: 'r', code: 'KeyR' } },
      { label: 'Meta+G', props: { metaKey: true, key: 'g', code: 'KeyG' } },
      { label: 'Meta+Shift+R', props: { metaKey: true, shiftKey: true, key: 'R', code: 'KeyR' } },
      { label: 'Meta+Shift+S', props: { metaKey: true, shiftKey: true, key: 'S', code: 'KeyS' } },
      { label: 'Alt+F9', props: { altKey: true, key: 'F9', code: 'F9' } },
      { label: 'Ctrl+Shift+E', props: { ctrlKey: true, shiftKey: true, key: 'E', code: 'KeyE' } },
      { label: 'Meta+Shift+5', props: { metaKey: true, shiftKey: true, key: '%', code: 'Digit5' } },
    ];

    for (const hk of hotkeys) {
      const prevCount = tampers.length;
      const ev = makeEvent('keydown', hk.props);
      win.dispatchEvent(ev);
      expect(shield.isBlackedOut(), `${hk.label} should trigger blackout`).toBe(true);
      expect(ev.defaultPrevented, `${hk.label} should preventDefault`).toBe(true);
      expect(tampers.length, `${hk.label} should emit TamperEvent`).toBe(prevCount + 1);

      vi.advanceTimersByTime(300);
      expect(shield.isBlackedOut(), `${hk.label} should recover after cooldown`).toBe(false);
    }

    shield.destroy();
  });

  it('supports Attention-Lock pointerleave / window mouseout blackout and focused pointerenter recovery', () => {
    let focused = true;
    const win = new MockEventTarget();
    const docEl = new MockEventTarget();
    const doc = Object.assign(new MockEventTarget(), {
      hidden: false,
      visibilityState: 'visible',
      hasFocus: () => focused,
      documentElement: docEl,
    }) as ShieldDocumentLike;

    const shield = new BlackoutShield({
      windowTarget: win,
      documentTarget: doc,
      attentionLock: false,
      onBlackoutChange: () => undefined,
    });
    shield.attach();

    // Disabled by default: pointerleave does NOT black out
    docEl.dispatchEvent(makeEvent('pointerleave'));
    expect(shield.isBlackedOut()).toBe(false);

    // Enable Attention-Lock
    shield.setAttentionLock(true);
    expect(shield.isAttentionLockEnabled()).toBe(true);

    // Cursor leaves viewport -> instant blackout
    docEl.dispatchEvent(makeEvent('pointerleave'));
    expect(shield.isBlackedOut()).toBe(true);

    // Cursor re-enters while focused -> restores immediately
    docEl.dispatchEvent(makeEvent('pointerenter'));
    expect(shield.isBlackedOut()).toBe(false);

    // Window mouseout with relatedTarget === null -> instant blackout
    win.dispatchEvent(makeEvent('mouseout', { relatedTarget: null }));
    expect(shield.isBlackedOut()).toBe(true);

    // Re-enter while unfocused must NOT lift blackout
    focused = false;
    docEl.dispatchEvent(makeEvent('pointerenter'));
    expect(shield.isBlackedOut()).toBe(true);

    // Re-enter while focused restores
    focused = true;
    docEl.dispatchEvent(makeEvent('pointerenter'));
    expect(shield.isBlackedOut()).toBe(false);

    // Disabling Attention-Lock while blacked out immediately lifts blackout
    docEl.dispatchEvent(makeEvent('mouseleave'));
    expect(shield.isBlackedOut()).toBe(true);
    shield.setAttentionLock(false);
    expect(shield.isBlackedOut()).toBe(false);

    shield.destroy();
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
