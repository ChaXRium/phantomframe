import type { TamperEvent, TamperEventType } from '@phantomframe/shared';

export interface ClientSignals {
  webdriver: boolean;
  renderer: string;
  suspicious: boolean;
  reasons: string[];
  hz?: number;
}

export interface ShieldDocumentLike extends EventTarget {
  hidden?: boolean;
  visibilityState?: string;
}

export interface ShieldNavigatorLike {
  webdriver?: boolean;
  userAgent?: string;
  mediaDevices?: {
    setCaptureHandleConfig?: (config: {
      exposeOrigin: boolean;
      handle: string;
      permittedOrigins: string[];
    }) => void;
  };
}

export interface BlackoutShieldOptions {
  onBlackoutChange: (active: boolean, reason?: string) => void;
  onTamper?: (ev: TamperEvent) => void;
  /** Cooldown duration (ms) after PrintScreen or screenshot shortcut before recovery (default: 2500). */
  printScreenCooldownMs?: number;
  /** Optional element for contextmenu/dragstart/copy suppression (defaults to document). */
  targetElement?: EventTarget | null;
  /** Optional window EventTarget override for testing. */
  windowTarget?: EventTarget | null;
  /** Optional document override for testing. */
  documentTarget?: ShieldDocumentLike | null;
  /** Optional navigator override for testing. */
  navigatorTarget?: ShieldNavigatorLike | null;
}

const HEADLESS_UA_PATTERN = /HeadlessChrome|PhantomJS|Puppeteer|Playwright|Selenium/i;
const SOFTWARE_RENDERER_PATTERN = /SwiftShader|llvmpipe|Mesa OffScreen|Software Rasterizer/i;

/**
 * Inspects browser & WebGL renderer telemetry for headless / automated scraping signals.
 * Safe in Node/SSR environments where `navigator` or WebGL may be absent.
 */
export function collectClientSignals(
  gl?: WebGL2RenderingContext | null,
  nav?: ShieldNavigatorLike | null,
): ClientSignals {
  const targetNav: ShieldNavigatorLike | undefined =
    nav ??
    (typeof globalThis !== 'undefined' && 'navigator' in globalThis
      ? (globalThis.navigator as unknown as ShieldNavigatorLike)
      : undefined);

  const reasons: string[] = [];
  const webdriver = Boolean(targetNav?.webdriver);
  if (webdriver) {
    reasons.push('navigator.webdriver is true');
  }

  const ua = typeof targetNav?.userAgent === 'string' ? targetNav.userAgent : '';
  if (ua && HEADLESS_UA_PATTERN.test(ua)) {
    reasons.push(`Headless user-agent detected (${ua.slice(0, 64)})`);
  }

  let renderer = 'unknown';
  if (gl) {
    try {
      const debugExt = gl.getExtension?.('WEBGL_debug_renderer_info') as
        | { UNMASKED_RENDERER_WEBGL: number }
        | null
        | undefined;
      if (debugExt && typeof gl.getParameter === 'function') {
        const unmasked = gl.getParameter(debugExt.UNMASKED_RENDERER_WEBGL);
        if (typeof unmasked === 'string' && unmasked.length > 0) {
          renderer = unmasked;
        }
      }
      if (renderer === 'unknown' && typeof gl.getParameter === 'function') {
        const fallback = gl.getParameter(gl.RENDERER);
        if (typeof fallback === 'string' && fallback.length > 0) {
          renderer = fallback;
        }
      }
    } catch {
      // Ignore restricted WebGL parameter queries
    }
  }

  if (renderer !== 'unknown' && SOFTWARE_RENDERER_PATTERN.test(renderer)) {
    reasons.push(`Software WebGL renderer detected (${renderer})`);
  }

  return {
    webdriver,
    renderer,
    suspicious: reasons.length > 0,
    reasons,
  };
}

interface KeyboardEventLike extends Event {
  key?: string;
  code?: string;
  keyCode?: number;
  ctrlKey?: boolean;
  metaKey?: boolean;
  shiftKey?: boolean;
}

