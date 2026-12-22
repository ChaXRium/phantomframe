/**
 * Mobile Touch-Hold Reveal & Optical Aperture ("Spotlight Lens") controller.
 *
 * - `detectTouchDevice(win?)`: Detects coarse-pointer / touch-capable devices safely in browser or Node.
 * - `MobileApertureGuard`:
 *   - Enforces zero-latency Touch-Hold Reveal: holds blackout `'touch-hold-idle'` whenever the user
 *     is NOT actively holding a single finger/pointer inside the host. Lifts immediately on
 *     `pointerdown`/`touchstart` and synchronously re-engages `#000` blackout on `pointerup`,
 *     `touchend`, `touchcancel`, `pointercancel`, multi-touch (`touches.length > 1`), or `resize`.
 *   - Tracks live normalized `(u, v)` coordinates inside the host for both touch drag on mobile
 *     and mouse hover/drag on desktop, forwarding them to `WebGL2Renderer.setAperture`.
 */

export interface TouchDetectWindowLike {
  matchMedia?: (query: string) => { matches: boolean };
  navigator?: {
    maxTouchPoints?: number;
  };
}

export interface ApertureHostLike extends EventTarget {
  getBoundingClientRect?: () => {
    left: number;
    top: number;
    width: number;
    height: number;
  };
}

export interface MobileApertureGuardOptions {
  host: ApertureHostLike;
  windowTarget?: EventTarget | null;
  onBlackoutChange: (active: boolean, reason?: string) => void;
  onApertureMove?: (enabled: boolean, u: number, v: number, radius: number) => void;
  touchHoldReveal?: boolean;
  apertureEnabled?: boolean;
  apertureRadius?: number;
}

interface PointerEventLike extends Event {
  pointerId?: number;
  clientX?: number;
  clientY?: number;
}

interface TouchPointLike {
  clientX: number;
  clientY: number;
}

interface TouchEventLike extends Event {
  touches?: ArrayLike<TouchPointLike>;
}

const DEFAULT_APERTURE_RADIUS = 0.26;
export const TOUCH_HOLD_IDLE_REASON = 'touch-hold-idle';

function clamp(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v));
}

/**
 * Returns true if the runtime reports a coarse pointer or touch input capability.
 * Safe in SSR/Node environments where `window`, `matchMedia`, or `navigator` may be absent.
 */
export function detectTouchDevice(win?: TouchDetectWindowLike | null): boolean {
  const target: TouchDetectWindowLike | null =
    win !== undefined
      ? win
      : typeof globalThis !== 'undefined'
        ? (globalThis as unknown as TouchDetectWindowLike)
        : null;

  if (!target) return false;

  try {
    if (typeof target.matchMedia === 'function') {
      if (target.matchMedia('(pointer: coarse)').matches) {
        return true;
      }
    }
  } catch {
    // Ignore restricted matchMedia environments
  }

  const maxTouch =
    target.navigator?.maxTouchPoints ??
    (win === undefined && typeof globalThis !== 'undefined' && 'navigator' in globalThis
      ? (globalThis.navigator as { maxTouchPoints?: number } | undefined)?.maxTouchPoints
      : undefined);

  return typeof maxTouch === 'number' && maxTouch > 0;
}

/**
 * Coordinates mobile Touch-Hold Reveal blackout gating and live Optical Aperture `(u, v)` tracking.
 */
export class MobileApertureGuard {
  private readonly host: ApertureHostLike;
  private readonly win: EventTarget | null;
  private readonly onBlackoutChange: (active: boolean, reason?: string) => void;
  private readonly onApertureMove?: (
    enabled: boolean,
    u: number,
    v: number,
    radius: number,
  ) => void;

  private attached = false;
  private touchHoldReveal: boolean;
  private apertureEnabled: boolean;
  private apertureRadius: number;

  private u = 0.5;
  private v = 0.5;
  private activePointerIds = new Set<number>();
  private holding = false;
  private blackedOut = false;

