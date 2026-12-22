import type { AssetInfo, ShareConfig, TamperEvent } from '@phantomframe/shared';
import { getMaxAlphaLForBucket, requiresConsentGate } from '@phantomframe/perception';
import { PhantomFrameViewer, type ViewerStatus } from '@phantomframe/client-sdk';
import {
  APERTURE_RADIUS_DEFAULT,
  APERTURE_RADIUS_MAX,
  APERTURE_RADIUS_MIN,
  MODE_ORDER,
  MODE_PRESETS,
  OFFLINE_FALLBACK_ASSETS,
  buildInitialShareConfig,
  clampApertureRadius,
  stageTouchAction,
  toDemoMode,
  type DemoProtectionMode,
} from '../demo-helpers.js';

export interface ViewerStageOptions {
  container: HTMLElement;
  reducedMotion: boolean;
  requestConsent: (cfg: ShareConfig) => Promise<boolean>;
  onStatusChange: (status: ViewerStatus) => void;
  onTamper?: (ev: TamperEvent) => void;
  onAssetChange?: (assetId: string) => void;
}

export class ViewerStageController {
  private readonly container: HTMLElement;
  private readonly requestConsent: (cfg: ShareConfig) => Promise<boolean>;
  private readonly onStatusChangeCb: (status: ViewerStatus) => void;
  private readonly onTamperCb?: (ev: TamperEvent) => void;
  private readonly onAssetChangeCb?: (assetId: string) => void;

  private viewer!: PhantomFrameViewer;
  private assets: AssetInfo[] = OFFLINE_FALLBACK_ASSETS;
  private selectedAssetId = 'observatory';
  private config: ShareConfig;
  private serverOffline = false;
  private consentGranted = false;
  private touchHoldTouchedByUser = false;
  private touchDefaultApplied = false;

  // DOM references
  private assetStripEl!: HTMLElement;
  private viewerMountEl!: HTMLElement;
  private stagePillEl!: HTMLElement;
  private offlineBannerEl!: HTMLElement;
  private blackoutOverlayEl!: HTMLElement;
  private blackoutReasonEl!: HTMLElement;
  private revokedOverlayEl!: HTMLElement;
  private revokedReasonEl!: HTMLElement;
  private cutoffBannerEl!: HTMLElement;
  private cutoffReasonEl!: HTMLElement;
  private modeSelectEl!: HTMLSelectElement;
  private modeDescEl!: HTMLElement;
  private alphaLInputEl!: HTMLInputElement;
  private alphaLValEl!: HTMLElement;
  private alphaLHintEl!: HTMLElement;
  private alphaCInputEl!: HTMLInputElement;
  private alphaCValEl!: HTMLElement;
  private stageFrameEl!: HTMLElement;
  private attentionToggleEl!: HTMLInputElement;
  private touchHoldToggleEl!: HTMLInputElement;
  private apertureToggleEl!: HTMLInputElement;
  private apertureRadiusEl!: HTMLInputElement;
  private apertureRadiusValEl!: HTMLElement;
  private phaseToggleEl!: HTMLInputElement;
  private touchHoldHintEl!: HTMLElement;
  private shareCountSelectEl!: HTMLSelectElement;
  private shareCountFieldEl!: HTMLElement;

  constructor(opts: ViewerStageOptions) {
    this.container = opts.container;
    this.requestConsent = opts.requestConsent;
    this.onStatusChangeCb = opts.onStatusChange;
    this.onTamperCb = opts.onTamper;
    this.onAssetChangeCb = opts.onAssetChange;
    this.config = buildInitialShareConfig(opts.reducedMotion);

    this.renderShell();
    this.mountViewer(opts.reducedMotion);
    this.syncControlsFromConfig();
  }

  async init(): Promise<void> {
    await this.fetchAssets();
    this.renderAssetButtons();
    await this.loadSelectedAsset();
  }

  getViewer(): PhantomFrameViewer {
    return this.viewer;
  }

  getSelectedAssetId(): string {
    return this.selectedAssetId;
  }

  getConfig(): ShareConfig {
    return { ...this.config };
  }