function classifyScreenshotOrPrintKey(
  ev: KeyboardEventLike,
): { tamperType: TamperEventType; reason: string; preventDefault: boolean } | null {
  const key = ev.key ?? '';
  const code = ev.code ?? '';
  const keyCode = ev.keyCode ?? 0;

  if (key === 'PrintScreen' || code === 'PrintScreen' || keyCode === 44) {
    return {
      tamperType: 'printScreen',
      reason: 'PrintScreen key detected',
      preventDefault: true,
    };
  }

  // macOS Cmd+Shift+3 / 4 / 5 screenshot shortcuts
  if (
    ev.metaKey &&
    ev.shiftKey &&
    (key === '3' ||
      key === '4' ||
      key === '5' ||
      key === '#' ||
      key === '$' ||
      key === '%' ||
      code === 'Digit3' ||
      code === 'Digit4' ||
      code === 'Digit5')
  ) {
    return {
      tamperType: 'printScreen',
      reason: `macOS screenshot shortcut (${code || key}) detected`,
      preventDefault: true,
    };
  }

  // Ctrl/Cmd + P (Print)
  if ((ev.ctrlKey || ev.metaKey) && (key.toLowerCase() === 'p' || code === 'KeyP')) {
    return {
      tamperType: 'beforePrint',
      reason: 'Print shortcut blocked',
      preventDefault: true,
    };
  }

  // Ctrl/Cmd + S (Save Page)
  if ((ev.ctrlKey || ev.metaKey) && (key.toLowerCase() === 's' || code === 'KeyS')) {
    return {
      tamperType: 'printScreen',
      reason: 'Save shortcut blocked',
      preventDefault: true,
    };
  }

  return null;
}

/**
 * Browser-level blackout shield reacting immediately to visibility changes, window blur,
 * print events, screenshot shortcuts, and right-click/drag/copy interactions.
 */
export class BlackoutShield {
  private readonly onBlackoutChange: (active: boolean, reason?: string) => void;
  private readonly onTamper?: (ev: TamperEvent) => void;
  private readonly printScreenCooldownMs: number;
  private readonly win: EventTarget | null;
  private readonly doc: ShieldDocumentLike | null;
  private readonly targetEl: EventTarget | null;
  private readonly nav: ShieldNavigatorLike | null;

  private attached = false;
  private readonly activeReasons = new Map<string, string>();
  private lastBlackoutState = false;
  private lastReportedReason: string | undefined;
  private cooldownTimer: ReturnType<typeof setTimeout> | null = null;

  private readonly handleVisibilityChange = (): void => {
    const hidden =
      Boolean(this.doc?.hidden) || this.doc?.visibilityState === 'hidden';
    if (hidden) {
      this.activateReason('hidden', 'Tab hidden or switched away');
    } else {
      this.releaseReason('hidden');
    }
  };

  private readonly handleBlur = (): void => {
    this.activateReason('blur', 'Window lost focus');
  };

  private readonly handleFocus = (): void => {
    this.releaseReason('blur');
  };

  private readonly handleBeforePrint = (): void => {
    this.activateReason('print', 'Printing blocked by PhantomFrame');
    this.emitTamper('beforePrint', 'window.beforeprint triggered');
  };

  private readonly handleAfterPrint = (): void => {
    this.releaseReason('print');
  };

  private readonly handleKeyEvent = (rawEv: Event): void => {
    const ev = rawEv as KeyboardEventLike;
    const match = classifyScreenshotOrPrintKey(ev);
    if (!match) return;

    if (match.preventDefault && typeof ev.preventDefault === 'function') {
      ev.preventDefault();
    }
    this.triggerCooldownBlackout(match.reason);
    this.emitTamper(match.tamperType, match.reason);
  };

  private readonly handlePreventDefault = (ev: Event): void => {
    if (typeof ev.preventDefault === 'function') {
      ev.preventDefault();
    }
  };

  constructor(options: BlackoutShieldOptions) {
    this.onBlackoutChange = options.onBlackoutChange;
    this.onTamper = options.onTamper;
    this.printScreenCooldownMs = Math.max(
      100,
      options.printScreenCooldownMs ?? 2500,
    );

    this.win =
      options.windowTarget !== undefined
        ? options.windowTarget
        : typeof globalThis !== 'undefined' && 'window' in globalThis
          ? (globalThis.window as unknown as EventTarget)
          : null;

    this.doc =
      options.documentTarget !== undefined
        ? options.documentTarget
        : typeof globalThis !== 'undefined' && 'document' in globalThis
          ? (globalThis.document as unknown as ShieldDocumentLike)
          : null;

    this.targetEl =
      options.targetElement !== undefined ? options.targetElement : this.doc;

    this.nav =
      options.navigatorTarget !== undefined
        ? options.navigatorTarget
        : typeof globalThis !== 'undefined' && 'navigator' in globalThis
          ? (globalThis.navigator as unknown as ShieldNavigatorLike)
          : null;
  }

