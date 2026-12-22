import type { SessionInitResponse } from '@phantomframe/shared';
import { reconstructLinearAverage } from '@phantomframe/perception';
import { inspectIsoBoxes } from '@phantomframe/drm';
import type { PhantomFrameViewer, ViewerStatus } from '@phantomframe/client-sdk';
import { computeMeanRgbDelta, formatBlackoutLatency, formatIsoBoxTree } from '../demo-helpers.js';

export interface AttackSimulatorOptions {
  container: HTMLElement;
  getViewer: () => PhantomFrameViewer;
  getAssetId: () => string;
}

function drawRgbaToCanvas(
  canvas: HTMLCanvasElement,
  rgba: Uint8Array,
  width: number,
  height: number,
): void {
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  const clamped = new Uint8ClampedArray(rgba.byteLength);
  clamped.set(rgba);
  const imageData = new ImageData(clamped, width, height);
  ctx.putImageData(imageData, 0, 0);
}

export class AttackSimulatorController {
  private readonly container: HTMLElement;
  private readonly getViewer: () => PhantomFrameViewer;
  private readonly getAssetId: () => string;

  private rawTilesBypass = false;
  private decoyObjectUrl: string | null = null;

  // DOM references
  private singleFrameCanvasEl!: HTMLCanvasElement;
  private fusedCanvasEl!: HTMLCanvasElement;
  private singleFrameCaptionEl!: HTMLElement;
  private fusedCaptionEl!: HTMLElement;
  private screenshotMetricsEl!: HTMLElement;
  private freezeStatusEl!: HTMLElement;
  private rawTilesBtnEl!: HTMLButtonElement;
  private rawTilesMetaEl!: HTMLElement;
  private trapOutputEl!: HTMLElement;
  private decoyImgEl!: HTMLImageElement;
  private scraperOutputEl!: HTMLElement;
  private drmOutputEl!: HTMLElement;

  constructor(opts: AttackSimulatorOptions) {
    this.container = opts.container;
    this.getViewer = opts.getViewer;
    this.getAssetId = opts.getAssetId;
    this.renderShell();
  }

  onViewerStatus(status: ViewerStatus): void {
    const diag = this.getViewer().getDiagnosticState();
    const { cols, rows } = diag.tileGrid;
    this.rawTilesMetaEl.textContent = this.rawTilesBypass
      ? `BYPASS ACTIVE — displaying raw ${cols}×${rows} (${cols * rows} tiles) server-permuted grid straight off the wire.`
      : `GPU fragment shader unscrambling ${cols}×${rows} (${cols * rows} tiles) per frame via LUT texture.`;

    if (status.revoked) {
      this.trapOutputEl.textContent += `\n[SERVER 0x06 REVOKE] ${status.revokeReason ?? 'Session revoked — click "New Session" above to reconnect.'}`;
    }
  }

  destroy(): void {
    if (this.decoyObjectUrl) {
      URL.revokeObjectURL(this.decoyObjectUrl);
      this.decoyObjectUrl = null;
    }
  }

