import type { DrmCapabilityReport } from '@phantomframe/shared';
import { getMaxAlphaLForBucket } from '@phantomframe/perception';
import { probeDrmCapabilities } from '@phantomframe/drm';
import type { ViewerStatus } from '@phantomframe/client-sdk';
import {
  buildShieldPills,
  formatBlackoutLatency,
  formatServerSplitTime,
  formatTime,
  formatWirePayload,
  type ShieldPillState,
} from '../demo-helpers.js';

export interface SecurityHudOptions {
  container: HTMLElement;
}

export class SecurityHudController {
  private readonly container: HTMLElement;
  private initialDrmReport: DrmCapabilityReport | null = null;

  // DOM references
  private tierPillEl!: HTMLElement;
  private hzValEl!: HTMLElement;
  private hzSubEl!: HTMLElement;
  private dropValEl!: HTMLElement;
  private cutoffSubEl!: HTMLElement;
  private drmTierValEl!: HTMLElement;
  private drmGuaranteeBadgeEl!: HTMLElement;
  private drmSubEl!: HTMLElement;
  private drmListEl!: HTMLElement;
  private transportValEl!: HTMLElement;
  private transportSubEl!: HTMLElement;
  private sessionValEl!: HTMLElement;
  private forensicValEl!: HTMLElement;
  private splitTimeValEl!: HTMLElement;
  private wirePayloadValEl!: HTMLElement;
  private blackoutLatencyValEl!: HTMLElement;
  private shieldPillsEl!: HTMLElement;
  private tamperCountEl!: HTMLElement;
  private tamperLogEl!: HTMLElement;

  constructor(opts: SecurityHudOptions) {
    this.container = opts.container;
    this.renderShell();
    void this.probeInitialDrm();
  }

  private async probeInitialDrm(): Promise<void> {
    try {
      const report = await probeDrmCapabilities();
      this.initialDrmReport = report;
      this.renderDrmSection(report);
    } catch {
      // Non-EME environments will show fallback message
    }
  }

  update(status: ViewerStatus): void {
    // Header tier pill
    const tierClass =
      status.securityTier === 'HARDWARE_DRM' || status.securityTier === 'SAFE_STATIC'
        ? 'pf-pill--emerald'
        : status.securityTier === 'WEBGL_TEMPORAL'
          ? 'pf-pill--cyan'
          : 'pf-pill--amber';
    this.tierPillEl.className = `pf-pill ${tierClass}`;
    this.tierPillEl.textContent = status.securityTier;

    // Measured Display Hz + Refresh Bucket
    const measured = Number.isFinite(status.safety.measuredHz)
      ? status.safety.measuredHz.toFixed(1)
      : '60.0';
    const maxAlpha = getMaxAlphaLForBucket(status.safety.bucketHz);
    this.hzValEl.textContent = `${measured} Hz`;
    this.hzSubEl.textContent = `Bucket: ${status.safety.bucketHz} Hz · WCAG max αL = ${maxAlpha.toFixed(2)}`;

    // Rolling Frame Drop Rate + Seizure-Band Auto-Cutoff
    const dropPct = (status.safety.dropRate * 100).toFixed(1);
    this.dropValEl.textContent = `${dropPct}%`;
    if (status.safety.seizureCutoffTriggered) {
      this.dropValEl.style.color = '#fca5a5';
      this.cutoffSubEl.textContent = `CUTOFF TRIGGERED — ${status.safety.reason ?? 'Safe Static latched'}`;
    } else if (status.safety.reducedMotion) {
      this.dropValEl.style.color = '#6ee7b7';
      this.cutoffSubEl.textContent = 'prefers-reduced-motion active · Safe Static enforced';
    } else {
      this.dropValEl.style.color = status.safety.dropRate > 0.05 ? '#fcd34d' : '#6ee7b7';
      this.cutoffSubEl.textContent = 'Seizure-band cutoff armed (<55 Hz or >8% drops)';
    }

    // Hardware DRM / EME Capability
    const drm = status.drmCapabilities ?? this.initialDrmReport;
    if (drm) {
      this.renderDrmSection(drm);
    }

    // Transport
    const transportLabels: Record<ViewerStatus['transport'], string> = {
      websocket: 'WebSocket Binary',
      'http-fallback': 'HTTP Chunk Fallback',
      'drm-mse': 'MSE + EME CENC Video',
      disconnected: 'Disconnected',
    };
    this.transportValEl.textContent = transportLabels[status.transport];
    this.transportSubEl.textContent = status.webglAvailable
      ? `Epoch #${status.epoch} · WebGL2 Hardened Context`
      : 'WebGL2 unavailable in this browser';

    // Hosted performance & zero-lag telemetry
    this.splitTimeValEl.textContent = status.wireStats
      ? formatServerSplitTime(status.wireStats.serverSplitMs)
      : '—';
    this.wirePayloadValEl.textContent = formatWirePayload(status.wireStats);
    this.blackoutLatencyValEl.textContent = formatBlackoutLatency(status.lastBlackoutLatencyMs);
    this.renderShieldPills(status);

    // Active Session ID & Forensic Tag
    this.sessionValEl.textContent = status.sessionId ?? '— (no active session)';
    this.forensicValEl.textContent = status.forensicTag
      ? `Forensic Tag: ${status.forensicTag}`
      : 'Forensic Tag: awaiting handshake';

    // Tamper Event Log
    this.tamperCountEl.textContent = `${status.tamperEvents.length} event${status.tamperEvents.length === 1 ? '' : 's'}`;
    this.renderTamperLog(status);
  }

