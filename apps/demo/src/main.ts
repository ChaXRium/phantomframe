import './style.css';
import type { ShareConfig } from '@phantomframe/shared';
import type { ViewerStatus } from '@phantomframe/client-sdk';
import {
  HONEST_THREAT_MODEL,
  MODE_PRESETS,
  toDemoMode,
  detectReducedMotionPreference,
} from './demo-helpers.js';
import { ViewerStageController } from './components/viewer-stage.js';
import { SecurityHudController } from './components/security-hud.js';
import { AttackSimulatorController } from './components/attack-simulator.js';

function createConsentDialog(): {
  dialog: HTMLDialogElement;
  requestConsent: (cfg: ShareConfig) => Promise<boolean>;
} {
  const dialog = document.createElement('dialog');
  dialog.className = 'pf-dialog';
  dialog.setAttribute('aria-labelledby', 'pf-consent-title');

  const head = document.createElement('div');
  head.className = 'pf-dialog-head';
  const h2 = document.createElement('h2');
  h2.id = 'pf-consent-title';
  h2.textContent = 'Photosensitivity Safety Notice — Opt-In Required';
  head.appendChild(h2);

  const body = document.createElement('div');
  body.className = 'pf-dialog-body';

  const summaryEl = document.createElement('p');
  summaryEl.style.margin = '0';

  const list = document.createElement('ul');
  const items = [
    'This mode introduces high-frequency temporal luminance modulation (αL > 0.10) across consecutive display frames.',
    'Do not enable if you or anyone viewing your screen has photosensitive epilepsy or sensitivity to high-frequency visual flicker.',
    'WCAG 2.3.1 / ISO 9241-391 guards remain active: red-flash guard enforced, αL capped by display refresh bucket, and automatic seizure-band cutoff latches if refresh drops below 55 Hz or frame drops exceed 8%.',
    'Press Escape (Esc) or click "Safe Static Mode (Esc)" in the top header at any instant to disable all temporal modulation immediately.',
  ];
  for (const text of items) {
    const li = document.createElement('li');
    li.textContent = text;
    list.appendChild(li);
  }
  body.append(summaryEl, list);

  const foot = document.createElement('div');
  foot.className = 'pf-dialog-foot';

  const cancelBtn = document.createElement('button');
  cancelBtn.type = 'button';
  cancelBtn.className = 'pf-btn';
  cancelBtn.textContent = 'Stay in WCAG-Safe Mode';

  const confirmBtn = document.createElement('button');
  confirmBtn.type = 'button';
  confirmBtn.className = 'pf-btn pf-btn--amber';
  confirmBtn.textContent = 'I Understand — Activate Mode';

  foot.append(cancelBtn, confirmBtn);
  dialog.append(head, body, foot);

  let pendingResolve: ((accepted: boolean) => void) | null = null;

  const finish = (accepted: boolean): void => {
    if (dialog.open) {
      dialog.close(accepted ? 'accept' : 'cancel');
    }
    const resolve = pendingResolve;
    pendingResolve = null;
    resolve?.(accepted);
  };

  cancelBtn.addEventListener('click', () => finish(false));
  confirmBtn.addEventListener('click', () => finish(true));
  dialog.addEventListener('cancel', (ev) => {
    ev.preventDefault();
    finish(false);
  });

  const requestConsent = (cfg: ShareConfig): Promise<boolean> => {
    const preset = MODE_PRESETS[toDemoMode(cfg.mode)];
    summaryEl.textContent = `You requested "${preset.label}" (αL = ${cfg.alphaL.toFixed(2)}, αC = ${cfg.alphaC.toFixed(2)}). Please confirm before activating luminance modulation:`;

    if (pendingResolve) {
      pendingResolve(false);
      pendingResolve = null;
    }

    return new Promise<boolean>((resolve) => {
      pendingResolve = resolve;
      if (typeof dialog.showModal === 'function') {
        dialog.showModal();
      } else {
        dialog.setAttribute('open', '');
      }
      cancelBtn.focus();
    });
  };

  return { dialog, requestConsent };
}