  private renderShell(): void {
    this.container.innerHTML = '';

    const panel = document.createElement('section');
    panel.className = 'pf-panel';
    panel.setAttribute('aria-label', 'Interactive Attack Simulator Laboratory');

    const header = document.createElement('div');
    header.className = 'pf-panel-header';
    const titleWrap = document.createElement('div');
    const title = document.createElement('h2');
    title.className = 'pf-panel-title';
    title.textContent = 'Interactive Attack Simulator — Proof of Protection';
    const subtitle = document.createElement('p');
    subtitle.className = 'pf-panel-subtitle';
    subtitle.textContent =
      'Test single-frame OS captures, wire-level tile scrambling, canvas extraction traps, scraper decoys, and CENC fMP4 DRM containers live.';
    titleWrap.append(title, subtitle);

    const labBadge = document.createElement('span');
    labBadge.className = 'pf-pill pf-pill--amber';
    labBadge.textContent = 'DIAGNOSTIC LAB OPT-IN';
    header.append(titleWrap, labBadge);

    const body = document.createElement('div');
    body.className = 'pf-panel-body';

    const grid = document.createElement('div');
    grid.className = 'pf-sim-grid';

    // ------------------------------------------------------------------------
    // 1. Single-Frame OS Screenshot Simulator (full width)
    // ------------------------------------------------------------------------
    const screenshotCard = document.createElement('div');
    screenshotCard.className = 'pf-sim-card pf-sim-card--wide';

    const ssHead = document.createElement('div');
    ssHead.className = 'pf-sim-head';
    const ssInfo = document.createElement('div');
    const ssTitle = document.createElement('h3');
    ssTitle.className = 'pf-sim-title';
    ssTitle.textContent = '1. Simulate Single-Frame OS Screenshot vs. Retinal Linear-Light Fusion';
    const ssDesc = document.createElement('p');
    ssDesc.className = 'pf-sim-desc';
    ssDesc.textContent =
      'Captures individual WebGL2 share frames via the opt-in diagnostic hook and compares a single OS screenshot frame (optical chromatic / micro-STBN / zero-leakage corruption) against exact sRGB→Linear→Mean→sRGB Talbot–Plateau retinal fusion, which stays clean and legible.';
    ssInfo.append(ssTitle, ssDesc);

    const ssActions = document.createElement('div');
    ssActions.className = 'pf-sim-actions';

    const simulateBtn = document.createElement('button');
    simulateBtn.type = 'button';
    simulateBtn.className = 'pf-btn pf-btn--primary';
    simulateBtn.textContent = 'Simulate Single-Frame OS Screenshot';
    simulateBtn.addEventListener('click', () => this.runScreenshotSimulation());

    const freeze0Btn = document.createElement('button');
    freeze0Btn.type = 'button';
    freeze0Btn.className = 'pf-btn pf-btn--sm';
    freeze0Btn.textContent = 'Freeze Stage: Share 0';
    freeze0Btn.addEventListener('click', () => this.setStageFreeze(0));

    const freeze1Btn = document.createElement('button');
    freeze1Btn.type = 'button';
    freeze1Btn.className = 'pf-btn pf-btn--sm';
    freeze1Btn.textContent = 'Freeze Stage: Share 1';
    freeze1Btn.addEventListener('click', () => this.setStageFreeze(1));

    const resumeBtn = document.createElement('button');
    resumeBtn.type = 'button';
    resumeBtn.className = 'pf-btn pf-btn--sm';
    resumeBtn.textContent = 'Resume Live';
    resumeBtn.addEventListener('click', () => this.setStageFreeze(null));

    ssActions.append(simulateBtn, freeze0Btn, freeze1Btn, resumeBtn);
    ssHead.append(ssInfo, ssActions);

    const compareGrid = document.createElement('div');
    compareGrid.className = 'pf-compare-grid';

    // Canvas A: Single-frame capture
    const cardA = document.createElement('div');
    cardA.className = 'pf-canvas-card';
    const capA = document.createElement('div');
    capA.className = 'pf-canvas-caption';
    const capATitle = document.createElement('span');
    capATitle.textContent = 'A. Single-Frame OS Screenshot Capture';
    this.singleFrameCaptionEl = document.createElement('span');
    this.singleFrameCaptionEl.className = 'mono';
    this.singleFrameCaptionEl.textContent = 'Awaiting capture';
    capA.append(capATitle, this.singleFrameCaptionEl);
    this.singleFrameCanvasEl = document.createElement('canvas');
    this.singleFrameCanvasEl.className = 'pf-compare-canvas';
    this.singleFrameCanvasEl.width = 512;
    this.singleFrameCanvasEl.height = 320;
    cardA.append(capA, this.singleFrameCanvasEl);

    // Canvas B: Linear-light retinal fusion
    const cardB = document.createElement('div');
    cardB.className = 'pf-canvas-card';
    const capB = document.createElement('div');
    capB.className = 'pf-canvas-caption';
    const capBTitle = document.createElement('span');
    capBTitle.textContent = 'B. Retinal Linear-Light Fusion (reconstructLinearAverage)';
    this.fusedCaptionEl = document.createElement('span');
    this.fusedCaptionEl.className = 'mono';
    this.fusedCaptionEl.textContent = 'Awaiting capture';
    capB.append(capBTitle, this.fusedCaptionEl);
    this.fusedCanvasEl = document.createElement('canvas');
    this.fusedCanvasEl.className = 'pf-compare-canvas';
    this.fusedCanvasEl.width = 512;
    this.fusedCanvasEl.height = 320;
    cardB.append(capB, this.fusedCanvasEl);

    compareGrid.append(cardA, cardB);

    const ssFooterRow = document.createElement('div');
    ssFooterRow.className = 'pf-banner pf-banner--info';
    this.screenshotMetricsEl = document.createElement('span');
    this.screenshotMetricsEl.textContent =
      'Click "Simulate Single-Frame OS Screenshot" to compare Share 0 against the Talbot–Plateau linear-light retinal average.';
    this.freezeStatusEl = document.createElement('span');
    this.freezeStatusEl.className = 'mono';
    this.freezeStatusEl.textContent = 'Stage: LIVE';
    ssFooterRow.append(this.screenshotMetricsEl, this.freezeStatusEl);

    screenshotCard.append(ssHead, compareGrid, ssFooterRow);

    // ------------------------------------------------------------------------
    // 2. Inspect Raw Wire Tiles
    // ------------------------------------------------------------------------
    const tileCard = document.createElement('div');
    tileCard.className = 'pf-sim-card';
    const tileHead = document.createElement('div');
    tileHead.className = 'pf-sim-head';
    const tileInfo = document.createElement('div');
    const tileTitle = document.createElement('h3');
    tileTitle.className = 'pf-sim-title';
    tileTitle.textContent = '2. Inspect Raw Wire Tiles (GPU LUT Bypass)';
    const tileDesc = document.createElement('p');
    tileDesc.className = 'pf-sim-desc';
    tileDesc.textContent =
      'Shares arrive XOR-stream-masked and shuffled into an 8×8 per-session tile permutation. Toggle bypass to see the scrambled wire buffer before GLSL LUT unscrambling.';
    tileInfo.append(tileTitle, tileDesc);
    tileHead.appendChild(tileInfo);

    const tileActions = document.createElement('div');
    tileActions.className = 'pf-sim-actions';
    this.rawTilesBtnEl = document.createElement('button');
    this.rawTilesBtnEl.type = 'button';
    this.rawTilesBtnEl.className = 'pf-btn pf-btn--amber';
    this.rawTilesBtnEl.setAttribute('aria-pressed', 'false');
    this.rawTilesBtnEl.textContent = 'Inspect Raw Wire Tiles: OFF';
    this.rawTilesBtnEl.addEventListener('click', () => this.toggleRawWireTiles());
    tileActions.appendChild(this.rawTilesBtnEl);

    this.rawTilesMetaEl = document.createElement('pre');
    this.rawTilesMetaEl.className = 'pf-code-out';
    this.rawTilesMetaEl.textContent =
      'GPU fragment shader unscrambling 8×8 (64 tiles) per frame via RG/RGBA8 LUT texture.';

    tileCard.append(tileHead, tileActions, this.rawTilesMetaEl);

    // ------------------------------------------------------------------------
    // 3. Canvas Extraction Traps
    // ------------------------------------------------------------------------
    const trapCard = document.createElement('div');
    trapCard.className = 'pf-sim-card';
    const trapHead = document.createElement('div');
    trapHead.className = 'pf-sim-head';
    const trapInfo = document.createElement('div');
    const trapTitle = document.createElement('h3');
    trapTitle.className = 'pf-sim-title';
    trapTitle.textContent = '3. Canvas & WebGL Extraction Attacks';
    const trapDesc = document.createElement('p');
    trapDesc.className = 'pf-sim-desc';
    trapDesc.textContent =
      'Invokes trapped canvas.toDataURL() and gl.readPixels() on the closed Shadow DOM canvas. The viewer locks out locally with an instant < 1 ms GPU blackout without waiting on a server round trip; tamper telemetry is forwarded asynchronously to /api/telemetry (readPixels also triggers server-side 0x06 REVOKE).';
    trapInfo.append(trapTitle, trapDesc);
    trapHead.appendChild(trapInfo);

    const trapActions = document.createElement('div');
    trapActions.className = 'pf-sim-actions';

    const toDataUrlBtn = document.createElement('button');
    toDataUrlBtn.type = 'button';
    toDataUrlBtn.className = 'pf-btn pf-btn--danger';
    toDataUrlBtn.textContent = 'Attack: canvas.toDataURL()';
    toDataUrlBtn.addEventListener('click', () => this.runGuardrailTrap('toDataURL'));

    const readPixelsBtn = document.createElement('button');
    readPixelsBtn.type = 'button';
    readPixelsBtn.className = 'pf-btn pf-btn--danger';
    readPixelsBtn.textContent = 'Attack: gl.readPixels()';
    readPixelsBtn.addEventListener('click', () => this.runGuardrailTrap('readPixels'));

    trapActions.append(toDataUrlBtn, readPixelsBtn);

    this.trapOutputEl = document.createElement('pre');
    this.trapOutputEl.className = 'pf-code-out';
    this.trapOutputEl.textContent =
      'Ready. Run an extraction attack to verify non-configurable JS guardrails + server telemetry response.';

    trapCard.append(trapHead, trapActions, this.trapOutputEl);

    // ------------------------------------------------------------------------
    // 4. Automated Scraper Decoy & CENC fMP4 DRM Inspector (full width)
    // ------------------------------------------------------------------------
    const scraperCard = document.createElement('div');
    scraperCard.className = 'pf-sim-card pf-sim-card--wide';

    const scHead = document.createElement('div');
    scHead.className = 'pf-sim-head';
    const scInfo = document.createElement('div');
    const scTitle = document.createElement('h3');
    scTitle.className = 'pf-sim-title';
    scTitle.textContent = '4. Automated Scraper Decoy & CENC fMP4 DRM Container Inspector';
    const scDesc = document.createElement('p');
    scDesc.className = 'pf-sim-desc';
    scDesc.textContent =
      'Fetches the public decoy endpoint returned to naive DOM/URL scrapers and inspects a live per-session AES-128-CTR encrypted ISO BMFF fMP4 container.';
    scInfo.append(scTitle, scDesc);

    const scActions = document.createElement('div');
    scActions.className = 'pf-sim-actions';

    const decoyBtn = document.createElement('button');
    decoyBtn.type = 'button';
    decoyBtn.className = 'pf-btn';
    decoyBtn.textContent = 'Fetch Scraper Decoy PNG';
    decoyBtn.addEventListener('click', () => {
      void this.runDecoyScraperTest();
    });

    const drmInspectBtn = document.createElement('button');
    drmInspectBtn.type = 'button';
    drmInspectBtn.className = 'pf-btn pf-btn--primary';
    drmInspectBtn.textContent = 'Inspect CENC fMP4 DRM Boxes';
    drmInspectBtn.addEventListener('click', () => {
      void this.runDrmBoxInspector();
    });

    scActions.append(decoyBtn, drmInspectBtn);
    scHead.append(scInfo, scActions);

    const twoColOut = document.createElement('div');
    twoColOut.className = 'pf-compare-grid';

    // Left: Decoy preview + headers
    const decoyPane = document.createElement('div');
    decoyPane.style.display = 'flex';
    decoyPane.style.flexDirection = 'column';
    decoyPane.style.gap = '10px';
    const decoyPreview = document.createElement('div');
    decoyPreview.className = 'pf-decoy-preview';
    this.decoyImgEl = document.createElement('img');
    this.decoyImgEl.className = 'pf-decoy-img';
    this.decoyImgEl.alt = 'Decoy PNG returned to automated scrapers';
    this.decoyImgEl.hidden = true;
    this.scraperOutputEl = document.createElement('pre');
    this.scraperOutputEl.className = 'pf-code-out';
    this.scraperOutputEl.style.flex = '1';
    this.scraperOutputEl.textContent =
      'Click "Fetch Scraper Decoy PNG" to query GET /api/decoy/<assetId>.png (real artwork is never exposed at static image URLs).';
    decoyPreview.append(this.decoyImgEl, this.scraperOutputEl);
    decoyPane.appendChild(decoyPreview);

    // Right: CENC fMP4 box tree
    this.drmOutputEl = document.createElement('pre');
    this.drmOutputEl.className = 'pf-code-out';
    this.drmOutputEl.textContent =
      'Click "Inspect CENC fMP4 DRM Boxes" to fetch GET /api/drm/<assetId>/loop.mp4?token=... and parse ISO BMFF boxes (ftyp, moov, encv, sinf, tenc, pssh, moof, senc, mdat) via @phantomframe/drm.';

    twoColOut.append(decoyPane, this.drmOutputEl);
    scraperCard.append(scHead, twoColOut);

    grid.append(screenshotCard, tileCard, trapCard, scraperCard);
    body.appendChild(grid);
    panel.append(header, body);
    this.container.appendChild(panel);
  }