  private renderShieldPills(status: ShieldPillState): void {
    this.shieldPillsEl.innerHTML = '';
    for (const pill of buildShieldPills(status)) {
      const el = document.createElement('span');
      el.className = pill.active ? 'pf-pill pf-pill--emerald' : 'pf-pill';
      el.dataset.shield = pill.id;
      el.dataset.active = String(pill.active);
      el.textContent = pill.label;
      this.shieldPillsEl.appendChild(el);
    }
  }

  private makePerfRow(label: string, hint: string): { row: HTMLElement; value: HTMLElement } {
    const row = document.createElement('div');
    row.className = 'pf-perf-row';
    const labelEl = document.createElement('span');
    labelEl.className = 'pf-metric-label';
    labelEl.textContent = label;
    const value = document.createElement('span');
    value.className = 'pf-perf-value mono';
    value.textContent = '—';
    const hintEl = document.createElement('span');
    hintEl.className = 'pf-metric-sub';
    hintEl.textContent = hint;
    row.append(labelEl, value, hintEl);
    return { row, value };
  }

  private renderDrmSection(report: DrmCapabilityReport): void {
    this.drmTierValEl.textContent = report.tier;
    if (report.hardwareBlackoutGuaranteed) {
      this.drmGuaranteeBadgeEl.className = 'pf-pill pf-pill--emerald';
      this.drmGuaranteeBadgeEl.textContent = 'HW Blackout: GUARANTEED';
    } else {
      this.drmGuaranteeBadgeEl.className = 'pf-pill pf-pill--amber';
      this.drmGuaranteeBadgeEl.textContent = 'HW Blackout: NOT GUARANTEED';
    }

    this.drmSubEl.textContent = report.keySystem
      ? `Best EME: ${report.keySystem} (${report.robustness ?? 'default'})`
      : 'No EME key system exposed — WebGL2 Temporal Optical Shield active';

    this.drmListEl.innerHTML = '';
    for (const sys of report.supportedSystems) {
      const li = document.createElement('li');
      li.className = 'pf-drm-row';

      const name = document.createElement('span');
      name.className = 'mono';
      name.textContent = `${sys.keySystem} (${sys.robustness})`;

      const badge = document.createElement('span');
      badge.className = sys.supported ? 'pf-pill pf-pill--emerald' : 'pf-pill';
      badge.textContent = sys.supported ? 'YES' : 'NO';

      li.append(name, badge);
      this.drmListEl.appendChild(li);
    }
  }

  private renderTamperLog(status: ViewerStatus): void {
    this.tamperLogEl.innerHTML = '';

    if (status.tamperEvents.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'pf-log-empty';
      empty.textContent =
        'No tamper events recorded. Try PrintScreen, window blur, or the Attack Simulator traps below.';
      this.tamperLogEl.appendChild(empty);
      return;
    }

    const recent = [...status.tamperEvents].reverse().slice(0, 20);
    for (const ev of recent) {
      const row = document.createElement('div');
      row.className = 'pf-log-entry';

      const head = document.createElement('div');
      head.className = 'pf-log-entry-head';
      const typeSpan = document.createElement('span');
      typeSpan.textContent = `[${ev.type}]`;
      const timeSpan = document.createElement('span');
      timeSpan.textContent = formatTime(ev.timestamp);
      head.append(typeSpan, timeSpan);

      row.appendChild(head);

      if (ev.detail) {
        const detail = document.createElement('div');
        detail.className = 'pf-log-entry-detail';
        detail.textContent = ev.detail;
        row.appendChild(detail);
      }

      this.tamperLogEl.appendChild(row);
    }
  }