  isSafeStaticActive(): boolean {
    return this.config.safeMode || this.config.mode === 'safe-static';
  }

  /**
   * Immediately activates or exits Safe Static Mode (used by header kill-switch and Escape key).
   */
  async setSafeStatic(enabled: boolean): Promise<void> {
    if (enabled) {
      this.config = {
        ...this.config,
        safeMode: true,
        mode: 'safe-static',
        alphaL: 0,
        alphaC: 0,
      };
      this.viewer.setSafeStatic(true);
      this.syncControlsFromConfig();
      return;
    }

    // Returning from Safe Static defaults back to WCAG-safe isoluminant chromatic-metamer.
    const nextCfg: ShareConfig = {
      ...this.config,
      safeMode: false,
      mode: 'chromatic-metamer',
      alphaL: 0,
      alphaC: 0.85,
    };
    this.config = nextCfg;
    this.viewer.setSafeStatic(false);
    this.syncControlsFromConfig();
    await this.applyConfigUpdate(nextCfg);
  }

  async handleReducedMotionChange(reduced: boolean): Promise<void> {
    if (reduced) {
      await this.setSafeStatic(true);
    }
  }

  async startNewSession(): Promise<void> {
    await this.loadSelectedAsset();
  }

  destroy(): void {
    this.viewer.destroy();
  }