  private readonly handlePointerDown = (rawEv: Event): void => {
    const ev = rawEv as PointerEventLike;
    const pointerId = typeof ev.pointerId === 'number' ? ev.pointerId : 0;
    this.activePointerIds.add(pointerId);

    if (typeof ev.clientX === 'number' && typeof ev.clientY === 'number') {
      this.updateNormalizedCoords(ev.clientX, ev.clientY);
    }

    if (this.activePointerIds.size > 1) {
      // Multi-touch gesture (e.g. screenshot chord / pinch) -> engage blackout immediately!
      this.holding = false;
      this.syncTouchHoldBlackout();
      return;
    }

    this.holding = true;
    this.syncTouchHoldBlackout();
  };

  private readonly handlePointerMove = (rawEv: Event): void => {
    const ev = rawEv as PointerEventLike;
    if (typeof ev.clientX === 'number' && typeof ev.clientY === 'number') {
      this.updateNormalizedCoords(ev.clientX, ev.clientY);
    }
  };

  private readonly handlePointerUpOrCancel = (rawEv: Event): void => {
    const ev = rawEv as PointerEventLike;
    if (ev.type === 'pointercancel' || ev.type === 'pointerleave') {
      this.activePointerIds.clear();
    } else {
      const pointerId = typeof ev.pointerId === 'number' ? ev.pointerId : 0;
      this.activePointerIds.delete(pointerId);
    }

    if (this.activePointerIds.size !== 1) {
      this.holding = false;
      this.syncTouchHoldBlackout();
    }
  };

  private readonly handleTouchStart = (rawEv: Event): void => {
    const ev = rawEv as TouchEventLike;
    const touches = ev.touches;
    if (!touches) return;

    if (touches.length > 1) {
      // Multi-touch detected -> synchronously re-engage blackout!
      this.activePointerIds.clear();
      this.holding = false;
      this.syncTouchHoldBlackout();
      return;
    }

    if (touches.length === 1) {
      const pt = touches[0];
      if (pt && typeof pt.clientX === 'number' && typeof pt.clientY === 'number') {
        this.updateNormalizedCoords(pt.clientX, pt.clientY);
      }
      this.holding = true;
      this.syncTouchHoldBlackout();
    }
  };

  private readonly handleTouchMove = (rawEv: Event): void => {
    const ev = rawEv as TouchEventLike;
    const touches = ev.touches;
    if (!touches) return;

    if (touches.length > 1) {
      this.activePointerIds.clear();
      this.holding = false;
      this.syncTouchHoldBlackout();
      return;
    }

    if (touches.length === 1) {
      const pt = touches[0];
      if (pt && typeof pt.clientX === 'number' && typeof pt.clientY === 'number') {
        this.updateNormalizedCoords(pt.clientX, pt.clientY);
      }
    }
  };

  private readonly handleTouchEndOrCancel = (rawEv: Event): void => {
    const ev = rawEv as TouchEventLike;
    const remaining = ev.touches ? ev.touches.length : 0;
    if (ev.type === 'touchcancel' || remaining !== 1) {
      this.activePointerIds.clear();
      this.holding = false;
      this.syncTouchHoldBlackout();
    }
  };

  private readonly handleResize = (): void => {
    // Viewport resize (orientation flip, split-screen, screenshot overlay bar) -> re-engage blackout!
    this.activePointerIds.clear();
    this.holding = false;
    this.syncTouchHoldBlackout();
  };

  constructor(options: MobileApertureGuardOptions) {
    this.host = options.host;
    this.win =
      options.windowTarget !== undefined
        ? options.windowTarget
        : typeof globalThis !== 'undefined' && 'window' in globalThis
          ? (globalThis.window as unknown as EventTarget)
          : null;
    this.onBlackoutChange = options.onBlackoutChange;
    this.onApertureMove = options.onApertureMove;
    this.touchHoldReveal = Boolean(options.touchHoldReveal);
    this.apertureEnabled = Boolean(options.apertureEnabled);
    this.apertureRadius = clamp(
      options.apertureRadius ?? DEFAULT_APERTURE_RADIUS,
      0.05,
      1.0,
    );
  }