  private renderShell(): void {
    this.container.innerHTML = '';

    const panel = document.createElement('aside');
    panel.className = 'pf-panel';
    panel.setAttribute('aria-label', 'Live Security Telemetry HUD');

    const header = document.createElement('div');
    header.className = 'pf-panel-header';

    const titleWrap = document.createElement('div');
    const title = document.createElement('h2');
    title.className = 'pf-panel-title';
    title.textContent = 'Security Telemetry HUD';
    const sub = document.createElement('p');
    sub.className = 'pf-panel-subtitle';
    sub.textContent = 'Real-time cadence, performance, shield state, WCAG safety guard, EME probe & tamper feed';
    titleWrap.append(title, sub);

    this.tierPillEl = document.createElement('span');
    this.tierPillEl.className = 'pf-pill pf-pill--cyan';
    this.tierPillEl.textContent = 'PROBING…';

    header.append(titleWrap, this.tierPillEl);

    const body = document.createElement('div');
    body.className = 'pf-panel-body';

    const grid = document.createElement('div');
    grid.className = 'pf-hud-grid';

    // 1. Display Hz card
    const hzCard = document.createElement('div');
    hzCard.className = 'pf-metric-card';
    const hzLabel = document.createElement('span');
    hzLabel.className = 'pf-metric-label';
    hzLabel.textContent = 'Measured Display Hz';
    this.hzValEl = document.createElement('span');
    this.hzValEl.className = 'pf-metric-value';
    this.hzValEl.textContent = '60.0 Hz';
    this.hzSubEl = document.createElement('span');
    this.hzSubEl.className = 'pf-metric-sub';
    this.hzSubEl.textContent = 'Bucket: 60 Hz · calibrating…';
    hzCard.append(hzLabel, this.hzValEl, this.hzSubEl);

    // 2. Frame drop & seizure cutoff card
    const dropCard = document.createElement('div');
    dropCard.className = 'pf-metric-card';
    const dropLabel = document.createElement('span');
    dropLabel.className = 'pf-metric-label';
    dropLabel.textContent = 'Frame Drop Rate';
    this.dropValEl = document.createElement('span');
    this.dropValEl.className = 'pf-metric-value';
    this.dropValEl.textContent = '0.0%';
    this.cutoffSubEl = document.createElement('span');
    this.cutoffSubEl.className = 'pf-metric-sub';
    this.cutoffSubEl.textContent = 'Seizure-band cutoff armed (<55 Hz or >8%)';
    dropCard.append(dropLabel, this.dropValEl, this.cutoffSubEl);

    // 3. Hardware DRM / EME Capability card
    const drmCard = document.createElement('div');
    drmCard.className = 'pf-metric-card pf-metric-card--wide';
    const drmHead = document.createElement('div');
    drmHead.className = 'pf-field-label';
    const drmLabel = document.createElement('span');
    drmLabel.textContent = 'Hardware DRM / EME Capability Tier';
    this.drmGuaranteeBadgeEl = document.createElement('span');
    this.drmGuaranteeBadgeEl.className = 'pf-pill';
    this.drmGuaranteeBadgeEl.textContent = 'PROBING EME…';
    drmHead.append(drmLabel, this.drmGuaranteeBadgeEl);

    this.drmTierValEl = document.createElement('span');
    this.drmTierValEl.className = 'pf-metric-value';
    this.drmTierValEl.textContent = '—';
    this.drmSubEl = document.createElement('span');
    this.drmSubEl.className = 'pf-metric-sub';
    this.drmSubEl.textContent = 'Checking PlayReady SL3000, FairPlay, Widevine L1/L3, ClearKey…';

    const drmDetails = document.createElement('details');
    const drmSummary = document.createElement('summary');
    drmSummary.style.cursor = 'pointer';
    drmSummary.style.fontSize = '11px';
    drmSummary.style.color = 'var(--text-muted)';
    drmSummary.textContent = 'Inspect probed EME key systems';
    this.drmListEl = document.createElement('ul');
    this.drmListEl.className = 'pf-drm-list';
    drmDetails.append(drmSummary, this.drmListEl);

    drmCard.append(drmHead, this.drmTierValEl, this.drmSubEl, drmDetails);

    // 4. Transport card
    const transportCard = document.createElement('div');
    transportCard.className = 'pf-metric-card pf-metric-card--wide';
    const transportLabel = document.createElement('span');
    transportLabel.className = 'pf-metric-label';
    transportLabel.textContent = 'Stream Transport';
    this.transportValEl = document.createElement('span');
    this.transportValEl.className = 'pf-metric-value pf-metric-value--sm';
    this.transportValEl.textContent = 'Disconnected';
    this.transportSubEl = document.createElement('span');
    this.transportSubEl.className = 'pf-metric-sub';
    this.transportSubEl.textContent = 'Awaiting ephemeral HMAC session…';
    transportCard.append(transportLabel, this.transportValEl, this.transportSubEl);

    // 5. Session & Forensic Tag card
    const sessionCard = document.createElement('div');
    sessionCard.className = 'pf-metric-card pf-metric-card--wide';
    const sessionLabel = document.createElement('span');
    sessionLabel.className = 'pf-metric-label';
    sessionLabel.textContent = 'Active Session ID & Forensic Tag';
    this.sessionValEl = document.createElement('span');
    this.sessionValEl.className = 'pf-metric-value pf-metric-value--sm';
    this.sessionValEl.textContent = '—';
    this.forensicValEl = document.createElement('span');
    this.forensicValEl.className = 'pf-metric-sub mono';
    this.forensicValEl.textContent = 'Forensic Tag: —';
    sessionCard.append(sessionLabel, this.sessionValEl, this.forensicValEl);

    // 6. Hosted Performance & Zero-Lag Telemetry card
    const perfCard = document.createElement('div');
    perfCard.className = 'pf-metric-card pf-metric-card--wide';
    const perfLabel = document.createElement('span');
    perfLabel.className = 'pf-metric-label';
    perfLabel.textContent = 'Hosted Performance & Zero-Lag Telemetry';
    const split = this.makePerfRow('Server Split Time', 'EOTF LUTs + cached linear assets');
    this.splitTimeValEl = split.value;
    const wire = this.makePerfRow('Compressed Wire Payload', 'wire / raw shares (deflate-raw)');
    this.wirePayloadValEl = wire.value;
    const blackout = this.makePerfRow('Client Blackout Latency', 'local GPU #000 wipe, no server round trip');
    this.blackoutLatencyValEl = blackout.value;
    this.blackoutLatencyValEl.textContent = formatBlackoutLatency(null);
    perfCard.append(perfLabel, split.row, wire.row, blackout.row);

    // 7. Active Shield pills
    const shieldCard = document.createElement('div');
    shieldCard.className = 'pf-metric-card pf-metric-card--wide';
    const shieldLabel = document.createElement('span');
    shieldLabel.className = 'pf-metric-label';
    shieldLabel.textContent = 'Active Shields';
    this.shieldPillsEl = document.createElement('div');
    this.shieldPillsEl.className = 'pf-shield-pills';
    shieldCard.append(shieldLabel, this.shieldPillsEl);
    this.renderShieldPills({
      attentionLock: false,
      touchHoldReveal: false,
      apertureEnabled: false,
      randomizedPhase: true,
    });

    grid.append(hzCard, dropCard, perfCard, shieldCard, drmCard, transportCard, sessionCard);

    // 8. Live Tamper Event Log
    const logWrap = document.createElement('div');
    const logHead = document.createElement('div');
    logHead.className = 'pf-field-label';
    logHead.style.marginBottom = '6px';
    const logTitle = document.createElement('span');
    logTitle.textContent = 'Live Tamper Event Log';
    this.tamperCountEl = document.createElement('span');
    this.tamperCountEl.className = 'pf-field-val';
    this.tamperCountEl.textContent = '0 events';
    logHead.append(logTitle, this.tamperCountEl);

    this.tamperLogEl = document.createElement('div');
    this.tamperLogEl.className = 'pf-log-box';
    const empty = document.createElement('div');
    empty.className = 'pf-log-empty';
    empty.textContent = 'No tamper events recorded yet.';
    this.tamperLogEl.appendChild(empty);

    logWrap.append(logHead, this.tamperLogEl);

    body.append(grid, logWrap);
    panel.append(header, body);
    this.container.appendChild(panel);
  }
}