function buildThreatModelSection(): HTMLElement {
  const panel = document.createElement('section');
  panel.className = 'pf-panel';
  panel.setAttribute('aria-label', 'Honest Threat Model Matrix');

  const header = document.createElement('div');
  header.className = 'pf-panel-header';
  const titleWrap = document.createElement('div');
  const title = document.createElement('h2');
  title.className = 'pf-panel-title';
  title.textContent = 'Honest Threat Model & Security Boundaries';
  const sub = document.createElement('p');
  sub.className = 'pf-panel-subtitle';
  sub.textContent =
    'Transparent breakdown of what temporal visual cryptography, hardened WebGL2, instant local blackout shields, and Hardware DRM can and cannot stop — on desktop, screen recorders, and mobile.';
  titleWrap.append(title, sub);

  const badge = document.createElement('span');
  badge.className = 'pf-pill pf-pill--emerald';
  badge.textContent = 'NO SECURITY THEATER';
  header.append(titleWrap, badge);

  const wrap = document.createElement('div');
  wrap.className = 'pf-table-wrap';

  const table = document.createElement('table');
  table.className = 'pf-table';

  const thead = document.createElement('thead');
  const headRow = document.createElement('tr');
  for (const heading of [
    'Attack Vector',
    'Temporal Visual Crypto Alone',
    '+ WebGL2 / Local Blackout / DRM Layers',
    'Honest Reality & Limitations',
  ]) {
    const th = document.createElement('th');
    th.textContent = heading;
    headRow.appendChild(th);
  }
  thead.appendChild(headRow);

  const tbody = document.createElement('tbody');
  for (const row of HONEST_THREAT_MODEL) {
    const tr = document.createElement('tr');
    const c1 = document.createElement('td');
    c1.style.fontWeight = '600';
    c1.textContent = row.vector;

    const c2 = document.createElement('td');
    c2.textContent = row.temporalLayer;

    const c3 = document.createElement('td');
    c3.textContent = row.fullStackLayer;

    const c4 = document.createElement('td');
    c4.style.color = 'var(--text-secondary)';
    c4.textContent = row.honestReality;

    tr.append(c1, c2, c3, c4);
    tbody.appendChild(tr);
  }

  table.append(thead, tbody);
  wrap.appendChild(table);
  panel.append(header, wrap);
  return panel;
}