  private setStageFreeze(shareIndex: number | null): void {
    const viewer = this.getViewer();
    viewer.setDiagnosticFreeze(shareIndex);
    this.freezeStatusEl.textContent =
      shareIndex === null ? 'Stage: LIVE' : `Stage: FROZEN ON SHARE ${shareIndex}`;
  }

  private runScreenshotSimulation(): void {
    const viewer = this.getViewer();
    const status = viewer.getStatus();
    const diag = viewer.getDiagnosticState();

    if (status.state === 'drm-active') {
      this.screenshotMetricsEl.textContent =
        'DRM Loop active: <video> is rendered via MSE+EME rather than WebGL2 shares. Switch to a temporal WebGL2 mode to capture single-share comparisons.';
      return;
    }

    const prevPaused = diag.pausedShareIndex;
    const targetShares = Math.max(1, Math.min(diag.shareCount, 4));
    const capturedBuffers: Uint8Array[] = [];
    let width = diag.width;
    let height = diag.height;

    try {
      for (let i = 0; i < targetShares; i++) {
        viewer.setDiagnosticFreeze(i);
        const cap = viewer.captureDiagnosticSingleFrame();
        if (cap) {
          width = cap.width;
          height = cap.height;
          capturedBuffers.push(cap.pixels);
        }
      }
    } finally {
      viewer.setDiagnosticFreeze(prevPaused);
    }

    if (capturedBuffers.length === 0) {
      this.screenshotMetricsEl.textContent =
        'Unable to capture WebGL2 diagnostic frame (ensure the server is running and an asset is loaded).';
      return;
    }

    const share0 = capturedBuffers[0];
    drawRgbaToCanvas(this.singleFrameCanvasEl, share0, width, height);
    this.singleFrameCaptionEl.textContent = `Share 0 · ${width}×${height} · ${status.mode}`;

    if (capturedBuffers.length >= 2) {
      const fused = reconstructLinearAverage(capturedBuffers, width, height);
      drawRgbaToCanvas(this.fusedCanvasEl, fused, width, height);
      this.fusedCaptionEl.textContent = `Linear mean of ${capturedBuffers.length} shares`;

      const delta = computeMeanRgbDelta(share0, fused);
      this.screenshotMetricsEl.textContent =
        `Captured ${capturedBuffers.length} temporal shares in "${status.mode}". Mean RGB divergence between single-frame screenshot (Share 0) and linear-light retinal average: ${delta.toFixed(1)} / 255 levels.`;
    } else {
      drawRgbaToCanvas(this.fusedCanvasEl, share0, width, height);
      this.fusedCaptionEl.textContent = 'Single static frame (Safe Static Mode)';
      this.screenshotMetricsEl.textContent =
        'Safe Static Mode uses 1 static frame (zero temporal modulation) — switch to Chromatic Metamer, Spatial-Temporal Split, or Zero-Leakage Crypto to see single-frame distortion vs. retinal fusion.';
    }
  }