  private renderShell(): void {
    this.container.innerHTML = '';

    const panel = document.createElement('section');
    panel.className = 'pf-panel';
    panel.setAttribute('aria-label', 'Protected Viewer Stage');

    const header = document.createElement('div');
    header.className = 'pf-panel-header';

    const titleWrap = document.createElement('div');
    const title = document.createElement('h2');
    title.className = 'pf-panel-title';
    title.textContent = 'Protected Optical Viewer Stage';
    const subtitle = document.createElement('p');
    subtitle.className = 'pf-panel-subtitle';
    subtitle.textContent =
      'Closed Shadow DOM · Hardened WebGL2 (preserveDrawingBuffer: false) · Binary WS Tile Stream';
    titleWrap.append(title, subtitle);

    this.stagePillEl = document.createElement('span');
    this.stagePillEl.className = 'pf-pill pf-pill--cyan';
    this.stagePillEl.textContent = 'INITIALIZING';

    header.append(titleWrap, this.stagePillEl);

    const body = document.createElement('div');
    body.className = 'pf-panel-body';

    // Offline warning banner
    this.offlineBannerEl = document.createElement('div');
    this.offlineBannerEl.className = 'pf-banner pf-banner--warn';
    this.offlineBannerEl.hidden = true;
    const offlineText = document.createElement('span');
    offlineText.textContent =
      'PhantomFrame server not reachable at /api. Start the backend in another terminal with `npm run dev:server`, then click Retry.';
    const retryBtn = document.createElement('button');
    retryBtn.type = 'button';
    retryBtn.className = 'pf-btn pf-btn--amber pf-btn--sm';
    retryBtn.textContent = 'Retry Connection';
    retryBtn.addEventListener('click', () => {
      void this.init();
    });
    this.offlineBannerEl.append(offlineText, retryBtn);

    // Seizure cutoff banner
    this.cutoffBannerEl = document.createElement('div');
    this.cutoffBannerEl.className = 'pf-banner pf-banner--danger';
    this.cutoffBannerEl.hidden = true;
    this.cutoffReasonEl = document.createElement('span');
    const resetCutoffBtn = document.createElement('button');
    resetCutoffBtn.type = 'button';
    resetCutoffBtn.className = 'pf-btn pf-btn--sm';
    resetCutoffBtn.textContent = 'Acknowledge & Reset Cutoff';
    resetCutoffBtn.addEventListener('click', () => {
      this.viewer.resetSafetyCutoff();
    });
    this.cutoffBannerEl.append(this.cutoffReasonEl, resetCutoffBtn);

    // Asset Picker
    this.assetStripEl = document.createElement('div');
    this.assetStripEl.className = 'pf-asset-strip';
    this.assetStripEl.setAttribute('role', 'group');
    this.assetStripEl.setAttribute('aria-label', 'Sample Protected Assets');

    // Stage Frame + Viewer Mount + Overlays
    const stageFrame = document.createElement('div');
    stageFrame.className = 'pf-stage-frame';

    this.viewerMountEl = document.createElement('div');
    this.viewerMountEl.className = 'pf-viewer-mount';

    // Blackout overlay
    this.blackoutOverlayEl = document.createElement('div');
    this.blackoutOverlayEl.className = 'pf-stage-overlay';
    this.blackoutOverlayEl.hidden = true;
    const blackoutTitle = document.createElement('h3');
    blackoutTitle.textContent = 'Optical Shield Engaged — Blackout Active';
    this.blackoutReasonEl = document.createElement('p');
    this.blackoutReasonEl.textContent = 'Window focus lost or capture shortcut detected.';
    this.blackoutOverlayEl.append(blackoutTitle, this.blackoutReasonEl);

    // Session Revoked overlay
    this.revokedOverlayEl = document.createElement('div');
    this.revokedOverlayEl.className = 'pf-stage-overlay';
    this.revokedOverlayEl.hidden = true;
    const revokedTitle = document.createElement('h3');
    revokedTitle.textContent = 'Session Revoked by Security Telemetry';
    this.revokedReasonEl = document.createElement('p');
    this.revokedReasonEl.textContent =
      'Tamper threshold exceeded or severe extraction attempt detected.';
    const newSessionBtn = document.createElement('button');
    newSessionBtn.type = 'button';
    newSessionBtn.className = 'pf-btn pf-btn--primary';
    newSessionBtn.textContent = 'New Session';
    newSessionBtn.addEventListener('click', () => {
      void this.startNewSession();
    });
    this.revokedOverlayEl.append(revokedTitle, this.revokedReasonEl, newSessionBtn);

    stageFrame.append(this.viewerMountEl, this.blackoutOverlayEl, this.revokedOverlayEl);
    this.stageFrameEl = stageFrame;

    // Protection Controls Grid
    const controlsGrid = document.createElement('div');
    controlsGrid.className = 'pf-controls-grid';

    // Mode Selector
    const modeField = document.createElement('div');
    modeField.className = 'pf-field pf-field--full';
    const modeLabel = document.createElement('label');
    modeLabel.className = 'pf-field-label';
    modeLabel.htmlFor = 'pf-mode-select';
    modeLabel.textContent = 'Protection Mode';

    this.modeSelectEl = document.createElement('select');
    this.modeSelectEl.id = 'pf-mode-select';
    this.modeSelectEl.className = 'pf-select';
    for (const modeId of MODE_ORDER) {
      const preset = MODE_PRESETS[modeId];
      const opt = document.createElement('option');
      opt.value = preset.id;
      opt.textContent = `${preset.label} — ${preset.badge}`;
      this.modeSelectEl.appendChild(opt);
    }
    this.modeSelectEl.addEventListener('change', () => {
      void this.handleModeSelect(this.modeSelectEl.value as DemoProtectionMode);
    });
    modeField.append(modeLabel, this.modeSelectEl);

    // Alpha L slider
    const alphaLField = document.createElement('div');
    alphaLField.className = 'pf-field';
    const alphaLLabel = document.createElement('label');
    alphaLLabel.className = 'pf-field-label';
    alphaLLabel.htmlFor = 'pf-alpha-l';
    const alphaLTitle = document.createElement('span');
    alphaLTitle.textContent = 'Luminance Strength (αL)';
    this.alphaLValEl = document.createElement('span');
    this.alphaLValEl.className = 'pf-field-val';
    alphaLLabel.append(alphaLTitle, this.alphaLValEl);

    this.alphaLInputEl = document.createElement('input');
    this.alphaLInputEl.id = 'pf-alpha-l';
    this.alphaLInputEl.type = 'range';
    this.alphaLInputEl.className = 'pf-range';
    this.alphaLInputEl.min = '0';
    this.alphaLInputEl.max = '1';
    this.alphaLInputEl.step = '0.02';
    this.alphaLInputEl.addEventListener('change', () => {
      void this.handleSliderChange('alphaL', Number(this.alphaLInputEl.value));
    });
    this.alphaLInputEl.addEventListener('input', () => {
      this.alphaLValEl.textContent = Number(this.alphaLInputEl.value).toFixed(2);
    });

    this.alphaLHintEl = document.createElement('span');
    this.alphaLHintEl.className = 'pf-field-hint';
    this.alphaLHintEl.textContent = 'WCAG cap at 60 Hz: 0.30 (consent gate > 0.10)';
    alphaLField.append(alphaLLabel, this.alphaLInputEl, this.alphaLHintEl);

    // Alpha C slider
    const alphaCField = document.createElement('div');
    alphaCField.className = 'pf-field';
    const alphaCLabel = document.createElement('label');
    alphaCLabel.className = 'pf-field-label';
    alphaCLabel.htmlFor = 'pf-alpha-c';
    const alphaCTitle = document.createElement('span');
    alphaCTitle.textContent = 'Chromatic Metamer (αC)';
    this.alphaCValEl = document.createElement('span');
    this.alphaCValEl.className = 'pf-field-val';
    alphaCLabel.append(alphaCTitle, this.alphaCValEl);

    this.alphaCInputEl = document.createElement('input');
    this.alphaCInputEl.id = 'pf-alpha-c';
    this.alphaCInputEl.type = 'range';
    this.alphaCInputEl.className = 'pf-range';
    this.alphaCInputEl.min = '0';
    this.alphaCInputEl.max = '1';
    this.alphaCInputEl.step = '0.05';
    this.alphaCInputEl.addEventListener('change', () => {
      void this.handleSliderChange('alphaC', Number(this.alphaCInputEl.value));
    });
    this.alphaCInputEl.addEventListener('input', () => {
      this.alphaCValEl.textContent = Number(this.alphaCInputEl.value).toFixed(2);
    });

    const alphaCHint = document.createElement('span');
    alphaCHint.className = 'pf-field-hint';
    alphaCHint.textContent = 'Rec.709 isoluminant Blue–Yellow S-cone axis (ΔY = 0)';
    alphaCField.append(alphaCLabel, this.alphaCInputEl, alphaCHint);

    // Share count selector (for zero-leakage-crypto)
    this.shareCountFieldEl = document.createElement('div');
    this.shareCountFieldEl.className = 'pf-field';
    const scLabel = document.createElement('label');
    scLabel.className = 'pf-field-label';
    scLabel.htmlFor = 'pf-share-count';
    scLabel.textContent = 'Crypto Share Count (N)';

    this.shareCountSelectEl = document.createElement('select');
    this.shareCountSelectEl.id = 'pf-share-count';
    this.shareCountSelectEl.className = 'pf-select';
    const opt2 = document.createElement('option');
    opt2.value = '2';
    opt2.textContent = '2 Shares (pedestal a = 1/3)';
    const opt3 = document.createElement('option');
    opt3.value = '3';
    opt3.textContent = '3 Shares (pedestal a = 2/5)';
    this.shareCountSelectEl.append(opt2, opt3);
    this.shareCountSelectEl.addEventListener('change', () => {
      const count = Number(this.shareCountSelectEl.value) === 3 ? 3 : 2;
      void this.applyConfigUpdate({ ...this.config, shareCount: count });
    });

    const scHint = document.createElement('span');
    scHint.className = 'pf-field-hint';
    scHint.textContent = 'Active for Zero-Leakage Visual Cryptography mode.';
    this.shareCountFieldEl.append(scLabel, this.shareCountSelectEl, scHint);

    controlsGrid.append(
      modeField,
      alphaLField,
      alphaCField,
      this.shareCountFieldEl,
    );

    const shieldPanel = this.buildShieldControls();

    this.modeDescEl = document.createElement('p');
    this.modeDescEl.className = 'pf-mode-desc';

    body.append(
      this.offlineBannerEl,
      this.cutoffBannerEl,
      this.assetStripEl,
      stageFrame,
      shieldPanel,
      controlsGrid,
      this.modeDescEl,
    );

    panel.append(header, body);
    this.container.appendChild(panel);
  }