  attach(): void {
    if (this.attached) return;
    this.attached = true;

    // Suppress Capture Handle origin leakage during getDisplayMedia() where supported.
    try {
      this.nav?.mediaDevices?.setCaptureHandleConfig?.({
        exposeOrigin: false,
        handle: '',
        permittedOrigins: [],
      });
    } catch {
      // Optional browser capability; ignore unsupported or non-secure-context errors.
    }

    if (this.doc) {
      this.doc.addEventListener('visibilitychange', this.handleVisibilityChange);
      if (this.doc.hidden || this.doc.visibilityState === 'hidden') {
        this.activateReason('hidden', 'Tab hidden or switched away');
      }
    }

    if (this.win) {
      this.win.addEventListener('blur', this.handleBlur);
      this.win.addEventListener('focus', this.handleFocus);
      this.win.addEventListener('beforeprint', this.handleBeforePrint);
      this.win.addEventListener('afterprint', this.handleAfterPrint);
      this.win.addEventListener('keydown', this.handleKeyEvent);
      this.win.addEventListener('keyup', this.handleKeyEvent);
    }

    if (this.targetEl) {
      this.targetEl.addEventListener('contextmenu', this.handlePreventDefault);
      this.targetEl.addEventListener('dragstart', this.handlePreventDefault);
      this.targetEl.addEventListener('copy', this.handlePreventDefault);
    }
  }

  detach(): void {
    if (!this.attached) return;
    this.attached = false;

    this.clearCooldownTimer();

    if (this.doc) {
      this.doc.removeEventListener('visibilitychange', this.handleVisibilityChange);
    }
    if (this.win) {
      this.win.removeEventListener('blur', this.handleBlur);
      this.win.removeEventListener('focus', this.handleFocus);
      this.win.removeEventListener('beforeprint', this.handleBeforePrint);
      this.win.removeEventListener('afterprint', this.handleAfterPrint);
      this.win.removeEventListener('keydown', this.handleKeyEvent);
      this.win.removeEventListener('keyup', this.handleKeyEvent);
    }
    if (this.targetEl) {
      this.targetEl.removeEventListener('contextmenu', this.handlePreventDefault);
      this.targetEl.removeEventListener('dragstart', this.handlePreventDefault);
      this.targetEl.removeEventListener('copy', this.handlePreventDefault);
    }

    this.activeReasons.clear();
    if (this.lastBlackoutState) {
      this.lastBlackoutState = false;
      this.lastReportedReason = undefined;
      this.onBlackoutChange(false, undefined);
    }
  }

  destroy(): void {
    this.detach();
  }

  isBlackedOut(): boolean {
    return this.activeReasons.size > 0;
  }

  getActiveReasons(): string[] {
    return Array.from(this.activeReasons.values());
  }

  private triggerCooldownBlackout(reason: string): void {
    this.clearCooldownTimer();
    this.activateReason('shortcut-cooldown', reason);
    this.cooldownTimer = setTimeout(() => {
      this.cooldownTimer = null;
      this.releaseReason('shortcut-cooldown');
    }, this.printScreenCooldownMs);
  }

  private clearCooldownTimer(): void {
    if (this.cooldownTimer !== null) {
      clearTimeout(this.cooldownTimer);
      this.cooldownTimer = null;
    }
  }

  private activateReason(key: string, description: string): void {
    this.activeReasons.set(key, description);
    this.notifyIfChanged();
  }

  private releaseReason(key: string): void {
    if (!this.activeReasons.delete(key)) return;
    this.notifyIfChanged();
  }

  private notifyIfChanged(): void {
    const active = this.activeReasons.size > 0;
    const reason = active
      ? Array.from(this.activeReasons.values())[this.activeReasons.size - 1]
      : undefined;

    if (active !== this.lastBlackoutState || reason !== this.lastReportedReason) {
      this.lastBlackoutState = active;
      this.lastReportedReason = reason;
      this.onBlackoutChange(active, reason);
    }
  }

  private emitTamper(type: TamperEventType, detail: string): void {
    this.onTamper?.({
      type,
      timestamp: Date.now(),
      detail,
    });
  }
}