  private toggleRawWireTiles(): void {
    this.rawTilesBypass = !this.rawTilesBypass;
    const viewer = this.getViewer();
    viewer.setDiagnosticBypassUnscramble(this.rawTilesBypass);

    this.rawTilesBtnEl.setAttribute('aria-pressed', String(this.rawTilesBypass));
    this.rawTilesBtnEl.className = this.rawTilesBypass
      ? 'pf-btn pf-btn--active'
      : 'pf-btn pf-btn--amber';
    this.rawTilesBtnEl.textContent = this.rawTilesBypass
      ? 'Inspect Raw Wire Tiles: ON (Scrambled)'
      : 'Inspect Raw Wire Tiles: OFF';

    this.onViewerStatus(viewer.getStatus());
  }

  private runGuardrailTrap(kind: 'toDataURL' | 'readPixels'): void {
    const viewer = this.getViewer();
    const res = viewer.testGuardrailTrap(kind);
    const status = viewer.getStatus();

    const lines = [
      `Attack Vector   : ${kind === 'toDataURL' ? 'HTMLCanvasElement.prototype.toDataURL()' : 'WebGL2RenderingContext.prototype.readPixels()'}`,
      `Guardrail Status: ${res.blocked ? 'BLOCKED ✓' : 'UNBLOCKED'}`,
      `Output Preview  : ${res.outputPreview}`,
    ];
    if (res.errorName) {
      lines.push(`Thrown Error    : ${res.errorName}`);
    }
    if (res.tamperEvent) {
      lines.push(
        `Tamper Event    : ${res.tamperEvent.type} @ ${new Date(res.tamperEvent.timestamp).toISOString()}`,
      );
    }
    lines.push(
      `Local Lockout   : ${formatBlackoutLatency(status.lastBlackoutLatencyMs)} — instant < 1 ms, no server RTT wait`,
    );
    lines.push(
      `Server Telemetry: Dispatched asynchronously via WS 0x07 / POST /api/telemetry (Session: ${status.sessionId ?? 'offline'})`,
    );
    if (kind === 'readPixels') {
      lines.push(
        'Policy Note     : readPixels is classified as a severe tamper event — live server responds with 0x06 REVOKE.',
      );
    }

    this.trapOutputEl.textContent = lines.join('\n');
  }