  private buildToggle(
    id: string,
    title: string,
    hint: string,
    onChange: (checked: boolean) => void,
  ): { row: HTMLLabelElement; input: HTMLInputElement; hint: HTMLElement } {
    const row = document.createElement('label');
    row.className = 'pf-toggle';
    row.htmlFor = id;

    const input = document.createElement('input');
    input.type = 'checkbox';
    input.id = id;
    input.className = 'pf-toggle-input';
    input.setAttribute('role', 'switch');
    input.addEventListener('change', () => onChange(input.checked));

    const track = document.createElement('span');
    track.className = 'pf-toggle-track';
    track.setAttribute('aria-hidden', 'true');

    const text = document.createElement('span');
    text.className = 'pf-toggle-text';
    const titleEl = document.createElement('span');
    titleEl.className = 'pf-toggle-title';
    titleEl.textContent = title;
    const hintEl = document.createElement('span');
    hintEl.className = 'pf-field-hint';
    hintEl.textContent = hint;
    text.append(titleEl, hintEl);

    row.append(input, track, text);
    return { row, input, hint: hintEl };
  }

  private buildShieldControls(): HTMLElement {
    const wrap = document.createElement('div');
    wrap.className = 'pf-shield-panel';
    wrap.setAttribute('role', 'group');
    wrap.setAttribute('aria-label', 'Anti-Recording & Mobile Shield Controls');

    const head = document.createElement('div');
    head.className = 'pf-field-label';
    const headTitle = document.createElement('span');
    headTitle.textContent = 'Anti-Recording & Mobile Shield';
    const headBadge = document.createElement('span');
    headBadge.className = 'pf-pill pf-pill--emerald';
    headBadge.textContent = '< 1 ms LOCAL BLACKOUT';
    head.append(headTitle, headBadge);

    const grid = document.createElement('div');
    grid.className = 'pf-shield-grid';

    const attention = this.buildToggle(
      'pf-attention-lock',
      'Attention-Lock (Pointer-Leave Blackout)',
      'Instant < 1 ms #000 GPU wipe whenever the cursor leaves the viewport to reach a screen recorder.',
      (checked) => this.setShieldFlag('attentionLock', checked),
    );
    this.attentionToggleEl = attention.input;

    const touch = this.buildToggle(
      'pf-touch-hold',
      'Touch-Hold Reveal (Mobile Shield)',
      'Image shows only while a finger is pressed; release / cancel blacks out in < 1 ms. Defaults ON for touch devices.',
      (checked) => {
        this.touchHoldTouchedByUser = true;
        this.setShieldFlag('touchHoldReveal', checked);
      },
    );
    this.touchHoldToggleEl = touch.input;
    this.touchHoldHintEl = touch.hint;

    const aperture = this.buildToggle(
      'pf-aperture',
      'Optical Aperture Lens',
      'Only a small circular lens following your cursor / finger is rendered; the rest stays #000.',
      (checked) => this.setShieldFlag('apertureEnabled', checked),
    );
    this.apertureToggleEl = aperture.input;

    const phase = this.buildToggle(
      'pf-phase-shuffle',
      'Anti-Recording Phase Shuffle',
      'Zero-DC balanced pair shuffle aliases 30/60 fps screen recorders.',
      (checked) => this.setShieldFlag('randomizedPhase', checked),
    );
    this.phaseToggleEl = phase.input;

    // Aperture radius slider
    const radiusField = document.createElement('div');
    radiusField.className = 'pf-field pf-shield-radius';
    const radiusLabel = document.createElement('label');
    radiusLabel.className = 'pf-field-label';
    radiusLabel.htmlFor = 'pf-aperture-radius';
    const radiusTitle = document.createElement('span');
    radiusTitle.textContent = 'Aperture Lens Radius';
    this.apertureRadiusValEl = document.createElement('span');
    this.apertureRadiusValEl.className = 'pf-field-val';
    radiusLabel.append(radiusTitle, this.apertureRadiusValEl);

    this.apertureRadiusEl = document.createElement('input');
    this.apertureRadiusEl.id = 'pf-aperture-radius';
    this.apertureRadiusEl.type = 'range';
    this.apertureRadiusEl.className = 'pf-range';
    this.apertureRadiusEl.min = String(APERTURE_RADIUS_MIN);
    this.apertureRadiusEl.max = String(APERTURE_RADIUS_MAX);
    this.apertureRadiusEl.step = '0.01';
    this.apertureRadiusEl.value = String(APERTURE_RADIUS_DEFAULT);
    this.apertureRadiusEl.addEventListener('input', () => {
      const radius = clampApertureRadius(Number(this.apertureRadiusEl.value));
      this.apertureRadiusValEl.textContent = radius.toFixed(2);
      this.config = { ...this.config, apertureRadius: radius };
      this.viewer.setAperture(Boolean(this.config.apertureEnabled), radius);
    });
    radiusField.append(radiusLabel, this.apertureRadiusEl);

    grid.append(attention.row, touch.row, aperture.row, phase.row, radiusField);
    wrap.append(head, grid);
    return wrap;
  }