function bootstrap(): void {
  const root = document.getElementById('app');
  if (!root) return;

  const initialReducedMotion = detectReducedMotionPreference();

  const shell = document.createElement('div');
  shell.className = 'pf-shell';

  // --------------------------------------------------------------------------
  // Sticky Command Header
  // --------------------------------------------------------------------------
  const header = document.createElement('header');
  header.className = 'pf-header';

  const headerInner = document.createElement('div');
  headerInner.className = 'pf-header-inner';

  const brand = document.createElement('div');
  brand.className = 'pf-brand';
  const logo = document.createElement('div');
  logo.className = 'pf-logo mono';
  logo.textContent = 'PF';
  const brandText = document.createElement('div');
  const h1 = document.createElement('h1');
  h1.className = 'pf-brand-title';
  h1.textContent = 'PhantomFrame';
  const sub = document.createElement('p');
  sub.className = 'pf-brand-sub';
  sub.textContent = 'Anti-Screenshot & Anti-Scrape Optical Shield Lab';
  brandText.append(h1, sub);
  brand.append(logo, brandText);

  const actions = document.createElement('div');
  actions.className = 'pf-header-actions';

  const headerHzPill = document.createElement('span');
  headerHzPill.className = 'pf-pill pf-pill--cyan mono';
  headerHzPill.textContent = '60 Hz';

  const headerTierPill = document.createElement('span');
  headerTierPill.className = 'pf-pill';
  headerTierPill.textContent = initialReducedMotion ? 'SAFE_STATIC' : 'WEBGL_TEMPORAL';

  const killSwitchBtn = document.createElement('button');
  killSwitchBtn.type = 'button';
  killSwitchBtn.className = 'pf-killswitch';
  killSwitchBtn.setAttribute('aria-pressed', String(initialReducedMotion));
  const killLabel = document.createElement('span');
  killLabel.textContent = initialReducedMotion
    ? 'Safe Static Mode: ON'
    : 'Safe Static Mode';
  const kbd = document.createElement('kbd');
  kbd.className = 'pf-kbd';
  kbd.textContent = 'Esc';
  killSwitchBtn.append(killLabel, kbd);

  actions.append(headerHzPill, headerTierPill, killSwitchBtn);
  headerInner.append(brand, actions);
  header.appendChild(headerInner);

  // --------------------------------------------------------------------------
  // Main Workspace Containers
  // --------------------------------------------------------------------------
  const main = document.createElement('main');
  main.className = 'pf-main';

  const labGrid = document.createElement('div');
  labGrid.className = 'pf-lab-grid';
  const viewerContainer = document.createElement('div');
  const hudContainer = document.createElement('div');
  labGrid.append(viewerContainer, hudContainer);

  const simulatorContainer = document.createElement('div');
  const threatSection = buildThreatModelSection();

  main.append(labGrid, simulatorContainer, threatSection);

  const footer = document.createElement('footer');
  footer.className = 'pf-footer';
  footer.textContent =
    'PhantomFrame (MIT) — Open-source linear-light temporal visual cryptography, hardened WebGL2 rendering, and isomorphic CENC/EME DRM lab.';

  const { dialog, requestConsent } = createConsentDialog();

  shell.append(header, main, footer, dialog);
  root.innerHTML = '';
  root.appendChild(shell);

  // --------------------------------------------------------------------------
  // Mount Controllers
  // --------------------------------------------------------------------------
  const hud = new SecurityHudController({ container: hudContainer });

  let simulator: AttackSimulatorController | null = null;

  const updateHeaderFromStatus = (status: ViewerStatus): void => {
    const hz = Number.isFinite(status.safety.measuredHz)
      ? Math.round(status.safety.measuredHz)
      : 60;
    headerHzPill.textContent = `${hz} Hz · ${status.safety.bucketHz}Hz bucket`;

    const isSafe = status.mode === 'safe-static' || status.safety.safeModeActive;
    killSwitchBtn.setAttribute('aria-pressed', String(isSafe));
    killLabel.textContent = isSafe ? 'Safe Static Mode: ON' : 'Safe Static Mode';

    headerTierPill.textContent = status.securityTier;
    headerTierPill.className =
      status.securityTier === 'HARDWARE_DRM' || status.securityTier === 'SAFE_STATIC'
        ? 'pf-pill pf-pill--emerald'
        : status.securityTier === 'WEBGL_TEMPORAL'
          ? 'pf-pill pf-pill--cyan'
          : 'pf-pill pf-pill--amber';
  };

  const stage = new ViewerStageController({
    container: viewerContainer,
    reducedMotion: initialReducedMotion,
    requestConsent,
    onStatusChange: (status) => {
      updateHeaderFromStatus(status);
      hud.update(status);
      simulator?.onViewerStatus(status);
    },
  });

  simulator = new AttackSimulatorController({
    container: simulatorContainer,
    getViewer: () => stage.getViewer(),
    getAssetId: () => stage.getSelectedAssetId(),
  });

  // Kill-switch button toggle
  killSwitchBtn.addEventListener('click', () => {
    const nextSafe = !stage.isSafeStaticActive();
    void stage.setSafeStatic(nextSafe);
  });

  // Global Escape emergency kill-switch (always immediately activates Safe Static Mode)
  window.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape' && !dialog.open) {
      if (!stage.isSafeStaticActive()) {
        void stage.setSafeStatic(true);
      }
    }
  });

  // Live prefers-reduced-motion media query listener
  if (typeof window.matchMedia === 'function') {
    const mq = window.matchMedia('(prefers-reduced-motion: reduce)');
    const onMqChange = (ev: MediaQueryListEvent): void => {
      void stage.handleReducedMotionChange(ev.matches);
    };
    if (typeof mq.addEventListener === 'function') {
      mq.addEventListener('change', onMqChange);
    }
  }

  window.addEventListener('beforeunload', () => {
    simulator?.destroy();
    stage.destroy();
  });

  void stage.init();
}

bootstrap();