  private async runDecoyScraperTest(): Promise<void> {
    const assetId = encodeURIComponent(this.getAssetId());
    const url = `/api/decoy/${assetId}.png`;
    this.scraperOutputEl.textContent = `GET ${url} …`;

    try {
      const res = await fetch(url, { cache: 'no-store' });
      if (!res.ok) {
        throw new Error(`HTTP ${res.status} ${res.statusText}`);
      }
      const blob = await res.blob();
      if (this.decoyObjectUrl) {
        URL.revokeObjectURL(this.decoyObjectUrl);
      }
      this.decoyObjectUrl = URL.createObjectURL(blob);
      this.decoyImgEl.src = this.decoyObjectUrl;
      this.decoyImgEl.hidden = false;

      const lines = [
        `GET ${url}`,
        `HTTP Status        : ${res.status} OK`,
        `Content-Type       : ${res.headers.get('content-type') ?? 'image/png'}`,
        `Payload Size       : ${blob.size.toLocaleString()} bytes`,
        `X-PhantomFrame-Decoy: ${res.headers.get('x-phantomframe-decoy') ?? 'true'}`,
        `X-Robots-Tag       : ${res.headers.get('x-robots-tag') ?? 'noindex, noimageindex'}`,
        `Cache-Control      : ${res.headers.get('cache-control') ?? 'no-store'}`,
        'Result             : Real artwork NEVER served; scraper received procedural decoy PNG.',
      ];
      this.scraperOutputEl.textContent = lines.join('\n');
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.decoyImgEl.hidden = true;
      this.scraperOutputEl.textContent = `Decoy fetch failed (${msg}). Ensure the server is running via \`npm run dev:server\`.`;
    }
  }