  private setShieldFlag(
    flag: 'attentionLock' | 'touchHoldReveal' | 'apertureEnabled' | 'randomizedPhase',
    enabled: boolean,
  ): void {
    this.config = { ...this.config, [flag]: enabled };
    switch (flag) {
      case 'attentionLock':
        this.viewer.setAttentionLock(enabled);
        break;
      case 'touchHoldReveal':
        this.viewer.setTouchHoldReveal(enabled);
        break;
      case 'apertureEnabled':
        this.viewer.setAperture(
          enabled,
          clampApertureRadius(this.config.apertureRadius ?? APERTURE_RADIUS_DEFAULT),
        );
        break;
      case 'randomizedPhase':
        this.viewer.setRandomizedPhase(enabled);
        break;
    }
    this.syncShieldControls();
  }

  private syncShieldControls(): void {
    this.attentionToggleEl.checked = Boolean(this.config.attentionLock);
    this.touchHoldToggleEl.checked = Boolean(this.config.touchHoldReveal);
    this.apertureToggleEl.checked = Boolean(this.config.apertureEnabled);
    this.phaseToggleEl.checked = this.config.randomizedPhase !== false;
    const radius = clampApertureRadius(this.config.apertureRadius ?? APERTURE_RADIUS_DEFAULT);
    this.apertureRadiusEl.value = String(radius);
    this.apertureRadiusValEl.textContent = radius.toFixed(2);
    this.apertureRadiusEl.disabled = !this.config.apertureEnabled;

    // Finger drags must move the optical lens / hold-reveal instead of scrolling the page.
    const touchAction = stageTouchAction(
      Boolean(this.config.touchHoldReveal),
      Boolean(this.config.apertureEnabled),
    );
    this.stageFrameEl.dataset.touchLock = touchAction === 'none' ? 'true' : 'false';
    this.stageFrameEl.style.touchAction = touchAction;
  }