  attach(): void {
    if (this.attached) return;
    this.attached = true;

    this.host.addEventListener('pointerdown', this.handlePointerDown);
    this.host.addEventListener('pointermove', this.handlePointerMove);
    this.host.addEventListener('pointerup', this.handlePointerUpOrCancel);
    this.host.addEventListener('pointercancel', this.handlePointerUpOrCancel);
    this.host.addEventListener('pointerleave', this.handlePointerUpOrCancel);

    this.host.addEventListener('touchstart', this.handleTouchStart);
    this.host.addEventListener('touchmove', this.handleTouchMove);
    this.host.addEventListener('touchend', this.handleTouchEndOrCancel);
    this.host.addEventListener('touchcancel', this.handleTouchEndOrCancel);

    if (this.win) {
      this.win.addEventListener('pointerup', this.handlePointerUpOrCancel);
      this.win.addEventListener('pointercancel', this.handlePointerUpOrCancel);
      this.win.addEventListener('resize', this.handleResize);
    }

    this.syncTouchHoldBlackout();
    this.onApertureMove?.(this.apertureEnabled, this.u, this.v, this.apertureRadius);
  }

  detach(): void {
    if (!this.attached) return;
    this.attached = false;

    this.host.removeEventListener('pointerdown', this.handlePointerDown);
    this.host.removeEventListener('pointermove', this.handlePointerMove);
    this.host.removeEventListener('pointerup', this.handlePointerUpOrCancel);
    this.host.removeEventListener('pointercancel', this.handlePointerUpOrCancel);
    this.host.removeEventListener('pointerleave', this.handlePointerUpOrCancel);

    this.host.removeEventListener('touchstart', this.handleTouchStart);
    this.host.removeEventListener('touchmove', this.handleTouchMove);
    this.host.removeEventListener('touchend', this.handleTouchEndOrCancel);
    this.host.removeEventListener('touchcancel', this.handleTouchEndOrCancel);

    if (this.win) {
      this.win.removeEventListener('pointerup', this.handlePointerUpOrCancel);
      this.win.removeEventListener('pointercancel', this.handlePointerUpOrCancel);
      this.win.removeEventListener('resize', this.handleResize);
    }

    this.activePointerIds.clear();
    this.holding = false;
    if (this.blackedOut) {
      this.blackedOut = false;
      this.onBlackoutChange(false, undefined);
    }
  }

  destroy(): void {
    this.detach();
  }

  setTouchHoldReveal(enabled: boolean): void {
    this.touchHoldReveal = enabled;
    if (!enabled) {
      this.activePointerIds.clear();
      this.holding = false;
    }
    this.syncTouchHoldBlackout();
  }

  isTouchHoldRevealEnabled(): boolean {
    return this.touchHoldReveal;
  }

  setAperture(enabled: boolean, radius?: number): void {
    this.apertureEnabled = enabled;
    if (radius !== undefined && Number.isFinite(radius)) {
      this.apertureRadius = clamp(radius, 0.05, 1.0);
    }
    this.onApertureMove?.(this.apertureEnabled, this.u, this.v, this.apertureRadius);
  }

  isApertureEnabled(): boolean {
    return this.apertureEnabled;
  }

  getApertureRadius(): number {
    return this.apertureRadius;
  }

  getAperturePosition(): { u: number; v: number } {
    return { u: this.u, v: this.v };
  }

  isHolding(): boolean {
    return this.holding;
  }

  isBlackedOut(): boolean {
    return this.blackedOut;
  }

  private updateNormalizedCoords(clientX: number, clientY: number): void {
    const rect = this.host.getBoundingClientRect?.();
    if (rect && rect.width > 0 && rect.height > 0) {
      this.u = clamp((clientX - rect.left) / rect.width, 0, 1);
      this.v = clamp((clientY - rect.top) / rect.height, 0, 1);
    }
    this.onApertureMove?.(this.apertureEnabled, this.u, this.v, this.apertureRadius);
  }

  private syncTouchHoldBlackout(): void {
    const shouldBlackout = this.attached && this.touchHoldReveal && !this.holding;
    if (shouldBlackout !== this.blackedOut) {
      this.blackedOut = shouldBlackout;
      this.onBlackoutChange(
        shouldBlackout,
        shouldBlackout ? TOUCH_HOLD_IDLE_REASON : undefined,
      );
    }
  }
}