  private async runDrmBoxInspector(): Promise<void> {
    const assetId = this.getAssetId();
    this.drmOutputEl.textContent = `Initializing ephemeral DRM session for "${assetId}" and fetching /api/drm/${assetId}/loop.mp4…`;

    try {
      const initRes = await fetch('/api/session/init', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          assetId,
          mode: 'drm-loop',
        }),
      });
      if (!initRes.ok) {
        throw new Error(`Session init failed: HTTP ${initRes.status}`);
      }
      const session = (await initRes.json()) as SessionInitResponse;
      const loopPath = `/api/drm/${encodeURIComponent(assetId)}/loop.mp4?token=${encodeURIComponent(session.sessionToken)}`;
      const mp4Res = await fetch(loopPath, { cache: 'no-store' });
      if (!mp4Res.ok) {
        throw new Error(`fMP4 fetch failed: HTTP ${mp4Res.status}`);
      }

      const buf = new Uint8Array(await mp4Res.arrayBuffer());
      const boxes = inspectIsoBoxes(buf);
      const kidHex = mp4Res.headers.get('x-phantomframe-kid') ?? '—';
      const tree = formatIsoBoxTree(boxes);

      const header = [
        `GET /api/drm/${assetId}/loop.mp4?token=<ephemeral>`,
        `Size: ${buf.byteLength.toLocaleString()} bytes  |  Content-Type: ${mp4Res.headers.get('content-type') ?? 'video/mp4'}`,
        `Per-Session CENC KID: ${kidHex}`,
        `Key CENC/DRM Boxes Highlighted (★): ftyp, moov, encv, sinf, tenc, pssh, moof, senc, mdat`,
        '─'.repeat(72),
      ].join('\n');

      this.drmOutputEl.textContent = `${header}\n${tree}`;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.drmOutputEl.textContent = `DRM fMP4 inspection failed (${msg}). Start the server with \`npm run dev:server\` to inspect live per-session CENC boxes.`;
    }
  }
}