  private mountViewer(reducedMotion: boolean): void {
    this.viewer = new PhantomFrameViewer(this.viewerMountEl, {
      apiBaseUrl: '',
      allowDiagnosticFreeze: true,
      safeMode: this.config.safeMode,
      reducedMotion,
      attentionLock: this.config.attentionLock,
      touchHoldReveal: this.config.touchHoldReveal,
      apertureEnabled: this.config.apertureEnabled,
      apertureRadius: this.config.apertureRadius,
      randomizedPhase: this.config.randomizedPhase,
      onStatusChange: (status) => this.handleViewerStatus(status),
      onTamper: (ev) => this.onTamperCb?.(ev),
    });
  }

  private async fetchAssets(): Promise<void> {
    try {
      const res = await fetch('/api/assets', { cache: 'no-store' });
      if (!res.ok) {
        throw new Error(`HTTP ${res.status}`);
      }
      const data = (await res.json()) as { assets?: AssetInfo[] };
      if (Array.isArray(data.assets) && data.assets.length > 0) {
        this.assets = data.assets;
        this.serverOffline = false;
        this.offlineBannerEl.hidden = true;
        if (!this.assets.some((a) => a.id === this.selectedAssetId)) {
          this.selectedAssetId = this.assets[0].id;
        }
        return;
      }
      throw new Error('Empty asset list');
    } catch {
      this.assets = OFFLINE_FALLBACK_ASSETS;
      this.serverOffline = true;
      this.offlineBannerEl.hidden = false;
    }
  }

  private renderAssetButtons(): void {
    this.assetStripEl.innerHTML = '';
    for (const asset of this.assets) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'pf-asset-btn';
      btn.setAttribute('aria-pressed', String(asset.id === this.selectedAssetId));
      btn.title = asset.description;

      const title = document.createElement('span');
      title.className = 'pf-asset-title';
      title.textContent = asset.title;

      const meta = document.createElement('span');
      meta.className = 'pf-asset-meta mono';
      meta.textContent = `${asset.id} · ${asset.width}×${asset.height}`;

      btn.append(title, meta);
      btn.addEventListener('click', () => {
        if (asset.id === this.selectedAssetId && !this.serverOffline) return;
        this.selectedAssetId = asset.id;
        this.renderAssetButtons();
        this.onAssetChangeCb?.(asset.id);
        void this.loadSelectedAsset();
      });

      this.assetStripEl.appendChild(btn);
    }
  }

  private async loadSelectedAsset(): Promise<void> {
    try {
      this.stagePillEl.className = 'pf-pill pf-pill--cyan';
      this.stagePillEl.textContent = 'LOADING STREAM…';
      await this.viewer.load(this.selectedAssetId, this.config);
      this.serverOffline = false;
      this.offlineBannerEl.hidden = true;
    } catch {
      this.serverOffline = true;
      this.offlineBannerEl.hidden = false;
      this.stagePillEl.className = 'pf-pill pf-pill--amber';
      this.stagePillEl.textContent = 'SERVER OFFLINE';
    }
  }

  private async handleModeSelect(nextMode: DemoProtectionMode): Promise<void> {
    const preset = MODE_PRESETS[nextMode];
    const nextCfg: ShareConfig = {
      ...this.config,
      mode: nextMode,
      safeMode: nextMode === 'safe-static',
      alphaL: preset.defaultAlphaL,
      alphaC: preset.defaultAlphaC,
    };

    if (requiresConsentGate(nextCfg) && !this.consentGranted) {
      const allowed = await this.requestConsent(nextCfg);
      if (!allowed) {
        this.syncControlsFromConfig();
        return;
      }
      this.consentGranted = true;
    }

    if (nextMode === 'safe-static') {
      await this.setSafeStatic(true);
      return;
    }

    this.config = nextCfg;
    this.syncControlsFromConfig();
    await this.applyConfigUpdate(nextCfg);
  }

  private async handleSliderChange(field: 'alphaL' | 'alphaC', value: number): Promise<void> {
    const nextCfg: ShareConfig = {
      ...this.config,
      [field]: value,
    };

    if (field === 'alphaL' && requiresConsentGate(nextCfg) && !this.consentGranted) {
      const allowed = await this.requestConsent(nextCfg);
      if (!allowed) {
        this.syncControlsFromConfig();
        return;
      }
      this.consentGranted = true;
    }

    this.config = nextCfg;
    this.syncControlsFromConfig();
    await this.applyConfigUpdate(nextCfg);
  }

  private async applyConfigUpdate(nextCfg: ShareConfig): Promise<void> {
    try {
      await this.viewer.updateConfig(nextCfg);
      this.serverOffline = false;
      this.offlineBannerEl.hidden = true;
    } catch {
      this.serverOffline = true;
      this.offlineBannerEl.hidden = false;
    }
  }

  private syncControlsFromConfig(): void {
    const mode: DemoProtectionMode = this.config.safeMode
      ? 'safe-static'
      : toDemoMode(this.config.mode);
    const preset = MODE_PRESETS[mode];

    this.modeSelectEl.value = mode;
    this.modeDescEl.textContent = preset.description;

    this.alphaLInputEl.value = String(this.config.alphaL);
    this.alphaLValEl.textContent = this.config.alphaL.toFixed(2);
    this.alphaLInputEl.disabled =
      mode === 'chromatic-metamer' || mode === 'safe-static' || mode === 'drm-loop';

    this.alphaCInputEl.value = String(this.config.alphaC);
    this.alphaCValEl.textContent = this.config.alphaC.toFixed(2);
    this.alphaCInputEl.disabled = mode === 'safe-static' || mode === 'drm-loop';

    this.shareCountSelectEl.value = String(this.config.shareCount === 3 ? 3 : 2);
    this.shareCountSelectEl.disabled = mode !== 'zero-leakage-crypto';
    this.shareCountFieldEl.style.opacity = mode === 'zero-leakage-crypto' ? '1' : '0.58';

    this.syncShieldControls();
  }

  private handleViewerStatus(status: ViewerStatus): void {
    // Mobile Shield: Touch-Hold Reveal auto-defaults ON for touch devices (user choice wins afterwards).
    if (status.isTouchDevice && this.viewer) {
      this.touchHoldHintEl.textContent =
        'Touch device detected — Touch-Hold Reveal is ON by default. Press & hold to reveal; release blacks out in < 1 ms.';
      if (!this.touchDefaultApplied && !this.touchHoldTouchedByUser) {
        this.touchDefaultApplied = true;
        if (!status.touchHoldReveal) {
          this.setShieldFlag('touchHoldReveal', true);
        }
      }
    }

    // Update WCAG luminance ceiling hint from live measured bucketHz
    const maxAlphaL = getMaxAlphaLForBucket(status.safety.bucketHz);
    this.alphaLHintEl.textContent = `WCAG cap at ${status.safety.bucketHz} Hz: ${maxAlphaL.toFixed(2)} (consent gate > 0.10)`;

    // Status pill
    if (status.revoked) {
      this.stagePillEl.className = 'pf-pill pf-pill--red';
      this.stagePillEl.textContent = 'SESSION REVOKED';
    } else if (status.blackout) {
      this.stagePillEl.className = 'pf-pill pf-pill--amber';
      this.stagePillEl.textContent = 'BLACKOUT ACTIVE';
    } else if (status.state === 'loading') {
      this.stagePillEl.className = 'pf-pill pf-pill--cyan';
      this.stagePillEl.textContent = 'LOADING STREAM…';
    } else if (status.state === 'drm-active') {
      this.stagePillEl.className = 'pf-pill pf-pill--emerald';
      this.stagePillEl.textContent = `DRM LOOP · ${status.securityTier}`;
    } else if (status.mode === 'safe-static' || status.safety.safeModeActive) {
      this.stagePillEl.className = 'pf-pill pf-pill--emerald';
      this.stagePillEl.textContent = 'SAFE STATIC MODE';
    } else if (status.state === 'active') {
      this.stagePillEl.className = 'pf-pill pf-pill--cyan';
      this.stagePillEl.textContent = `ACTIVE · ${status.mode.toUpperCase()} · EPOCH ${status.epoch}`;
    } else if (status.state === 'error') {
      this.stagePillEl.className = 'pf-pill pf-pill--amber';
      this.stagePillEl.textContent = 'OFFLINE / ERROR';
    }

    // Blackout overlay
    this.blackoutOverlayEl.hidden = !status.blackout || status.revoked;
    if (status.blackoutReason) {
      this.blackoutReasonEl.textContent = `Shield trigger: ${status.blackoutReason}`;
    }

    // Revocation overlay
    this.revokedOverlayEl.hidden = !status.revoked;
    if (status.revokeReason) {
      this.revokedReasonEl.textContent = status.revokeReason;
    }

    // Seizure-band auto-cutoff banner
    this.cutoffBannerEl.hidden = !status.safety.seizureCutoffTriggered;
    if (status.safety.seizureCutoffTriggered) {
      this.cutoffReasonEl.textContent =
        status.safety.reason ?? 'Seizure-band auto-cutoff engaged — luminance modulation forced to 0.';
    }

    this.onStatusChangeCb(status);
  }
}
